// Vercel Serverless Function: place at `api/news-analysis.js`
// Env Vars on Vercel:
// - GEMINI_API_KEY (required for AI)
// - SUPABASE_URL & SUPABASE_KEY (optional, used for persistent cache across cold starts)
// - GEMINI_MODEL (optional, default: gemini-3.5-flash-lite)

const FF_CALENDAR_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
const EXTERNAL_RSS_URLS = [
    "https://news.google.com/rss/search?q=(XAUUSD+OR+gold+price+OR+Federal+Reserve+OR+US+dollar+DXY)+when:2d&hl=en-US&gl=US&ceid=US:en"
];
const TH_TIMEZONE = "Asia/Bangkok";

const CACHE_TTL_MS = 30 * 60 * 1000;      // 30 min for AI day analysis
const FF_CACHE_TTL_MS = 15 * 60 * 1000;   // 15 min for Forex Factory raw feed
const MKT_CACHE_TTL_MS = 5 * 60 * 1000;   // 5 min for live DXY / US10Y / Gold quotes

const SB_TIMEOUT_MS = 1100;
const FF_TIMEOUT_MS = 2800;
const RSS_TIMEOUT_MS = 1500;
const MKT_TIMEOUT_MS = 1500;
const GEMINI_TIMEOUT_MS = 9500;

const memoryCache = new Map();
let ffFeedCache = { ts: 0, events: null, maxDateTH: "" };
let extNewsCache = { ts: 0, items: [] };
let marketCache = { ts: 0, data: null };

async function fetchWithTimeout(url, options = {}, timeoutMs = 2000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

function formatDateKeyInTH(dateObj) {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: TH_TIMEZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).formatToParts(dateObj);
    const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
    return `${map.year}-${map.month}-${map.day}`;
}

function formatTimeTH(dateObj) {
    return new Intl.DateTimeFormat("th-TH", {
        timeZone: TH_TIMEZONE,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
    }).format(dateObj) + " น.";
}

function getNyTradingDateStr(dateObj = new Date()) {
    // Shift +7h in America/New_York so 17:00 ET (NY Close: 04:00/05:00 น. ไทย) rolls into the next trading date automatically (DST-aware)
    const shifted = new Date(dateObj.getTime() + 7 * 60 * 60 * 1000);
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/New_York",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).formatToParts(shifted);
    const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
    return `${map.year}-${map.month}-${map.day}`;
}

function getActiveTradingDateStr(dateObj = new Date()) {
    // On weekends (Sat/Sun), roll forward to Monday so frontend & backend agree on the active trading day
    const nyDate = getNyTradingDateStr(dateObj);
    const [y, m, d] = nyDate.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const dow = dt.getUTCDay(); // 0=Sun, 6=Sat
    if (dow === 6) dt.setUTCDate(dt.getUTCDate() + 2);
    else if (dow === 0) dt.setUTCDate(dt.getUTCDate() + 1);
    const ry = dt.getUTCFullYear();
    const rm = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const rd = String(dt.getUTCDate()).padStart(2, "0");
    return `${ry}-${rm}-${rd}`;
}

function getNyCloseTimeTextTH(dateObj = new Date()) {
    const tzName = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        timeZoneName: "shortOffset"
    }).formatToParts(dateObj).find(p => p.type === "timeZoneName")?.value || "GMT-5";
    return tzName.includes("-4") ? "04:00 น." : "05:00 น.";
}

/* ======================
   SUPABASE PERSISTENT CACHE (GRACEFUL FALLBACK)
====================== */
function getSupabaseConfig() {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_KEY;
    if (!url || !key) return null;
    return { url: url.replace(/\/+$/, ""), key };
}

async function readSupabaseCache(cacheKey, maxAgeMs) {
    const sb = getSupabaseConfig();
    if (!sb) return null;

    try {
        const res = await fetchWithTimeout(
            `${sb.url}/rest/v1/news_cache?cache_key=eq.${encodeURIComponent(cacheKey)}&select=payload,updated_at&limit=1`,
            {
                headers: {
                    apikey: sb.key,
                    Authorization: `Bearer ${sb.key}`
                }
            },
            SB_TIMEOUT_MS
        );
        if (!res.ok) return null;
        const rows = await res.json();
        if (!Array.isArray(rows) || rows.length === 0) return null;

        const row = rows[0];
        const updatedMs = new Date(row.updated_at).getTime();
        if (!row.payload || isNaN(updatedMs)) return null;

        return {
            payload: row.payload,
            isFresh: (Date.now() - updatedMs) < maxAgeMs
        };
    } catch {
        return null;
    }
}

async function writeSupabaseCache(cacheKey, payload) {
    const sb = getSupabaseConfig();
    if (!sb) return false;

    try {
        const res = await fetchWithTimeout(
            `${sb.url}/rest/v1/news_cache?on_conflict=cache_key`,
            {
                method: "POST",
                headers: {
                    apikey: sb.key,
                    Authorization: `Bearer ${sb.key}`,
                    "Content-Type": "application/json",
                    Prefer: "resolution=merge-duplicates,return=minimal"
                },
                body: JSON.stringify({
                    cache_key: cacheKey,
                    payload,
                    updated_at: new Date().toISOString()
                })
            },
            SB_TIMEOUT_MS
        );
        return res.ok;
    } catch {
        return false;
    }
}

/* ======================
   LIVE MARKET SNAPSHOT (DXY, US10Y, GOLD, NQ)
====================== */
async function fetchYahooQuote(symbol, label) {
    try {
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
        const res = await fetchWithTimeout(
            url,
            { headers: { "User-Agent": "Mozilla/5.0 (compatible; TradingTerminal/2.0)" } },
            MKT_TIMEOUT_MS
        );
        if (!res.ok) return null;

        const json = await res.json();
        const result = json?.chart?.result?.[0];
        const meta = result?.meta;
        const price = Number(meta?.regularMarketPrice);
        const prevClose = Number(meta?.chartPreviousClose || meta?.previousClose);
        if (!Number.isFinite(price)) return null;

        const decimals = price > 100 ? 2 : 3;
        const changePct = Number.isFinite(prevClose) && prevClose !== 0
            ? ((price - prevClose) / prevClose) * 100
            : 0;

        let pdh = null, pdl = null, eq = null, zone = null, prevDir = null;
        let positionPct = null, sweepStatus = "INSIDE";
        const quote = result?.indicators?.quote?.[0];
        if (quote && Array.isArray(quote.high) && Array.isArray(quote.low) && Array.isArray(quote.open) && Array.isArray(quote.close)) {
            const validIdx = [];
            for (let i = 0; i < quote.high.length; i++) {
                if (Number.isFinite(quote.high[i]) && Number.isFinite(quote.low[i]) && Number.isFinite(quote.open[i]) && Number.isFinite(quote.close[i])) {
                    validIdx.push(i);
                }
            }
            if (validIdx.length >= 2) {
                const prevIdx = validIdx[validIdx.length - 2];
                const curIdx = validIdx[validIdx.length - 1];
                pdh = Number(quote.high[prevIdx].toFixed(decimals));
                pdl = Number(quote.low[prevIdx].toFixed(decimals));
                eq = Number(((pdh + pdl) / 2).toFixed(decimals));
                prevDir = quote.close[prevIdx] >= quote.open[prevIdx] ? "BULL" : "BEAR";

                const range = pdh - pdl;
                if (range > 0) {
                    positionPct = Math.round(((price - pdl) / range) * 100);
                }
                if (price > eq) zone = "PREMIUM";
                else if (price < eq) zone = "DISCOUNT";
                else zone = "EQ";

                const todayHigh = quote.high[curIdx];
                const todayLow = quote.low[curIdx];
                if (todayHigh > pdh && todayLow < pdl) sweepStatus = "OUTSIDE_BOTH";
                else if (todayHigh > pdh) sweepStatus = price < pdh ? "SWEPT_PDH_REJECT" : "ABOVE_PDH";
                else if (todayLow < pdl) sweepStatus = price > pdl ? "SWEPT_PDL_REJECT" : "BELOW_PDL";
            }
        }

        return {
            symbol: label,
            price: Number(price.toFixed(decimals)),
            changePct: Number(changePct.toFixed(2)),
            pdh,
            pdl,
            eq,
            zone,
            prevDir,
            positionPct,
            sweepStatus
        };
    } catch {
        return null;
    }
}

async function getLiveMarketSnapshot(forceRefresh = false) {
    if (!forceRefresh && marketCache.data && (Date.now() - marketCache.ts) < MKT_CACHE_TTL_MS) {
        return marketCache.data;
    }

    const results = await Promise.all([
        fetchYahooQuote("DX-Y.NYB", "DXY"),
        fetchYahooQuote("^TNX", "US10Y"),
        fetchYahooQuote("GC=F", "GOLD"),
        fetchYahooQuote("NQ=F", "NQ1!"),
        fetchYahooQuote("BTC-USD", "BTCUSD")
    ]);

    const clean = results.filter(Boolean);
    if (clean.length > 0) {
        marketCache = { ts: Date.now(), data: clean };
    }
    return marketCache.data || [];
}

/* ======================
   FOREX FACTORY & EXTERNAL RSS
====================== */
function computeMaxDateTH(events) {
    let max = "";
    for (const e of events) {
        if (e.dateTH && e.dateTH > max) max = e.dateTH;
    }
    return max;
}

async function getForexFactoryRedEvents(forceRefresh = false) {
    const isMemFresh = ffFeedCache.events && (Date.now() - ffFeedCache.ts) < FF_CACHE_TTL_MS;
    if (!forceRefresh && isMemFresh) {
        return { events: ffFeedCache.events, maxDateTH: ffFeedCache.maxDateTH, fromCache: true };
    }

    let staleFallback = ffFeedCache.events;
    let staleMaxDate = ffFeedCache.maxDateTH || "";
    if (!forceRefresh) {
        const sbFeed = await readSupabaseCache("ff_red_usd_feed", FF_CACHE_TTL_MS);
        if (sbFeed?.payload && Array.isArray(sbFeed.payload)) {
            const maxD = computeMaxDateTH(sbFeed.payload);
            if (sbFeed.isFresh) {
                ffFeedCache = { ts: Date.now(), events: sbFeed.payload, maxDateTH: maxD };
                return { events: sbFeed.payload, maxDateTH: maxD, fromCache: true };
            }
            staleFallback = sbFeed.payload;
            staleMaxDate = maxD;
        }
    }

    let ffRes;
    try {
        ffRes = await fetchWithTimeout(
            FF_CALENDAR_URL,
            {
                headers: {
                    "User-Agent": "Mozilla/5.0 (compatible; TradingTerminal/2.0)",
                    "Accept": "application/json"
                }
            },
            FF_TIMEOUT_MS
        );
    } catch {
        if (staleFallback) {
            return { events: staleFallback, maxDateTH: staleMaxDate, fromCache: true, stale: true };
        }
        throw new Error("เชื่อมต่อ Forex Factory ช้าเกินไป กรุณากด Refresh อีกครั้ง");
    }

    if (!ffRes.ok) {
        if (staleFallback) {
            return { events: staleFallback, maxDateTH: staleMaxDate, fromCache: true, stale: true };
        }
        throw new Error(
            ffRes.status === 429
                ? "Forex Factory จำกัดจำนวนการดึงข้อมูลชั่วคราว (HTTP 429) กรุณารอ 2–5 นาทีแล้วกด Refresh อีกครั้ง"
                : `ไม่สามารถดึงข้อมูล Forex Factory ได้ (HTTP ${ffRes.status})`
        );
    }

    const rawEvents = await ffRes.json();
    const allRaw = Array.isArray(rawEvents) ? rawEvents : [];
    const maxDateTH = computeMaxDateTH(
        allRaw.map(e => {
            const dt = new Date(e.date);
            return { dateTH: isNaN(dt) ? "" : formatDateKeyInTH(dt) };
        })
    );

    const allRedEvents = allRaw
        .filter(e => String(e.impact || "").toLowerCase() === "high" && String(e.country || "").toUpperCase() === "USD")
        .map(e => {
            const dt = new Date(e.date);
            return {
                title: e.title || "Untitled Event",
                country: String(e.country || "").toUpperCase(),
                impact: "High",
                actual: e.actual ? String(e.actual).trim() : "",
                forecast: e.forecast ? String(e.forecast).trim() : "-",
                previous: e.previous ? String(e.previous).trim() : "-",
                rawDate: e.date,
                timestamp: isNaN(dt) ? 0 : dt.getTime(),
                dateTH: isNaN(dt) ? "" : formatDateKeyInTH(dt),
                timeTH: isNaN(dt) ? "-" : formatTimeTH(dt)
            };
        })
        .filter(e => e.dateTH)
        .sort((a, b) => a.timestamp - b.timestamp);

    ffFeedCache = { ts: Date.now(), events: allRedEvents, maxDateTH };
    writeSupabaseCache("ff_red_usd_feed", allRedEvents).catch(() => {});
    return { events: allRedEvents, maxDateTH, fromCache: false };
}

function decodeXmlEntities(str = "") {
    return str
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .trim();
}

async function getExternalMacroHeadlines(forceRefresh = false) {
    const isFresh = extNewsCache.items.length > 0 && (Date.now() - extNewsCache.ts) < FF_CACHE_TTL_MS;
    if (!forceRefresh && isFresh) return extNewsCache.items;

    const items = [];
    for (const rssUrl of EXTERNAL_RSS_URLS) {
        try {
            const res = await fetchWithTimeout(
                rssUrl,
                { headers: { "User-Agent": "Mozilla/5.0 (compatible; TradingTerminal/2.0)" } },
                RSS_TIMEOUT_MS
            );
            if (!res.ok) continue;
            const xml = await res.text();
            const matches = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 6);
            for (const m of matches) {
                const block = m[1];
                const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/);
                const pubMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/);
                const sourceMatch = block.match(/<source[^>]*>([\s\S]*?)<\/source>/);
                if (!titleMatch) continue;
                const title = decodeXmlEntities(titleMatch[1]);
                const source = sourceMatch ? decodeXmlEntities(sourceMatch[1]) : "";
                const pubDate = pubMatch ? decodeXmlEntities(pubMatch[1]) : "";
                if (title) items.push({ title, source, pubDate });
            }
        } catch {
            // Silent fallback if RSS times out
        }
    }

    if (items.length > 0) {
        extNewsCache = { ts: Date.now(), items: items.slice(0, 6) };
    }
    return extNewsCache.items;
}

function normalizeProbabilities(raw, hasRedNews) {
    const fallback = hasRedNews
        ? { bearish: 35, bullish: 35, choppy: 30 }
        : { bearish: 25, bullish: 25, choppy: 50 };

    if (!raw || typeof raw !== "object") return fallback;

    let bearish = Math.max(0, Number(raw.bearish));
    let bullish = Math.max(0, Number(raw.bullish));
    let choppy = Math.max(0, Number(raw.choppy));

    if (!Number.isFinite(bearish) || !Number.isFinite(bullish) || !Number.isFinite(choppy)) {
        return fallback;
    }

    const total = bearish + bullish + choppy;
    if (total <= 0) return fallback;

    bearish = Math.round((bearish / total) * 100);
    bullish = Math.round((bullish / total) * 100);
    choppy = 100 - bearish - bullish;

    if (choppy < 0) {
        if (bearish >= bullish) bearish += choppy;
        else bullish += choppy;
        choppy = 0;
    }

    return { bearish, bullish, choppy };
}

function buildDefaultPairRanking(marketSnapshot = [], hasRedNews = false) {
    const map = Object.fromEntries((marketSnapshot || []).map(m => [m.symbol, m]));
    const specs = [
        { key: "GOLD", display: "XAUUSD" },
        { key: "NQ1!", display: "NQ1!" },
        { key: "BTCUSD", display: "BTCUSD" }
    ];

    return specs.map(({ key, display }) => {
        const m = map[key];
        let action = "WAIT";
        let score = 50;
        let note = hasRedNews ? "รอข่าวกล่องแดง USD เลือกทาง" : "รอดู Sweep PDH/PDL แล้วค่อยเข้า";
        if (m) {
            if (m.zone === "DISCOUNT" && m.prevDir === "BULL") {
                action = "BUY";
                score = 72;
                note = "อยู่ในโซน Discount + โครงสร้างวันก่อนปิดบวก เน้นหาจุด Buy";
            } else if (m.zone === "PREMIUM" && m.prevDir === "BEAR") {
                action = "SELL";
                score = 72;
                note = "อยู่ในโซน Premium + โครงสร้างวันก่อนปิดลบ เน้นหาจุด Sell";
            } else if (m.zone === "PREMIUM") {
                action = "WAIT";
                score = 55;
                note = "ราคาอยู่โซน Premium ระวังไล่ซื้อ รอย่อหรือ Sweep PDH";
            } else if (m.zone === "DISCOUNT") {
                action = "WAIT";
                score = 55;
                note = "ราคาอยู่โซน Discount ระวังไล่ขาย รอดูแรงรับ/Sweep PDL";
            }
        }
        return {
            symbol: display,
            action,
            score,
            pdh: m?.pdh ?? null,
            pdl: m?.pdl ?? null,
            zone: m?.zone ?? null,
            positionPct: m?.positionPct ?? null,
            sweepStatus: m?.sweepStatus ?? null,
            note
        };
    }).sort((a, b) => b.score - a.score);
}

function detectSimultaneousClusters(dayEvents) {
    const byTime = {};
    dayEvents.forEach(ev => {
        if (!byTime[ev.timeTH]) byTime[ev.timeTH] = [];
        byTime[ev.timeTH].push(ev.title);
    });
    return Object.entries(byTime)
        .filter(([, titles]) => titles.length >= 2)
        .map(([timeTH, titles]) => `${timeTH} (${titles.join(" + ")})`);
}

function buildFallbackResponse(selectedDate, allRedEvents, availableDays, reason, externalHeadlines = [], marketSnapshot = [], feedPendingNextWeek = false) {
    const dayEvents = allRedEvents.filter(e => e.dateTH === selectedDate);
    const clusters = detectSimultaneousClusters(dayEvents);

    return {
        date: selectedDate,
        timezone: TH_TIMEZONE,
        aiEnabled: false,
        feedPendingNextWeek,
        fallbackReason: reason,
        availableDays,
        dailyBias: dayEvents.length > 0
            ? `มีข่าวกล่องแดง ${dayEvents.length} รายการ (รอการวิเคราะห์จาก AI)`
            : feedPendingNextWeek
                ? "Forex Factory ยังไม่อัปเดตตารางสัปดาห์หน้า (อัปเดตช่วงวันอาทิตย์)"
                : "ไม่มีข่าวกล่องแดง USD ในวันนี้ — เน้นเทคนิคเป็นหลัก",
        overallSentiment: dayEvents.length > 0 ? "VOLATILE" : "NEUTRAL",
        summary: dayEvents.length > 0
            ? "ดึงข้อมูลข่าว High Impact จาก Forex Factory สำเร็จ แต่ยังไม่สามารถเรียกใช้ AI วิเคราะห์ได้ในขณะนี้"
            : feedPendingNextWeek
                ? "ตารางข่าวสัปดาห์หน้ายังไม่ถูกปล่อยในฟีด Forex Factory ระบบจึงใช้ข้อมูลราคาตลาดสดและข่าวนอกประเมินเบื้องต้นแทน"
                : "ไม่พบข่าวกล่องแดง USD (High Impact) ในวันที่เลือก ตลาดมีแนวโน้มเคลื่อนไหวตามโครงสร้างเทคนิคและ Session ปกติ",
        goldBias: dayEvents.length > 0 ? "ระวังความผันผวนช่วงข่าวออก" : "ตามโครงสร้างเทคนิค",
        nasdaqBias: dayEvents.length > 0 ? "ระวังความผันผวนช่วง NY" : "ตามโครงสร้างเทคนิค",
        btcBias: dayEvents.length > 0 ? "เฝ้าระวัง USD/Yield" : "ตามโครงสร้างเทคนิค",
        cautionWindow: dayEvents.length > 0 ? [...new Set(dayEvents.map(e => e.timeTH))].slice(0, 3).join(", ") : "-",
        killzonePlan: dayEvents.length > 0
            ? "ก่อนข่าวออกมักแกว่งสะสมสภาพคล่อง หลีกเลี่ยงการเปิดออร์เดอร์ค้างช่วงข่าวออก และรอแท่งเทียนเลือกทางชัดเจนใน NY Killzone"
            : "เทรดตามโครงสร้าง Liquidity (BSL/SSL) และ Setup ใน London / NY Killzone ตามวินัยปกติ",
        conflictWarning: clusters.length > 0
            ? `พบข่าวกล่องแดงออกชนกันเวลาเดียว: ${clusters.join(", ")} — ระวังตัวเลขขัดแย้งกันทำให้เกิดไส้เทียนกวาดสองฝั่ง (Whipsaw)`
            : "",
        probabilities: normalizeProbabilities(null, dayEvents.length > 0),
        probabilityReason: dayEvents.length > 0
            ? "ค่าประมาณเบื้องต้นระหว่างรอผลวิเคราะห์จาก AI"
            : "ไม่มีข่าวกล่องแดง USD — ประเมินโอกาสตลาดแกว่งตัวในกรอบ (Choppy) สูงกว่า",
        dailyFocus: (() => {
            const ranking = buildDefaultPairRanking(marketSnapshot, dayEvents.length > 0);
            const top = ranking[0];
            return {
                bestPick: dayEvents.length > 0 ? "WAIT" : (top?.symbol || "WAIT"),
                bestAction: dayEvents.length > 0 ? "WAIT" : (top?.action || "WAIT"),
                bestConfidence: dayEvents.length > 0 ? 50 : (top?.score || 55),
                bestReason: dayEvents.length > 0
                    ? "มีข่าวกล่องแดง USD วันนี้ — แนะนำประเมินโครงสร้าง PDH/PDL ร่วมกับผลข่าวก่อนเลือกหน้าเล่น"
                    : "ประเมินเบื้องต้นจากโซน Premium/Discount เทียบกับ PDH/PDL (รอผลวิเคราะห์จาก AI)",
                ranking
            };
        })(),
        marketSnapshot,
        externalHeadlines,
        events: dayEvents.map(e => ({
            title: e.title,
            country: e.country,
            timeTH: e.timeTH,
            actual: e.actual || "",
            forecast: e.forecast || "-",
            previous: e.previous || "-",
            biasLabel: e.actual ? "RELEASED" : "HIGH IMPACT",
            volatilityLevel: "HIGH",
            affectedPairs: "XAUUSD, NQ1!, BTCUSD",
            likelyScenario: "ไม่สามารถเรียกใช้ AI วิเคราะห์ได้ชั่วคราว (เซิร์ฟเวอร์อาจหนาแน่น) กด Refresh ใหม่อีกครั้งได้เลยครับ"
        }))
    };
}

function computeUsdPressure(marketSnapshot = []) {
    const map = Object.fromEntries(marketSnapshot.map(m => [m.symbol, m]));
    const dxy = Number(map["DXY"]?.changePct || 0);
    const us10y = Number(map["US10Y"]?.changePct || 0);
    const combined = dxy * 0.65 + us10y * 0.35;
    if (combined >= 0.15) return { label: "BULLISH_USD", note: `DXY ${dxy >= 0 ? "+" : ""}${dxy}% / US10Y ${us10y >= 0 ? "+" : ""}${us10y}% (กดดันทอง/Risk)` };
    if (combined <= -0.15) return { label: "BEARISH_USD", note: `DXY ${dxy >= 0 ? "+" : ""}${dxy}% / US10Y ${us10y >= 0 ? "+" : ""}${us10y}% (หนุนทอง/Risk)` };
    return { label: "MIXED_USD", note: `DXY ${dxy >= 0 ? "+" : ""}${dxy}% / US10Y ${us10y >= 0 ? "+" : ""}${us10y}% (ยังไม่มีแรงชัด)` };
}

async function callGeminiAnalysis(selectedDate, dayEvents, externalHeadlines = [], marketSnapshot = [], feedPendingNextWeek = false) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        return { ok: false, reason: "ยังไม่ได้ตั้งค่า GEMINI_API_KEY ใน Vercel Environment Variables" };
    }

    // Prioritize fastest current models first for snappy response time
    const modelsToTry = [...new Set([
        process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
        "gemini-3.8-flash",
        "gemini-3.1-flash-lite"
    ].filter(Boolean))];

    const eventsCompact = dayEvents.length > 0
        ? dayEvents.map(e => `- ${e.timeTH} | ${e.title} | Act:${e.actual || "PENDING"} Fcst:${e.forecast || "N/A"} Prev:${e.previous || "N/A"}`).join("\n")
        : feedPendingNextWeek
            ? "Forex Factory ยังไม่อัปเดตตารางสัปดาห์หน้า (ให้ประเมินจากข่าวนอกและโครงสร้างราคาตลาดสด)"
            : "ไม่มีข่าวกล่องแดง USD วันนี้";

    const extPayload = externalHeadlines.slice(0, 5).map(h => `- ${h.title}`).join("\n") || "ไม่มีข่าวนอกเพิ่มเติม";
    const usdPressure = computeUsdPressure(marketSnapshot);
    const mktPayload = marketSnapshot.length > 0
        ? marketSnapshot.map(m => {
            const parts = [`${m.symbol} ${m.price} (${m.changePct >= 0 ? "+" : ""}${m.changePct}%)`];
            if (m.pdh !== null && m.pdl !== null) parts.push(`PDH=${m.pdh} PDL=${m.pdl}`);
            if (m.zone) parts.push(`${m.zone}${m.positionPct !== null ? "(" + m.positionPct + "%)" : ""}`);
            if (m.sweepStatus && m.sweepStatus !== "INSIDE") parts.push(m.sweepStatus);
            if (m.prevDir) parts.push(`Prev:${m.prevDir}`);
            return parts.join(" ");
        }).join("\n")
        : "ไม่มีข้อมูลราคาตลาดสด";

    const clusters = detectSimultaneousClusters(dayEvents);

    const prompt = `นักวิเคราะห์มหภาค+ICT/SMC (XAUUSD, NQ1!, BTCUSD) วิเคราะห์จากข้อมูลจริงเท่านั้น ห้ามแต่งตัวเลขเพิ่ม
วันที่: ${selectedDate} (เวลาไทย)
[ข่าวแดง USD]
${eventsCompact}
${clusters.length > 0 ? `ข่าวชนเวลา: ${clusters.join(", ")}` : ""}
[ข่าวนอก]
${extPayload}
[ตลาดสด]
USD Pressure: ${usdPressure.label} (${usdPressure.note})
${mktPayload}

กติกา:
- ข่าวที่มี actual ให้เทียบ Actual vs Forecast; ยังไม่ออกให้เทียบ Forecast vs Previous + ข่าวนอก + DXY/US10Y
- bearish + bullish + choppy รวมกัน = 100
- ตอบ JSON เท่านั้น ภาษาไทยกระชับ ห้ามรับประกันกำไร 100%:
{
  "overallSentiment": "BULLISH" | "BEARISH" | "VOLATILE" | "NEUTRAL",
  "dailyBias": "สรุปแนวโน้มหลัก 1 บรรทัด",
  "summary": "สรุปภาพรวมความเสี่ยง DXY/Yield และตลาด 2 ประโยค",
  "probabilities": { "bearish": 0, "bullish": 0, "choppy": 0 },
  "probabilityReason": "เหตุผลสั้นๆ 1 ประโยค",
  "killzonePlan": "แนวทางก่อนข่าว vs หลังข่าว ใน London/NY Killzone 1-2 ประโยค",
  "conflictWarning": "คำเตือนข่าวชนเวลา (ไม่มีใส่ \"\")",
  "dailyFocus": {
    "bestPick": "XAUUSD" | "NQ1!" | "BTCUSD" | "WAIT",
    "bestAction": "BUY" | "SELL" | "WAIT",
    "bestConfidence": 0,
    "bestReason": "เหตุผล 1 ประโยค",
    "ranking": [
      { "symbol": "XAUUSD", "action": "BUY" | "SELL" | "WAIT", "score": 0, "note": "แผนสั้นๆ" },
      { "symbol": "NQ1!", "action": "BUY" | "SELL" | "WAIT", "score": 0, "note": "แผนสั้นๆ" },
      { "symbol": "BTCUSD", "action": "BUY" | "SELL" | "WAIT", "score": 0, "note": "แผนสั้นๆ" }
    ]
  },
  "goldBias": "แนวโน้ม XAUUSD สั้นๆ",
  "nasdaqBias": "แนวโน้ม NQ1! สั้นๆ",
  "btcBias": "แนวโน้ม BTCUSD สั้นๆ",
  "cautionWindow": "ช่วงเวลาควรระวัง (เวลาไทย)",
  "events": ${dayEvents.length === 0 ? "[]" : `[
    {
      "title": "ชื่อข่าวตรงตามต้นฉบับ",
      "biasLabel": "เช่น ดีกว่าคาด หนุนทอง / ผันผวนสูง",
      "volatilityLevel": "EXTREME" | "HIGH" | "MEDIUM",
      "affectedPairs": "คู่หลักที่กระทบ",
      "likelyScenario": "สรุปผล Actual vs Forecast หรือเทียบ Forecast vs Previous"
    }
  ]`}
}`;

    const errors = [];

    for (let i = 0; i < modelsToTry.length; i++) {
        const model = modelsToTry[i];
        try {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
            const bodyBase = {
                contents: [{ role: "user", parts: [{ text: prompt }] }],
                generationConfig: {
                    temperature: 0.15,
                    maxOutputTokens: 2048,
                    responseMimeType: "application/json",
                    thinkingConfig: { thinkingLevel: "MINIMAL" }
                }
            };

            let response = await fetchWithTimeout(
                url,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "x-goog-api-key": apiKey
                    },
                    body: JSON.stringify(bodyBase)
                },
                GEMINI_TIMEOUT_MS
            );

            if (!response.ok && response.status === 400) {
                const retryBody = {
                    contents: bodyBase.contents,
                    generationConfig: {
                        temperature: 0.15,
                        maxOutputTokens: 2048,
                        responseMimeType: "application/json"
                    }
                };
                response = await fetchWithTimeout(
                    url,
                    {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            "x-goog-api-key": apiKey
                        },
                        body: JSON.stringify(retryBody)
                    },
                    7500
                );
            }

            if (!response.ok) {
                let detail = "";
                try {
                    const errJson = await response.json();
                    detail = errJson?.error?.message ? ` (${errJson.error.message.slice(0, 90)})` : "";
                } catch {}
                errors.push(`${model}: HTTP ${response.status}${detail}`);
                continue;
            }

            const data = await response.json();
            const candidate = data?.candidates?.[0];
            const rawText = candidate?.content?.parts?.[0]?.text || "";
            if (!rawText) {
                errors.push(`${model}: empty response (${candidate?.finishReason || "unknown"})`);
                continue;
            }
            const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
            const firstBrace = cleaned.indexOf("{");
            const lastBrace = cleaned.lastIndexOf("}");
            const jsonSlice = (firstBrace !== -1 && lastBrace > firstBrace)
                ? cleaned.slice(firstBrace, lastBrace + 1)
                : cleaned;
            try {
                const parsed = JSON.parse(jsonSlice);
                return { ok: true, model, data: parsed };
            } catch (parseErr) {
                const fr = candidate?.finishReason ? ` [${candidate.finishReason}]` : "";
                errors.push(`${model}: ${parseErr.message}${fr}`);
                continue;
            }
        } catch (err) {
            errors.push(`${model}: ${err?.name === "AbortError" ? "timeout" : (err?.message || "error")}`);
        }
    }

    const all429 = errors.length > 0 && errors.every(e => e.includes("429"));
    return {
        ok: false,
        isRateLimit: all429,
        reason: all429
            ? `โควตาคำขอ Gemini API เต็มชั่วคราว (HTTP 429) — ${errors[0]}`
            : (errors.join(" | ") || "Gemini API error")
    };
}

export default async function handler(req, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Cache-Control", req.query.refresh === "1" ? "no-store" : "s-maxage=600, stale-while-revalidate=300");

    if (req.method === "OPTIONS") return res.status(200).end();

    const reqStartMs = Date.now();
    try {
        const forceRefresh = req.query.refresh === "1";
        const activeTradingDay = getActiveTradingDateStr(new Date());
        const nyCloseTH = getNyCloseTimeTextTH(new Date());
        const requestedDay = typeof req.query.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.day)
            ? req.query.day
            : activeTradingDay;

        const isTodayTradingDay = requestedDay === activeTradingDay;

        // Non-active days: return schedule only (0 Gemini calls, fast response)
        if (!isTodayTradingDay) {
            const { events: allRedEvents, maxDateTH } = await getForexFactoryRedEvents(forceRefresh);
            const feedPendingNextWeek = Boolean(maxDateTH && requestedDay > maxDateTH);

            const dayCounts = {};
            allRedEvents.forEach(e => {
                dayCounts[e.dateTH] = (dayCounts[e.dateTH] || 0) + 1;
            });
            const availableDays = Object.keys(dayCounts).sort().map(d => ({
                date: d,
                count: dayCounts[d]
            }));
            const dayEvents = allRedEvents
                .filter(e => e.dateTH === requestedDay)
                .sort((a, b) => a.timestamp - b.timestamp)
                .map(e => ({
                    title: e.title,
                    country: e.country,
                    timeTH: e.timeTH,
                    actual: e.actual || "",
                    forecast: e.forecast,
                    previous: e.previous,
                    biasLabel: e.actual ? "RELEASED" : "SCHEDULED",
                    volatilityLevel: "HIGH",
                    affectedPairs: "XAUUSD, NQ1!, BTCUSD",
                    likelyScenario: ""
                }));

            return res.status(200).json({
                date: requestedDay,
                activeTradingDay,
                nyCloseTH,
                timezone: TH_TIMEZONE,
                scheduleOnly: true,
                feedPendingNextWeek,
                aiEnabled: false,
                availableDays,
                events: dayEvents,
                cacheSource: "schedule",
                latencyMs: Date.now() - reqStartMs
            });
        }

        const cacheKey = `day_${requestedDay}`;

        // 1. Check RAM cache (instant)
        const memCached = memoryCache.get(cacheKey);
        if (!forceRefresh && memCached && (Date.now() - memCached.ts) < CACHE_TTL_MS) {
            return res.status(200).json({
                ...memCached.payload,
                activeTradingDay,
                nyCloseTH,
                cached: true,
                cacheSource: "memory",
                latencyMs: Date.now() - reqStartMs
            });
        }

        // 2. Check Supabase persistent cache + fetch live feeds in parallel only when needed
        let staleSbPayload = null;
        if (!forceRefresh) {
            const sbCached = await readSupabaseCache(cacheKey, CACHE_TTL_MS);
            if (sbCached?.payload) {
                if (sbCached.isFresh) {
                    memoryCache.set(cacheKey, { ts: Date.now(), payload: sbCached.payload });
                    return res.status(200).json({
                        ...sbCached.payload,
                        activeTradingDay,
                        nyCloseTH,
                        cached: true,
                        cacheSource: "supabase",
                        latencyMs: Date.now() - reqStartMs
                    });
                }
                if (sbCached.payload.aiEnabled) {
                    staleSbPayload = sbCached.payload;
                }
            }
        }

        // 3. Fetch Forex Factory, external news, and live market snapshot in parallel
        const [ffData, externalHeadlines, marketSnapshot] = await Promise.all([
            getForexFactoryRedEvents(forceRefresh),
            getExternalMacroHeadlines(forceRefresh),
            getLiveMarketSnapshot(forceRefresh)
        ]);

        const allRedEvents = ffData.events;
        const feedPendingNextWeek = Boolean(ffData.maxDateTH && requestedDay > ffData.maxDateTH);

        const dayCounts = {};
        allRedEvents.forEach(e => {
            dayCounts[e.dateTH] = (dayCounts[e.dateTH] || 0) + 1;
        });

        const availableDays = Object.keys(dayCounts).sort().map(d => ({
            date: d,
            count: dayCounts[d]
        }));

        const dayEvents = allRedEvents
            .filter(e => e.dateTH === requestedDay)
            .sort((a, b) => a.timestamp - b.timestamp);

        const aiResult = await callGeminiAnalysis(requestedDay, dayEvents, externalHeadlines, marketSnapshot, feedPendingNextWeek);
        let payload;

        if (!aiResult.ok) {
            if (aiResult.isRateLimit && staleSbPayload) {
                return res.status(200).json({
                    ...staleSbPayload,
                    activeTradingDay,
                    nyCloseTH,
                    feedPendingNextWeek,
                    marketSnapshot: marketSnapshot.length ? marketSnapshot : staleSbPayload.marketSnapshot,
                    cached: true,
                    cacheSource: "supabase-stale",
                    latencyMs: Date.now() - reqStartMs
                });
            }
            payload = buildFallbackResponse(
                requestedDay,
                allRedEvents,
                availableDays,
                aiResult.reason,
                externalHeadlines,
                marketSnapshot,
                feedPendingNextWeek
            );
            if (dayEvents.length === 0 && !feedPendingNextWeek) {
                payload.dailyBias = "ไม่มีข่าวกล่องแดง USD (High Impact) ในวันนี้";
                payload.summary = "ตาราง Forex Factory ไม่พบข่าวกล่องแดง USD ในวันที่เลือก แนวโน้มราคามักวิ่งตามโครงสร้างเทคนิคและข่าวนอก";
            }
        } else {
            const ai = aiResult.data;
            const aiEvents = Array.isArray(ai.events) ? ai.events : [];

            const mergedEvents = dayEvents.map(ev => {
                const match = aiEvents.find(a =>
                    String(a.title || "").trim().toLowerCase() === ev.title.trim().toLowerCase()
                ) || {};
                return {
                    title: ev.title,
                    country: ev.country,
                    timeTH: ev.timeTH,
                    actual: ev.actual || "",
                    forecast: ev.forecast,
                    previous: ev.previous,
                    biasLabel: match.biasLabel || (ev.actual ? "RELEASED" : "HIGH IMPACT"),
                    volatilityLevel: match.volatilityLevel || "HIGH",
                    affectedPairs: match.affectedPairs || "XAUUSD, NQ1!, BTCUSD",
                    likelyScenario: match.likelyScenario || "จับตาตัวเลขจริงเทียบกับค่า Forecast ในช่วงข่าวออก"
                };
            });

            payload = {
                date: requestedDay,
                timezone: TH_TIMEZONE,
                aiEnabled: true,
                feedPendingNextWeek,
                model: aiResult.model,
                availableDays,
                overallSentiment: ai.overallSentiment || "VOLATILE",
                dailyBias: ai.dailyBias || "ผันผวนตามข่าวกล่องแดง",
                summary: ai.summary || "",
                goldBias: ai.goldBias || "-",
                nasdaqBias: ai.nasdaqBias || "-",
                btcBias: ai.btcBias || "-",
                cautionWindow: ai.cautionWindow || "-",
                killzonePlan: ai.killzonePlan || "",
                conflictWarning: ai.conflictWarning || "",
                probabilities: normalizeProbabilities(ai.probabilities, dayEvents.length > 0),
                probabilityReason: ai.probabilityReason || "ประเมินจากข่าวกล่องแดง USD, ข่าวนอก และราคาตลาดสด",
                dailyFocus: (() => {
                    const fallbackRanking = buildDefaultPairRanking(marketSnapshot, dayEvents.length > 0);
                    const lvlMap = Object.fromEntries(fallbackRanking.map(r => [r.symbol, r]));
                    const rawRank = Array.isArray(ai.dailyFocus?.ranking) && ai.dailyFocus.ranking.length > 0
                        ? ai.dailyFocus.ranking
                        : fallbackRanking;
                    const mergedRank = rawRank.map(r => {
                        const sym = String(r.symbol || "").toUpperCase();
                        const lvl = lvlMap[sym] || lvlMap[sym === "GOLD" ? "XAUUSD" : sym] || {};
                        return {
                            symbol: sym === "GOLD" ? "XAUUSD" : sym,
                            action: ["BUY", "SELL", "WAIT"].includes(String(r.action || "").toUpperCase())
                                ? String(r.action).toUpperCase()
                                : "WAIT",
                            score: Math.min(100, Math.max(0, Math.round(Number(r.score) || 50))),
                            pdh: lvl.pdh ?? null,
                            pdl: lvl.pdl ?? null,
                            zone: lvl.zone ?? null,
                            positionPct: lvl.positionPct ?? null,
                            sweepStatus: lvl.sweepStatus ?? null,
                            note: r.note || lvl.note || "-"
                        };
                    }).sort((a, b) => b.score - a.score);

                    const top = mergedRank[0];
                    return {
                        bestPick: ai.dailyFocus?.bestPick || top?.symbol || "WAIT",
                        bestAction: ["BUY", "SELL", "WAIT"].includes(String(ai.dailyFocus?.bestAction || "").toUpperCase())
                            ? String(ai.dailyFocus.bestAction).toUpperCase()
                            : (top?.action || "WAIT"),
                        bestConfidence: (() => {
                            const raw = Number(ai.dailyFocus?.bestConfidence);
                            const topScore = top?.score || 50;
                            const chosen = Number.isFinite(raw) && raw > 0 ? Math.round((raw * 0.6) + (topScore * 0.4)) : topScore;
                            return Math.min(95, Math.max(15, chosen));
                        })(),
                        bestReason: ai.dailyFocus?.bestReason || "ประเมินรวมจากข่าวกล่องแดง USD, ข่าวนอก, DXY/US10Y และโซน PDH/PDL",
                        ranking: mergedRank
                    };
                })(),
                usdPressure: computeUsdPressure(marketSnapshot),
                marketSnapshot,
                externalHeadlines,
                events: mergedEvents
            };
        }

        if (payload.aiEnabled) {
            memoryCache.set(cacheKey, { ts: Date.now(), payload });
            await writeSupabaseCache(cacheKey, payload);
        }

        return res.status(200).json({
            ...payload,
            activeTradingDay,
            nyCloseTH,
            cacheSource: "live",
            latencyMs: Date.now() - reqStartMs
        });
    } catch (err) {
        return res.status(500).json({ error: err?.message || "Internal server error" });
    }
}