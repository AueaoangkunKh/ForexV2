// Vercel Serverless Function: place at `api/news-analysis.js`
// Env Vars on Vercel:
// - GEMINI_API_KEY (required for AI)
// - SUPABASE_URL & SUPABASE_KEY (optional, used for persistent cache across cold starts)
// - GEMINI_MODEL (optional, default: gemini-3.8-flash)

const FF_CALENDAR_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
const EXTERNAL_RSS_URLS = [
    "https://news.google.com/rss/search?q=(XAUUSD+OR+gold+price+OR+Federal+Reserve+OR+US+dollar+DXY)+when:2d&hl=en-US&gl=US&ceid=US:en"
];
const TH_TIMEZONE = "Asia/Bangkok";

const CACHE_TTL_MS = 30 * 60 * 1000;      // 30 min for AI day analysis
const FF_CACHE_TTL_MS = 15 * 60 * 1000;   // 15 min for Forex Factory raw feed
const MKT_CACHE_TTL_MS = 5 * 60 * 1000;   // 5 min for live DXY / US10Y / Gold quotes

const memoryCache = new Map();
let ffFeedCache = { ts: 0, events: null };
let extNewsCache = { ts: 0, items: [] };
let marketCache = { ts: 0, data: null };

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

function getNyCloseTimeTextTH(dateObj = new Date()) {
    // Determine whether New York is currently on EDT (UTC-4 -> 04:00 น.) or EST (UTC-5 -> 05:00 น.)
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
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1800);
        const res = await fetch(
            `${sb.url}/rest/v1/news_cache?cache_key=eq.${encodeURIComponent(cacheKey)}&select=payload,updated_at&limit=1`,
            {
                signal: controller.signal,
                headers: {
                    apikey: sb.key,
                    Authorization: `Bearer ${sb.key}`
                }
            }
        );
        clearTimeout(timer);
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
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1800);
        const res = await fetch(`${sb.url}/rest/v1/news_cache?on_conflict=cache_key`, {
            method: "POST",
            signal: controller.signal,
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
        });
        clearTimeout(timer);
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
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1800);
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
        const res = await fetch(url, {
            signal: controller.signal,
            headers: { "User-Agent": "Mozilla/5.0 (compatible; TradingTerminal/2.0)" }
        });
        clearTimeout(timer);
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

        // Extract previous completed daily candle for deterministic ICT metrics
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
async function getForexFactoryRedEvents(forceRefresh = false) {
    const isMemFresh = ffFeedCache.events && (Date.now() - ffFeedCache.ts) < FF_CACHE_TTL_MS;
    if (!forceRefresh && isMemFresh) {
        return { events: ffFeedCache.events, fromCache: true };
    }

    // Check Supabase persistent feed cache before hitting Forex Factory
    let staleFallback = ffFeedCache.events;
    if (!forceRefresh) {
        const sbFeed = await readSupabaseCache("ff_red_usd_feed", FF_CACHE_TTL_MS);
        if (sbFeed?.payload && Array.isArray(sbFeed.payload)) {
            if (sbFeed.isFresh) {
                ffFeedCache = { ts: Date.now(), events: sbFeed.payload };
                return { events: sbFeed.payload, fromCache: true };
            }
            staleFallback = sbFeed.payload;
        }
    }

    const ffRes = await fetch(FF_CALENDAR_URL, {
        headers: {
            "User-Agent": "Mozilla/5.0 (compatible; TradingTerminal/2.0)",
            "Accept": "application/json"
        }
    });

    if (!ffRes.ok) {
        if (staleFallback) {
            return { events: staleFallback, fromCache: true, stale: true };
        }
        throw new Error(
            ffRes.status === 429
                ? "Forex Factory จำกัดจำนวนการดึงข้อมูลชั่วคราว (HTTP 429) กรุณารอ 2–5 นาทีแล้วกด Refresh อีกครั้ง"
                : `ไม่สามารถดึงข้อมูล Forex Factory ได้ (HTTP ${ffRes.status})`
        );
    }

    const rawEvents = await ffRes.json();
    const allRedEvents = (Array.isArray(rawEvents) ? rawEvents : [])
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

    ffFeedCache = { ts: Date.now(), events: allRedEvents };
    await writeSupabaseCache("ff_red_usd_feed", allRedEvents);
    return { events: allRedEvents, fromCache: false };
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
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 1800);
            const res = await fetch(rssUrl, {
                signal: controller.signal,
                headers: { "User-Agent": "Mozilla/5.0 (compatible; TradingTerminal/2.0)" }
            });
            clearTimeout(timer);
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

    const items = specs.map(({ key, display }) => {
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

    return items;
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

function buildFallbackResponse(selectedDate, allRedEvents, availableDays, reason, externalHeadlines = [], marketSnapshot = []) {
    const dayEvents = allRedEvents.filter(e => e.dateTH === selectedDate);
    const clusters = detectSimultaneousClusters(dayEvents);

    return {
        date: selectedDate,
        timezone: TH_TIMEZONE,
        aiEnabled: false,
        fallbackReason: reason,
        availableDays,
        dailyBias: dayEvents.length > 0
            ? `มีข่าวกล่องแดง ${dayEvents.length} รายการ (รอการวิเคราะห์จาก AI)`
            : "ไม่มีข่าวกล่องแดง USD ในวันนี้ — เน้นเทคนิคเป็นหลัก",
        overallSentiment: dayEvents.length > 0 ? "VOLATILE" : "NEUTRAL",
        summary: dayEvents.length > 0
            ? "ดึงข้อมูลข่าว High Impact จาก Forex Factory สำเร็จ แต่ยังไม่สามารถเรียกใช้ AI วิเคราะห์ได้ในขณะนี้"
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

async function callGeminiAnalysis(selectedDate, dayEvents, externalHeadlines = [], marketSnapshot = []) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        return { ok: false, reason: "ยังไม่ได้ตั้งค่า GEMINI_API_KEY ใน Vercel Environment Variables" };
    }

    const modelsToTry = [...new Set([
        process.env.GEMINI_MODEL || "gemini-3.8-flash",
        "gemini-3.5-flash-lite",
        "gemini-3.1-flash-lite",
        "gemini-3.6-flash"
    ].filter(Boolean))];

    const eventsCompact = dayEvents.length > 0
        ? dayEvents.map(e => `- ${e.timeTH} | ${e.title} | Act:${e.actual || "PENDING"} Fcst:${e.forecast || "N/A"} Prev:${e.previous || "N/A"}`).join("\n")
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

    const prompt = `คุณคือนักวิเคราะห์มหภาค+ICT/SMC (XAUUSD, NQ1!, BTCUSD) วิเคราะห์จากข้อมูลจริงด้านล่างเท่านั้น ห้ามแต่งตัวเลขเพิ่ม
วันที่: ${selectedDate} (เวลาไทย)
[1. ข่าวกล่องแดง USD]
${eventsCompact}
${clusters.length > 0 ? `ข่าวชนเวลา: ${clusters.join(", ")}` : ""}
[2. ข่าวนอกล่าสุด]
${extPayload}
[3. โครงสร้างราคา & สัญญาณคำนวณจริง]
แรงกดดัน USD: ${usdPressure.label} (${usdPressure.note})
${mktPayload}

กติกาการวิเคราะห์:
- ถ้าข่าวไหนมีค่า "actual" ออกแล้ว ให้วิเคราะห์โดยเทียบ Actual vs Forecast (Beat/Miss/Inline) ว่าหนุนหรือกดดัน XAUUSD จริงอย่างไร
- ถ้าข่าวยังไม่ออก ให้เทียบ Forecast vs Previous + โทนข่าวนอก + ทิศทาง DXY/US10Y เพื่อประเมินความน่าจะเป็น
- ประเมินความน่าจะเป็นของ XAUUSD / ตลาด (bearish + bullish + choppy ต้องรวมกันเท่ากับ 100 พอดี)
- ให้คำแนะนำเชิง Killzone (ก่อนข่าว vs หลังข่าว) และเตือนจุดเสี่ยงถ้าข่าวออกพร้อมกันหลายตัวแล้วข้อมูลขัดแย้งกัน

ตอบเป็นภาษาไทย กระชับ ตรงประเด็น และส่งกลับเป็น JSON เท่านั้นตามโครงสร้างนี้:
{
  "overallSentiment": "BULLISH" | "BEARISH" | "VOLATILE" | "NEUTRAL",
  "dailyBias": "สรุปแนวโน้มหลักของวันสั้นๆ 1 บรรทัด",
  "summary": "สรุปภาพรวมความเสี่ยง ทิศทาง DXY/Yield และทิศทางตลาด 2-3 ประโยค",
  "probabilities": {
    "bearish": 0,
    "bullish": 0,
    "choppy": 0
  },
  "probabilityReason": "เหตุผลสั้นๆ 1 ประโยคว่าทำไมให้เปอร์เซ็นต์แบบนี้ โดยอิงทั้งข่าวใน ข่าวนอก และราคา DXY/US10Y",
  "killzonePlan": "แนวทางรับมือช่วงก่อนข่าว vs หลังข่าวใน London/NY Killzone 1-2 ประโยค (เช่น ระวัง Sweep High-Low ก่อนข่าว 20:30 น.)",
  "conflictWarning": "คำเตือนกรณีมีข่าวแดงออกเวลาเดียวกัน (ถ้าไม่มีให้ใส่ค่าว่าง \"\")",
  "dailyFocus": {
    "bestPick": "XAUUSD" | "NQ1!" | "BTCUSD" | "WAIT",
    "bestAction": "BUY" | "SELL" | "WAIT",
    "bestConfidence": 0,
    "bestReason": "เหตุผลสั้นๆ 1 ประโยคว่าทำไมวันนี้คู่และหน้านี้มี Confluence ดีที่สุด (รวมข่าวใน+ข่าวนอก+DXY/US10Y+โซน Premium/Discount เทียบ PDH/PDL)",
    "ranking": [
      { "symbol": "XAUUSD", "action": "BUY" | "SELL" | "WAIT", "score": 0, "note": "แผนสั้นๆ เช่น รอ Sweep PDL แล้วหา Buy" },
      { "symbol": "NQ1!", "action": "BUY" | "SELL" | "WAIT", "score": 0, "note": "แผนสั้นๆ" },
      { "symbol": "BTCUSD", "action": "BUY" | "SELL" | "WAIT", "score": 0, "note": "แผนสั้นๆ" }
    ]
  },
  "goldBias": "แนวโน้ม XAUUSD แบบสั้น",
  "nasdaqBias": "แนวโน้ม NQ1! แบบสั้น",
  "btcBias": "แนวโน้ม BTCUSD แบบสั้น",
  "cautionWindow": "ช่วงเวลาที่ควรระวังความผันผวนเป็นพิเศษ (เวลาไทย)",
  "events": [
    {
      "title": "ชื่อข่าวตรงตามต้นฉบับ",
      "biasLabel": "เช่น ดีกว่าคาด หนุนทอง / แย่กว่าคาด / ผันผวนสูง",
      "volatilityLevel": "EXTREME" | "HIGH" | "MEDIUM",
      "affectedPairs": "คู่หลักที่กระทบ",
      "likelyScenario": "ถ้ามี Actual แล้วให้สรุปผลเทียบ Forecast ทันที; ถ้ายังไม่ออกให้เทียบ Forecast กับ Previous และอธิบายว่าสูงกว่า/ต่ำกว่าคาดจะกดดันหรือหนุน XAUUSD อย่างไร"
    }
  ]
}
ห้ามใช้คำรับประกันผลกำไรหรือความแน่นอน 100% ให้ใช้ถ้อยคำเชิงแนวโน้มและความน่าจะเป็นเท่านั้น`;

    const errors = [];

    for (let i = 0; i < modelsToTry.length; i++) {
        const model = modelsToTry[i];
        try {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
            const response = await fetch(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "x-goog-api-key": apiKey
                },
                body: JSON.stringify({
                    contents: [{ role: "user", parts: [{ text: prompt }] }],
                    generationConfig: {
                        temperature: 0.15,
                        maxOutputTokens: 950,
                        responseMimeType: "application/json",
                        thinkingConfig: { thinkingLevel: "MINIMAL" }
                    }
                })
            });

            if (!response.ok) {
                // Retry once without thinkingConfig if model rejects it with 400
                if (response.status === 400) {
                    const retryRes = await fetch(url, {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            "x-goog-api-key": apiKey
                        },
                        body: JSON.stringify({
                            contents: [{ role: "user", parts: [{ text: prompt }] }],
                            generationConfig: {
                                temperature: 0.15,
                                maxOutputTokens: 950,
                                responseMimeType: "application/json"
                            }
                        })
                    });
                    if (retryRes.ok) {
                        const retryData = await retryRes.json();
                        const rawText = retryData?.candidates?.[0]?.content?.parts?.[0]?.text || "";
                        const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
                        const parsed = JSON.parse(cleaned);
                        return { ok: true, model, data: parsed };
                    }
                }
                let detail = "";
                try {
                    const errJson = await response.json();
                    detail = errJson?.error?.message ? ` (${errJson.error.message.slice(0, 90)})` : "";
                } catch {}
                errors.push(`${model}: HTTP ${response.status}${detail}`);
                if (response.status === 503 && i < modelsToTry.length - 1) {
                    await new Promise(r => setTimeout(r, 350));
                }
                continue;
            }

            const data = await response.json();
            const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
            const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
            const parsed = JSON.parse(cleaned);
            return { ok: true, model, data: parsed };
        } catch (err) {
            errors.push(`${model}: ${err?.message || "error"}`);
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
        const requestedDay = typeof req.query.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.day)
            ? req.query.day
            : getNyTradingDateStr(new Date());

        const activeTradingDay = getNyTradingDateStr(new Date());
        const nyCloseTH = getNyCloseTimeTextTH(new Date());
        const isTodayTradingDay = requestedDay === activeTradingDay;

        // For other days: return Forex Factory USD schedule only (0 Gemini calls, 0 wasted quota!)
        if (!isTodayTradingDay) {
            const { events: allRedEvents } = await getForexFactoryRedEvents(false);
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
                aiEnabled: false,
                availableDays,
                events: dayEvents,
                cacheSource: "schedule",
                latencyMs: Date.now() - reqStartMs
            });
        }

        const cacheKey = `day_${requestedDay}`;

        // 1. Check RAM cache
        const memCached = memoryCache.get(cacheKey);
        if (!forceRefresh && memCached && (Date.now() - memCached.ts) < CACHE_TTL_MS) {
            return res.status(200).json({ ...memCached.payload, activeTradingDay, nyCloseTH, cached: true, cacheSource: "memory", latencyMs: Date.now() - reqStartMs });
        }

        // 2. Check Supabase persistent cache (survives Vercel cold starts)
        let staleSbPayload = null;
        const sbCached = await readSupabaseCache(cacheKey, CACHE_TTL_MS);
        if (sbCached?.payload) {
            if (!forceRefresh && sbCached.isFresh) {
                memoryCache.set(cacheKey, { ts: Date.now(), payload: sbCached.payload });
                return res.status(200).json({ ...sbCached.payload, activeTradingDay, nyCloseTH, cached: true, cacheSource: "supabase", latencyMs: Date.now() - reqStartMs });
            }
            if (sbCached.payload.aiEnabled) {
                staleSbPayload = sbCached.payload;
            }
        }

        // 3. Fetch Forex Factory, external news, and live market snapshot in parallel
        const [{ events: allRedEvents }, externalHeadlines, marketSnapshot] = await Promise.all([
            getForexFactoryRedEvents(false),
            getExternalMacroHeadlines(forceRefresh),
            getLiveMarketSnapshot(forceRefresh)
        ]);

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

        const aiResult = await callGeminiAnalysis(requestedDay, dayEvents, externalHeadlines, marketSnapshot);
        let payload;

        if (!aiResult.ok) {
            if (aiResult.isRateLimit && staleSbPayload) {
                return res.status(200).json({
                    ...staleSbPayload,
                    marketSnapshot: marketSnapshot.length ? marketSnapshot : staleSbPayload.marketSnapshot,
                    cached: true,
                    cacheSource: "supabase-stale"
                });
            }
            payload = buildFallbackResponse(requestedDay, allRedEvents, availableDays, aiResult.reason, externalHeadlines, marketSnapshot);
            if (dayEvents.length === 0) {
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

        // Only cache when AI succeeded so temporary 429 fallbacks don't stick
        if (payload.aiEnabled) {
            memoryCache.set(cacheKey, { ts: Date.now(), payload });
            await writeSupabaseCache(cacheKey, payload);
        }

        return res.status(200).json({ ...payload, activeTradingDay, nyCloseTH, cacheSource: "live", latencyMs: Date.now() - reqStartMs });
    } catch (err) {
        return res.status(500).json({ error: err?.message || "Internal server error" });
    }
}