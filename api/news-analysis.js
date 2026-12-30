// Vercel Serverless Function: place at `api/news-analysis.js`
// Env Vars on Vercel:
// - GEMINI_API_KEY (required for AI)
// - SUPABASE_URL & SUPABASE_KEY (optional, strongly recommended for persistent Daily Bias Lock)
// - GEMINI_MODEL (optional, default: gemini-3.5-flash-lite)

const FF_CALENDAR_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
const EXTERNAL_RSS_URLS = [
    "https://news.google.com/rss/search?q=(XAUUSD+OR+gold+price+OR+Federal+Reserve+OR+US+dollar+DXY)+when:2d&hl=en-US&gl=US&ceid=US:en",
    "https://news.google.com/rss/search?q=(Nasdaq+futures+OR+US+10-year+yield+OR+risk+sentiment+VIX)+when:2d&hl=en-US&gl=US&ceid=US:en"
];
const TH_TIMEZONE = "Asia/Bangkok";

const BIAS_LOCK_TTL_MS = 24 * 60 * 60 * 1000; // Locked for the entire trading day (until next NY Close)
const FF_CACHE_TTL_MS = 10 * 60 * 1000;       // 10 min for Forex Factory feed (actuals update faster)
const MKT_CACHE_TTL_MS = 3 * 60 * 1000;       // 3 min for live price ticker strip

const SB_TIMEOUT_MS = 1200;
const FF_TIMEOUT_MS = 2800;
const RSS_TIMEOUT_MS = 1600;
const MKT_TIMEOUT_MS = 1800;
const GEMINI_TIMEOUT_MS = 9500;

const lockedBiasMemoryCache = new Map();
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
    // Shift +7h in America/New_York so 17:00 ET (NY Close: 04:00/05:00 น. ไทย) rolls into the next trading date automatically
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
    const dow = dt.getUTCDay();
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
   SUPABASE PERSISTENT CACHE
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
            updatedAt: row.updated_at,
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
   DETERMINISTIC HTF DAILY BIAS ENGINE (D1 CANDLES)
====================== */
function computeEMA(values, period) {
    if (!Array.isArray(values) || values.length < period) return null;
    const k = 2 / (period + 1);
    let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
    for (let i = period; i < values.length; i++) {
        ema = values[i] * k + ema * (1 - k);
    }
    return ema;
}

function getMondayKey(tsSec) {
    const d = new Date(tsSec * 1000);
    const day = d.getUTCDay(); // 0=Sun..6=Sat
    const diff = day === 0 ? -6 : 1 - day;
    const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + diff));
    return mon.toISOString().slice(0, 10);
}

function computeD1Structure(candles) {
    // Compare last 2 completed swings (3-day vs prior 3-day window) for robust, non-flickering D1 structure
    if (candles.length < 6) return "RANGE";
    const recent = candles.slice(-3);
    const prior = candles.slice(-6, -3);
    const rHigh = Math.max(...recent.map(c => c.high));
    const rLow = Math.min(...recent.map(c => c.low));
    const pHigh = Math.max(...prior.map(c => c.high));
    const pLow = Math.min(...prior.map(c => c.low));

    if (rHigh > pHigh && rLow >= pLow) return "BULL_STRUCTURE";
    if (rLow < pLow && rHigh <= pHigh) return "BEAR_STRUCTURE";
    return "RANGE";
}

async function fetchYahooQuote(symbol, label) {
    try {
        // Fetch 2mo of D1 candles so EMA20, EMA50, Weekly Open, PWH/PWL, and D1 structure are grounded in completed daily closes
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=2mo`;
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
        const prevCloseMeta = Number(meta?.chartPreviousClose || meta?.previousClose);
        if (!Number.isFinite(price)) return null;

        const decimals = price > 100 ? 2 : 3;
        const timestamps = result?.timestamp || [];
        const quote = result?.indicators?.quote?.[0] || {};
        const valid = [];
        for (let i = 0; i < timestamps.length; i++) {
            const o = quote.open?.[i];
            const h = quote.high?.[i];
            const l = quote.low?.[i];
            const c = quote.close?.[i];
            if (Number.isFinite(o) && Number.isFinite(h) && Number.isFinite(l) && Number.isFinite(c)) {
                valid.push({ ts: timestamps[i], open: o, high: h, low: l, close: c });
            }
        }

        // Completed daily candles (exclude current forming candle)
        const completed = valid.length >= 2 ? valid.slice(0, -1) : valid;
        const todayCandle = valid.length >= 1 ? valid[valid.length - 1] : null;
        const prevCandle = completed.length >= 1 ? completed[completed.length - 1] : null;
        const prevClose = prevCandle ? prevCandle.close : prevCloseMeta;

        const changePct = Number.isFinite(prevClose) && prevClose !== 0
            ? ((price - prevClose) / prevClose) * 100
            : 0;

        // 5-day trend change (anchored to completed D1 close, resistant to 8AM vs 12PM noise)
        const ref5 = completed.length >= 6 ? completed[completed.length - 6].close : (completed[0]?.close || prevClose);
        const trend5dPct = Number.isFinite(ref5) && ref5 !== 0 && prevCandle
            ? ((prevCandle.close - ref5) / ref5) * 100
            : 0;

        let pdh = null, pdl = null, eq = null, zone = null, prevDir = null;
        let positionPct = null, sweepStatus = "INSIDE";
        let ema20 = null, ema50 = null, d1Structure = "RANGE";
        let weeklyOpen = null, vsWeeklyOpen = "AT_WO";
        let pwh = null, pwl = null;

        if (prevCandle) {
            pdh = Number(prevCandle.high.toFixed(decimals));
            pdl = Number(prevCandle.low.toFixed(decimals));
            eq = Number(((pdh + pdl) / 2).toFixed(decimals));
            prevDir = prevCandle.close >= prevCandle.open ? "BULL" : "BEAR";

            const range = pdh - pdl;
            if (range > 0) {
                positionPct = Math.round(((price - pdl) / range) * 100);
            }
            // Use previous completed D1 close vs its own EQ for locked HTF zone context
            if (price > eq) zone = "PREMIUM";
            else if (price < eq) zone = "DISCOUNT";
            else zone = "EQ";

            if (todayCandle) {
                if (todayCandle.high > pdh && todayCandle.low < pdl) sweepStatus = "OUTSIDE_BOTH";
                else if (todayCandle.high > pdh) sweepStatus = price < pdh ? "SWEPT_PDH_REJECT" : "ABOVE_PDH";
                else if (todayCandle.low < pdl) sweepStatus = price > pdl ? "SWEPT_PDL_REJECT" : "BELOW_PDL";
            }
        }

        if (completed.length >= 20) {
            const closes = completed.map(c => c.close);
            const e20 = computeEMA(closes, 20);
            const e50 = computeEMA(closes, Math.min(50, closes.length));
            if (e20 !== null) ema20 = Number(e20.toFixed(decimals));
            if (e50 !== null) ema50 = Number(e50.toFixed(decimals));
        }

        d1Structure = computeD1Structure(completed);

        // Weekly Open & Previous Week High/Low
        if (valid.length >= 2) {
            const curWeekKey = getMondayKey(valid[valid.length - 1].ts);
            const curWeekCandles = valid.filter(c => getMondayKey(c.ts) === curWeekKey);
            const prevWeekCandles = valid.filter(c => getMondayKey(c.ts) < curWeekKey);

            if (curWeekCandles.length > 0) {
                weeklyOpen = Number(curWeekCandles[0].open.toFixed(decimals));
                // Anchor to prevCandle.close for locked daily direction vs Weekly Open
                const refPrice = prevCandle ? prevCandle.close : price;
                if (refPrice > weeklyOpen) vsWeeklyOpen = "ABOVE_WO";
                else if (refPrice < weeklyOpen) vsWeeklyOpen = "BELOW_WO";
            }

            if (prevWeekCandles.length > 0) {
                const lastPrevWeekKey = getMondayKey(prevWeekCandles[prevWeekCandles.length - 1].ts);
                const lastWeek = prevWeekCandles.filter(c => getMondayKey(c.ts) === lastPrevWeekKey);
                if (lastWeek.length > 0) {
                    pwh = Number(Math.max(...lastWeek.map(c => c.high)).toFixed(decimals));
                    pwl = Number(Math.min(...lastWeek.map(c => c.low)).toFixed(decimals));
                }
            }
        }

        // Compute locked D1 close reference for stable scoring
        const d1Close = prevCandle ? Number(prevCandle.close.toFixed(decimals)) : Number(price.toFixed(decimals));

        return {
            symbol: label,
            price: Number(price.toFixed(decimals)),
            d1Close,
            changePct: Number(changePct.toFixed(2)),
            trend5dPct: Number(trend5dPct.toFixed(2)),
            pdh,
            pdl,
            eq,
            zone,
            prevDir,
            positionPct,
            sweepStatus,
            ema20,
            ema50,
            d1Structure,
            weeklyOpen,
            vsWeeklyOpen,
            pwh,
            pwl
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
        fetchYahooQuote("^VIX", "VIX"),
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

function computeUsdPressureHTF(marketSnapshot = []) {
    const map = Object.fromEntries(marketSnapshot.map(m => [m.symbol, m]));
    const dxy5d = Number(map["DXY"]?.trend5dPct || 0);
    const us10y5d = Number(map["US10Y"]?.trend5dPct || 0);
    const vix = Number(map["VIX"]?.price || 0);
    const dxyStruct = map["DXY"]?.d1Structure || "RANGE";

    const combined = dxy5d * 0.65 + us10y5d * 0.35;
    let label = "MIXED_USD";
    let note = `5D DXY ${dxy5d >= 0 ? "+" : ""}${dxy5d}% / US10Y ${us10y5d >= 0 ? "+" : ""}${us10y5d}%`;
    if (combined >= 0.4 || (combined >= 0.15 && dxyStruct === "BULL_STRUCTURE")) {
        label = "BULLISH_USD";
        note += " (กดดันทอง/Risk)";
    } else if (combined <= -0.4 || (combined <= -0.15 && dxyStruct === "BEAR_STRUCTURE")) {
        label = "BEARISH_USD";
        note += " (หนุนทอง/Risk)";
    } else {
        note += " (กรอบกลาง)";
    }
    if (vix > 0) note += ` • VIX ${vix}`;
    return { label, note, vix, dxy5d, us10y5d };
}

function computeLockedAssetBias(asset, usdPressure) {
    // Anchored STRICTLY to completed D1 candles + Weekly Open + 5D USD pressure
    // so the Daily Bias does NOT flip between 8:00 AM and 12:00 PM!
    if (!asset) {
        return { action: "WAIT", score: 50, confidence: 50, factors: [], invalidation: "-" };
    }

    let raw = 0; // -100 to +100
    const factors = [];

    // 1. D1 Market Structure (±30)
    if (asset.d1Structure === "BULL_STRUCTURE") {
        raw += 30;
        factors.push("D1 ขาขึ้น");
    } else if (asset.d1Structure === "BEAR_STRUCTURE") {
        raw -= 30;
        factors.push("D1 ขาลง");
    } else {
        factors.push("D1 ไซด์เวย์");
    }

    // 2. D1 Close vs EMA20 & EMA50 (±25)
    if (asset.ema20 !== null) {
        if (asset.d1Close > asset.ema20) {
            raw += 15;
            if (asset.ema50 !== null && asset.ema20 >= asset.ema50) {
                raw += 10;
                factors.push("เหนือ EMA20/50");
            } else {
                factors.push("เหนือ EMA20");
            }
        } else {
            raw -= 15;
            if (asset.ema50 !== null && asset.ema20 <= asset.ema50) {
                raw -= 10;
                factors.push("ใต้ EMA20/50");
            } else {
                factors.push("ใต้ EMA20");
            }
        }
    }

    // 3. Weekly Open alignment (±20)
    if (asset.vsWeeklyOpen === "ABOVE_WO") {
        raw += 20;
        factors.push("เหนือ Weekly Open");
    } else if (asset.vsWeeklyOpen === "BELOW_WO") {
        raw -= 20;
        factors.push("ใต้ Weekly Open");
    }

    // 4. 5D Macro USD Pressure (±25) — inverse for XAUUSD / NQ1! / BTCUSD
    if (usdPressure?.label === "BEARISH_USD") {
        raw += 20;
        factors.push("USD 5D อ่อน");
    } else if (usdPressure?.label === "BULLISH_USD") {
        raw -= 20;
        factors.push("USD 5D แข็ง");
    }

    // Clamp and map to unambiguous Daily Bias
    raw = Math.max(-100, Math.min(100, raw));
    const absScore = Math.abs(raw);
    let action = "WAIT";
    if (raw >= 25) action = "BUY";
    else if (raw <= -25) action = "SELL";

    const confidence = Math.min(90, Math.max(45, Math.round(45 + absScore * 0.45)));
    const invalidation = action === "BUY"
        ? (asset.pdl !== null ? `ปิด D1/H4 หลุด PDL ${asset.pdl}` : "หลุดโลว์วันก่อน")
        : action === "SELL"
            ? (asset.pdh !== null ? `ปิด D1/H4 ทะลุ PDH ${asset.pdh}` : "ทะลุไฮวันก่อน")
            : (asset.pdh !== null && asset.pdl !== null ? `รอเบรกกรอบ ${asset.pdl} – ${asset.pdh}` : "รอเลือกทาง");

    return {
        action,
        rawScore: raw,
        score: confidence,
        confidence,
        factors,
        invalidation
    };
}

function buildDefaultPairRanking(marketSnapshot = [], hasRedNews = false) {
    const map = Object.fromEntries((marketSnapshot || []).map(m => [m.symbol, m]));
    const usdPressure = computeUsdPressureHTF(marketSnapshot);
    const specs = [
        { key: "GOLD", display: "XAUUSD" },
        { key: "NQ1!", display: "NQ1!" },
        { key: "BTCUSD", display: "BTCUSD" }
    ];

    return specs.map(({ key, display }) => {
        const m = map[key];
        const locked = computeLockedAssetBias(m, usdPressure);
        const action = locked.action;
        const factorText = locked.factors.join(" • ");
        let note = hasRedNews
            ? `${factorText} | รอจังหวะหลังข่าวกล่องแดงตามหน้า ${action}`
            : (action === "BUY"
                ? `${factorText} | เน้นย่อ Buy / Sweep PDL`
                : action === "SELL"
                    ? `${factorText} | เน้นเด้ง Sell / Sweep PDH`
                    : `${factorText} | สัญญาณขัดแย้ง รอเบรกกรอบ PDH/PDL`);

        return {
            symbol: display,
            action,
            score: locked.score,
            pdh: m?.pdh ?? null,
            pdl: m?.pdl ?? null,
            pwh: m?.pwh ?? null,
            pwl: m?.pwl ?? null,
            weeklyOpen: m?.weeklyOpen ?? null,
            zone: m?.zone ?? null,
            positionPct: m?.positionPct ?? null,
            sweepStatus: m?.sweepStatus ?? null,
            factors: locked.factors,
            invalidation: locked.invalidation,
            note
        };
    }).sort((a, b) => b.score - a.score);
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
        const sbFeed = await readSupabaseCache("ff_red_usd_feed_v2", FF_CACHE_TTL_MS);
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
            return { dateTH: isNaN(dt) ? "" : getNyTradingDateStr(dt) };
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
                dateTH: isNaN(dt) ? "" : getNyTradingDateStr(dt),
                calendarDateTH: isNaN(dt) ? "" : formatDateKeyInTH(dt),
                timeTH: isNaN(dt) ? "-" : (() => {
                    const t = formatTimeTH(dt);
                    const tradingDay = getNyTradingDateStr(dt);
                    const calDay = formatDateKeyInTH(dt);
                    if (calDay !== tradingDay) {
                        const [, cm, cd] = calDay.split("-");
                        return `${t} (เช้ามืด ${Number(cd)}/${Number(cm)})`;
                    }
                    return t;
                })()
            };
        })
        .filter(e => e.dateTH)
        .sort((a, b) => a.timestamp - b.timestamp);

    ffFeedCache = { ts: Date.now(), events: allRedEvents, maxDateTH };
    writeSupabaseCache("ff_red_usd_feed_v2", allRedEvents).catch(() => {});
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

async function getExternalMacroHeadlines(forceRefresh = false, eventTitles = []) {
    const hasEventQuery = Array.isArray(eventTitles) && eventTitles.length > 0;
    const isFresh = !hasEventQuery && extNewsCache.items.length > 0 && (Date.now() - extNewsCache.ts) < FF_CACHE_TTL_MS;
    if (!forceRefresh && isFresh) return extNewsCache.items;

    const urls = [...EXTERNAL_RSS_URLS];
    if (hasEventQuery) {
        const cleanQuery = eventTitles
            .slice(0, 2)
            .map(t => String(t).replace(/[^a-zA-Z0-9\s]/g, " ").trim())
            .filter(Boolean)
            .join("+OR+");
        if (cleanQuery) {
            urls.push(
                `https://news.google.com/rss/search?q=(${encodeURIComponent(cleanQuery).replace(/%20/g, "+").replace(/%2BOR%2B/g, "+OR+")})+gold+OR+Fed+OR+USD+when:3d&hl=en-US&gl=US&ceid=US:en`
            );
        }
    }

    const results = await Promise.all(
        urls.map(async rssUrl => {
            try {
                const res = await fetchWithTimeout(
                    rssUrl,
                    { headers: { "User-Agent": "Mozilla/5.0 (compatible; TradingTerminal/2.0)" } },
                    RSS_TIMEOUT_MS
                );
                if (!res.ok) return [];
                const xml = await res.text();
                const matches = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 4);
                return matches.map(m => {
                    const block = m[1];
                    const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/);
                    const pubMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/);
                    const sourceMatch = block.match(/<source[^>]*>([\s\S]*?)<\/source>/);
                    if (!titleMatch) return null;
                    const title = decodeXmlEntities(titleMatch[1]);
                    const source = sourceMatch ? decodeXmlEntities(sourceMatch[1]) : "";
                    const pubDate = pubMatch ? decodeXmlEntities(pubMatch[1]) : "";
                    return title ? { title, source, pubDate } : null;
                }).filter(Boolean);
            } catch {
                return [];
            }
        })
    );

    const seen = new Set();
    const merged = [];
    for (const item of results.flat()) {
        const key = item.title.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
        if (merged.length >= 8) break;
    }

    if (merged.length > 0) {
        extNewsCache = { ts: Date.now(), items: merged };
    }
    return extNewsCache.items;
}

function normalizeProbabilities(raw, lockedGoldAction = "WAIT", hasRedNews = false) {
    const fallback = lockedGoldAction === "BUY"
        ? { bearish: 20, bullish: 55, choppy: 25 }
        : lockedGoldAction === "SELL"
            ? { bearish: 55, bullish: 20, choppy: 25 }
            : hasRedNews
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
    const ranking = buildDefaultPairRanking(marketSnapshot, dayEvents.length > 0);
    const top = ranking[0];
    const goldRank = ranking.find(r => r.symbol === "XAUUSD");
    const lockedAtTH = formatTimeTH(new Date());

    return {
        date: selectedDate,
        timezone: TH_TIMEZONE,
        aiEnabled: false,
        biasLocked: true,
        lockedAtTH,
        feedPendingNextWeek,
        fallbackReason: reason,
        availableDays,
        dailyBias: top
            ? `Bias วันนี้ (ล็อกตาม D1): ${top.symbol} ${top.action} (${top.factors.join(" • ")})`
            : "รอข้อมูลโครงสร้างตลาด D1",
        overallSentiment: goldRank?.action === "BUY" ? "BULLISH" : goldRank?.action === "SELL" ? "BEARISH" : (dayEvents.length > 0 ? "VOLATILE" : "NEUTRAL"),
        summary: feedPendingNextWeek
            ? "ใช้โครงสร้าง D1 (EMA20/50, Weekly Open, DXY/US10Y 5D) คำนวณ Bias วันนี้ให้แบบคงที่ตลอดวัน (Forex Factory ยังไม่อัปเดตสัปดาห์หน้า)"
            : "ใช้โครงสร้าง D1 (EMA20/50, Weekly Open, DXY/US10Y 5D) คำนวณ Bias วันนี้ให้แบบคงที่ตลอดวัน",
        goldBias: goldRank ? `${goldRank.action} — ${goldRank.factors.join(", ")}` : "-",
        nasdaqBias: ranking.find(r => r.symbol === "NQ1!")?.note || "-",
        btcBias: ranking.find(r => r.symbol === "BTCUSD")?.note || "-",
        cautionWindow: dayEvents.length > 0 ? [...new Set(dayEvents.map(e => e.timeTH))].slice(0, 3).join(", ") : "-",
        killzonePlan: dayEvents.length > 0
            ? "เน้นหาจังหวะหลังข่าวกล่องแดงออกตามหน้า Bias หลักของวัน หากหลุดจุด Invalidation ให้ยกเลิกแผน"
            : "เทรดตามหน้า Bias หลักของวันใน London / NY Killzone โดยรอย่อ/เด้งเข้าใกล้ PDH/PDL หรือ Weekly Open",
        conflictWarning: clusters.length > 0
            ? `พบข่าวกล่องแดงออกชนกันเวลาเดียว: ${clusters.join(", ")} — ระวังไส้เทียนกวาดสองฝั่ง (Whipsaw)`
            : "",
        probabilities: normalizeProbabilities(null, goldRank?.action, dayEvents.length > 0),
        probabilityReason: "คำนวณจากคะแนน HTF D1 Structure + EMA20/50 + Weekly Open + DXY/US10Y 5 วัน",
        dailyFocus: {
            bestPick: top?.symbol || "WAIT",
            bestAction: top?.action || "WAIT",
            bestConfidence: top?.score || 50,
            invalidation: top?.invalidation || "-",
            bestReason: top
                ? `Bias วันนี้ล็อกตามโครงสร้าง D1: ${top.factors.join(" • ")}`
                : "สัญญาณยังไม่ชัดเจน แนะนำรอเบรกกรอบ PDH/PDL",
            ranking
        },
        usdPressure: computeUsdPressureHTF(marketSnapshot),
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
            likelyScenario: "ไม่สามารถเรียกใช้ AI วิเคราะห์ข้อความข่าวได้ชั่วคราว แต่ Bias หลักยังคำนวณจากโครงสร้าง D1 จริงด้านบนครับ"
        }))
    };
}

async function callGeminiAnalysis(selectedDate, dayEvents, externalHeadlines = [], marketSnapshot = [], lockedRanking = [], usdPressure = null, feedPendingNextWeek = false) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        return { ok: false, reason: "ยังไม่ได้ตั้งค่า GEMINI_API_KEY ใน Vercel Environment Variables" };
    }

    const modelsToTry = [...new Set([
        process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
        "gemini-3.8-flash",
        "gemini-3.1-flash-lite"
    ].filter(Boolean))];

    const eventsCompact = dayEvents.length > 0
        ? dayEvents.map(e => `- ${e.timeTH} | ${e.title} | Act:${e.actual || "PENDING"} Fcst:${e.forecast || "N/A"} Prev:${e.previous || "N/A"}`).join("\n")
        : feedPendingNextWeek
            ? "Forex Factory ยังไม่อัปเดตตารางสัปดาห์หน้า"
            : "ไม่มีข่าวกล่องแดง USD วันนี้";

    const extPayload = externalHeadlines.slice(0, 8).map(h => `- ${h.title}${h.source ? ` (${h.source})` : ""}`).join("\n") || "ไม่มีข่าวนอกเพิ่มเติม";
    const htfLockedSummary = lockedRanking
        .map(r => `- ${r.symbol}: LOCKED_BIAS=${r.action} (Score ${r.score}) | Factors: ${r.factors.join(", ")} | WO=${r.weeklyOpen ?? "-"} PDH=${r.pdh ?? "-"} PDL=${r.pdl ?? "-"} | Invalidation: ${r.invalidation}`)
        .join("\n");

    const clusters = detectSimultaneousClusters(dayEvents);

    const prompt = `คุณคือนักวิเคราะห์มหภาค + ICT/SMC (XAUUSD, NQ1!, BTCUSD)
สำคัญมาก: "LOCKED_BIAS" ของแต่ละคู่ด้านล่างถูกคำนวณล็อกจากแท่งเทียน D1 ที่ปิดแล้ว, EMA20/50, Weekly Open และเทรนด์ 5 วันของ DXY/US10Y เพื่อใช้เป็น Bias คงที่ตลอดทั้งวัน
ห้ามเปลี่ยนทิศทาง BUY/SELL/WAIT ที่ล็อกไว้แล้ว ให้เขียนบทวิเคราะห์ แผน Killzone และจุด Invalidations เพื่อ "สนับสนุนและอธิบายหน้าเล่นของวัน" ให้คมชัดและตรงกับข้อมูลจริงเท่านั้น

วันที่: ${selectedDate} (เวลาไทย)
[Bias ที่ล็อกตลอดวันจากข้อมูล D1 จริง]
USD Pressure (5D): ${usdPressure?.label || "MIXED_USD"} (${usdPressure?.note || "-"})
${htfLockedSummary}

[ข่าวกล่องแดง USD]
${eventsCompact}
${clusters.length > 0 ? `ข่าวชนเวลา: ${clusters.join(", ")}` : ""}

[ข่าวนอกล่าสุด]
${extPayload}

กติกาพิเศษ:
- ห้ามเขียนคำว่า "LOCKED_BIAS" หรือ "LOCKED_BIAS=" ลงในข้อความภาษาไทย ให้เขียนเป็นภาษาเทรดเดอร์ธรรมชาติ เช่น "เน้นหน้า Sell" หรือ "รอเลือกทาง"
- ถ้าข่าวกล่องแดงไม่มีค่า Forecast/Previous (เช่น FOMC Meeting Minutes หรือสุนทรพจน์ Fed) ให้ **อ้างอิงแนวโน้มจากข่าวนอกด้านบนเป็นหลัก** เพื่อประเมินโอกาส Hawkish/Dovish, ทิศทางทอง/USD และน้ำหนักเปอร์เซ็นต์ bearish/bullish/choppy พร้อมระบุเหตุผลจากข่าวนอกใน probabilityReason และ likelyScenario
- ระบุช่วงเวลาผันผวน (cautionWindow) ให้ตรงกับเวลาข่าวจริงของวันด้วย (เช่น ถ้ามีข่าว 02:00 น. ต้องใส่ไว้ด้วย)

ตอบ JSON เท่านั้น ภาษาไทยกระชับ ห้ามแต่งตัวเลขเพิ่ม ห้ามรับประกันกำไร 100%:
{
  "overallSentiment": "BULLISH" | "BEARISH" | "VOLATILE" | "NEUTRAL",
  "dailyBias": "สรุป Bias หลักของวัน 1 บรรทัด (สอดคล้องกับ LOCKED_BIAS)",
  "summary": "สรุปภาพรวมมหภาค D1 + DXY/US10Y/VIX และแนวทางเล่นตาม Bias วันนี้ 2 ประโยค",
  "probabilities": { "bearish": 0, "bullish": 0, "choppy": 0 },
  "probabilityReason": "เหตุผลสั้นๆ 1 ประโยคที่สอดคล้องกับ Bias D1 และข่าว",
  "killzonePlan": "แนวทางรอเข้าตามหน้า LOCKED_BIAS ใน London/NY Killzone + จุดยกเลิกแผน (Invalidation) 1-2 ประโยค",
  "conflictWarning": "คำเตือนกรณีข่าวชนเวลา หรือข่าวขัดกับ D1 (ไม่มีใส่ \"\")",
  "dailyFocus": {
    "bestReason": "เหตุผล 1 ประโยคว่าทำไมวันนี้คู่และหน้าที่ล็อกไว้มีน้ำหนักดีที่สุด",
    "ranking": [
      { "symbol": "XAUUSD", "note": "แผนรอจังหวะตามหน้า LOCKED_BIAS สั้นๆ" },
      { "symbol": "NQ1!", "note": "แผนรอจังหวะตามหน้า LOCKED_BIAS สั้นๆ" },
      { "symbol": "BTCUSD", "note": "แผนรอจังหวะตามหน้า LOCKED_BIAS สั้นๆ" }
    ]
  },
  "goldBias": "สรุปแผน XAUUSD สั้นๆ ตาม LOCKED_BIAS",
  "nasdaqBias": "สรุปแผน NQ1! สั้นๆ ตาม LOCKED_BIAS",
  "btcBias": "สรุปแผน BTCUSD สั้นๆ ตาม LOCKED_BIAS",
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
                    temperature: 0.1,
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
                response = await fetchWithTimeout(
                    url,
                    {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            "x-goog-api-key": apiKey
                        },
                        body: JSON.stringify({
                            contents: bodyBase.contents,
                            generationConfig: {
                                temperature: 0.1,
                                maxOutputTokens: 2048,
                                responseMimeType: "application/json"
                            }
                        })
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

function mergeFreshActualsIntoEvents(lockedEvents = [], freshDayEvents = []) {
    const freshMap = new Map(freshDayEvents.map(e => [e.title.trim().toLowerCase(), e]));
    return lockedEvents.map(ev => {
        const fresh = freshMap.get(String(ev.title || "").trim().toLowerCase());
        if (!fresh) return ev;
        return {
            ...ev,
            actual: fresh.actual || ev.actual || "",
            forecast: fresh.forecast || ev.forecast,
            previous: fresh.previous || ev.previous,
            biasLabel: fresh.actual && !ev.actual ? "RELEASED" : ev.biasLabel
        };
    });
}

export default async function handler(req, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader(
        "Cache-Control",
        (req.query.refresh === "1" || req.query.relock === "1") ? "no-store" : "s-maxage=300, stale-while-revalidate=300"
    );

    if (req.method === "OPTIONS") return res.status(200).end();

    const reqStartMs = Date.now();
    try {
        // refresh=1 refreshes live prices + actual news numbers while keeping the Daily Bias LOCKED!
        // relock=1 explicitly re-evaluates & re-locks the Daily Bias from scratch.
        const forceRefresh = req.query.refresh === "1";
        const forceRelock = req.query.relock === "1";

        const activeTradingDay = getActiveTradingDateStr(new Date());
        const nyCloseTH = getNyCloseTimeTextTH(new Date());
        const requestedDay = typeof req.query.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.day)
            ? req.query.day
            : activeTradingDay;

        const isTodayTradingDay = requestedDay === activeTradingDay;

        // Non-active days: schedule only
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

        const lockKey = `daily_bias_locked_v3_${requestedDay}`;

        // 1. Check locked Daily Bias in RAM or Supabase (NEVER flips between 8:00 AM and 12:00 PM!)
        let lockedPayload = null;
        if (!forceRelock) {
            const memLocked = lockedBiasMemoryCache.get(lockKey);
            if (memLocked && (Date.now() - memLocked.ts) < BIAS_LOCK_TTL_MS) {
                lockedPayload = memLocked.payload;
            } else {
                const sbLocked = await readSupabaseCache(lockKey, BIAS_LOCK_TTL_MS);
                if (sbLocked?.payload && sbLocked.isFresh) {
                    lockedPayload = sbLocked.payload;
                    lockedBiasMemoryCache.set(lockKey, { ts: Date.now(), payload: lockedPayload });
                }
            }
        }

        // If we already have a locked Daily Bias for today, return it immediately!
        // On ?refresh=1, overlay fresh live prices + FF Actuals WITHOUT changing the Bias direction.
        if (lockedPayload) {
            if (!forceRefresh) {
                return res.status(200).json({
                    ...lockedPayload,
                    activeTradingDay,
                    nyCloseTH,
                    biasLocked: true,
                    cached: true,
                    cacheSource: "locked-bias",
                    latencyMs: Date.now() - reqStartMs
                });
            }

            const [ffData, marketSnapshot] = await Promise.all([
                getForexFactoryRedEvents(true),
                getLiveMarketSnapshot(true)
            ]);
            const dayEvents = ffData.events.filter(e => e.dateTH === requestedDay);
            const updatedEvents = mergeFreshActualsIntoEvents(lockedPayload.events || [], dayEvents);

            return res.status(200).json({
                ...lockedPayload,
                activeTradingDay,
                nyCloseTH,
                biasLocked: true,
                marketSnapshot: marketSnapshot.length ? marketSnapshot : lockedPayload.marketSnapshot,
                events: updatedEvents.length ? updatedEvents : lockedPayload.events,
                cached: true,
                cacheSource: "locked-bias+live-prices",
                latencyMs: Date.now() - reqStartMs
            });
        }

        // 2. First time generating today's Daily Bias (or explicit relock=1):
        // Fetch Forex Factory, dual RSS macro news, and 2-month D1 market history in parallel
        const [ffData, baseHeadlines, marketSnapshot] = await Promise.all([
            getForexFactoryRedEvents(forceRefresh || forceRelock),
            getExternalMacroHeadlines(forceRefresh || forceRelock),
            getLiveMarketSnapshot(forceRefresh || forceRelock)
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

        let externalHeadlines = baseHeadlines;
        if (dayEvents.length > 0) {
            const targeted = await getExternalMacroHeadlines(true, dayEvents.map(e => e.title));
            if (targeted.length > 0) externalHeadlines = targeted;
        }

        const usdPressure = computeUsdPressureHTF(marketSnapshot);
        const lockedRanking = buildDefaultPairRanking(marketSnapshot, dayEvents.length > 0);
        const topLocked = lockedRanking[0];
        const goldLocked = lockedRanking.find(r => r.symbol === "XAUUSD");

        const aiResult = await callGeminiAnalysis(
            requestedDay,
            dayEvents,
            externalHeadlines,
            marketSnapshot,
            lockedRanking,
            usdPressure,
            feedPendingNextWeek
        );

        let payload;
        const lockedAtTH = formatTimeTH(new Date());

        if (!aiResult.ok) {
            payload = buildFallbackResponse(
                requestedDay,
                allRedEvents,
                availableDays,
                aiResult.reason,
                externalHeadlines,
                marketSnapshot,
                feedPendingNextWeek
            );
            payload.lockedAtTH = lockedAtTH;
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

            // STRICTLY preserve the deterministic D1-locked action/score/factors/invalidation
            // so Gemini enriches the narrative WITHOUT flipping BUY <-> SELL!
            const aiRankNotes = Array.isArray(ai.dailyFocus?.ranking) ? ai.dailyFocus.ranking : [];
            const finalRanking = lockedRanking.map(item => {
                const aiMatch = aiRankNotes.find(r => String(r.symbol || "").toUpperCase().replace("GOLD", "XAUUSD") === item.symbol);
                return {
                    ...item,
                    note: aiMatch?.note || item.note
                };
            });

            const overallSent = goldLocked?.action === "BUY"
                ? "BULLISH"
                : goldLocked?.action === "SELL"
                    ? "BEARISH"
                    : (ai.overallSentiment || (dayEvents.length > 0 ? "VOLATILE" : "NEUTRAL"));

            payload = {
                date: requestedDay,
                timezone: TH_TIMEZONE,
                aiEnabled: true,
                biasLocked: true,
                lockedAtTH,
                feedPendingNextWeek,
                model: aiResult.model,
                availableDays,
                overallSentiment: overallSent,
                dailyBias: ai.dailyBias || `Bias วันนี้: ${topLocked?.symbol || "XAUUSD"} ${topLocked?.action || "WAIT"}`,
                summary: ai.summary || "",
                goldBias: ai.goldBias || goldLocked?.note || "-",
                nasdaqBias: ai.nasdaqBias || finalRanking.find(r => r.symbol === "NQ1!")?.note || "-",
                btcBias: ai.btcBias || finalRanking.find(r => r.symbol === "BTCUSD")?.note || "-",
                cautionWindow: ai.cautionWindow || "-",
                killzonePlan: ai.killzonePlan || "",
                conflictWarning: ai.conflictWarning || "",
                probabilities: normalizeProbabilities(ai.probabilities, goldLocked?.action, dayEvents.length > 0),
                probabilityReason: ai.probabilityReason || "ประเมินจากโครงสร้าง D1 (EMA20/50, Weekly Open, DXY/US10Y 5D) และข่าว",
                dailyFocus: {
                    bestPick: topLocked?.symbol || "WAIT",
                    bestAction: topLocked?.action || "WAIT",
                    bestConfidence: topLocked?.score || 50,
                    invalidation: topLocked?.invalidation || "-",
                    bestReason: ai.dailyFocus?.bestReason || `Bias วันนี้ล็อกตามโครงสร้าง D1: ${topLocked?.factors?.join(" • ") || "-"}`,
                    ranking: finalRanking
                },
                usdPressure,
                marketSnapshot,
                externalHeadlines,
                events: mergedEvents
            };
        }

        // Persist locked Daily Bias for the entire trading day (only when AI succeeded so temporary errors don't stick)
        if (payload.aiEnabled) {
            lockedBiasMemoryCache.set(lockKey, { ts: Date.now(), payload });
            await writeSupabaseCache(lockKey, payload);
        }

        return res.status(200).json({
            ...payload,
            activeTradingDay,
            nyCloseTH,
            cacheSource: forceRelock ? "relocked" : "live-locked",
            latencyMs: Date.now() - reqStartMs
        });
    } catch (err) {
        return res.status(500).json({ error: err?.message || "Internal server error" });
    }
}