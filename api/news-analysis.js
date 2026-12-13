// Vercel Serverless Function: place this file at `api/news-analysis.js`
// Required Env Var on Vercel: GEMINI_API_KEY
// Optional Env Var on Vercel: GEMINI_MODEL (default: gemini-2.5-flash / fallback: gemini-3.8-flash)

const FF_CALENDAR_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
const TH_TIMEZONE = "Asia/Bangkok";
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes for AI analysis per day
const FF_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes for Forex Factory raw feed (prevents HTTP 429)

const memoryCache = new Map();
let ffFeedCache = { ts: 0, events: null };

async function getForexFactoryRedEvents(forceRefresh = false) {
    const isFresh = ffFeedCache.events && (Date.now() - ffFeedCache.ts) < FF_CACHE_TTL_MS;
    if (!forceRefresh && isFresh) {
        return { events: ffFeedCache.events, fromCache: true };
    }

    const ffRes = await fetch(FF_CALENDAR_URL, {
        headers: {
            "User-Agent": "Mozilla/5.0 (compatible; TradingTerminal/2.0)",
            "Accept": "application/json"
        }
    });

    if (!ffRes.ok) {
        // If rate-limited (429) or temporarily unavailable, fall back to stale cache if we have one
        if (ffFeedCache.events) {
            return { events: ffFeedCache.events, fromCache: true, stale: true };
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
                forecast: e.forecast || "-",
                previous: e.previous || "-",
                rawDate: e.date,
                timestamp: isNaN(dt) ? 0 : dt.getTime(),
                dateTH: isNaN(dt) ? "" : formatDateKeyInTH(dt),
                timeTH: isNaN(dt) ? "-" : formatTimeTH(dt)
            };
        })
        .filter(e => e.dateTH)
        .sort((a, b) => a.timestamp - b.timestamp);

    ffFeedCache = { ts: Date.now(), events: allRedEvents };
    return { events: allRedEvents, fromCache: false };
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


const EXTERNAL_RSS_URLS = [
    "https://news.google.com/rss/search?q=(XAUUSD+OR+gold+price+OR+Federal+Reserve+OR+US+dollar+DXY)+when:2d&hl=en-US&gl=US&ceid=US:en"
];
let extNewsCache = { ts: 0, items: [] };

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
            const timer = setTimeout(() => controller.abort(), 3500);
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

function buildFallbackResponse(selectedDate, allRedEvents, availableDays, reason, externalHeadlines = []) {
    const dayEvents = allRedEvents.filter(e => e.dateTH === selectedDate);
    return {
        date: selectedDate,
        timezone: TH_TIMEZONE,
        aiEnabled: false,
        fallbackReason: reason,
        availableDays,
        dailyBias: dayEvents.length > 0
            ? `มีข่าวกล่องแดง ${dayEvents.length} รายการ (รอการวิเคราะห์จาก AI)`
            : "ไม่มีข่าวกล่องแดงในวันนี้ — เน้นเทคนิคเป็นหลัก",
        overallSentiment: dayEvents.length > 0 ? "VOLATILE" : "NEUTRAL",
        summary: dayEvents.length > 0
            ? "ดึงข้อมูลข่าว High Impact จาก Forex Factory สำเร็จ แต่ยังไม่สามารถเรียกใช้ AI วิเคราะห์ได้ในขณะนี้"
            : "ไม่พบข่าวกล่องแดง (High Impact) ในวันที่เลือก ตลาดมีแนวโน้มเคลื่อนไหวตามโครงสร้างเทคนิคและ Session ปกติ",
        goldBias: dayEvents.length > 0 ? "ระวังความผันผวนช่วงข่าวออก" : "ตามโครงสร้างเทคนิค",
        nasdaqBias: dayEvents.length > 0 ? "ระวังความผันผวนช่วง NY" : "ตามโครงสร้างเทคนิค",
        btcBias: dayEvents.length > 0 ? "เฝ้าระวัง USD/Yield" : "ตามโครงสร้างเทคนิค",
        cautionWindow: dayEvents.length > 0 ? [...new Set(dayEvents.map(e => e.timeTH))].slice(0, 3).join(", ") : "-",
        probabilities: normalizeProbabilities(null, dayEvents.length > 0),
        probabilityReason: dayEvents.length > 0
            ? "ค่าประมาณเบื้องต้นระหว่างรอผลวิเคราะห์จาก AI"
            : "ไม่มีข่าวกล่องแดง USD — ประเมินโอกาสตลาดแกว่งตัวในกรอบ (Choppy) สูงกว่า",
        externalHeadlines,
        events: dayEvents.map(e => ({
            title: e.title,
            country: e.country,
            timeTH: e.timeTH,
            forecast: e.forecast || "-",
            previous: e.previous || "-",
            biasLabel: "HIGH IMPACT",
            volatilityLevel: "HIGH",
            affectedPairs: e.country === "USD" ? "XAUUSD, NQ1!, BTCUSD" : `${e.country} Pairs`,
            likelyScenario: "ไม่สามารถเรียกใช้ AI วิเคราะห์ได้ชั่วคราว (เซิร์ฟเวอร์อาจหนาแน่น) กด Refresh ใหม่อีกครั้งได้เลยครับ"
        }))
    };
}

async function callGeminiAnalysis(selectedDate, dayEvents, externalHeadlines = []) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        return { ok: false, reason: "ยังไม่ได้ตั้งค่า GEMINI_API_KEY ใน Vercel Environment Variables" };
    }

    const modelsToTry = [
        process.env.GEMINI_MODEL || "gemini-3.8-flash",
        "gemini-3.8-flash",
        "gemini-3.6-flash"
    ].filter(Boolean);

    const eventsPayload = dayEvents.map(e => ({
        title: e.title,
        country: e.country,
        timeTH: e.timeTH,
        forecast: e.forecast || "N/A",
        previous: e.previous || "N/A"
    }));

    const extPayload = externalHeadlines.map(h => `- ${h.title}${h.source ? ` (${h.source})` : ""}`).join("\n") || "(ไม่มีพาดหัวข่าวภายนอกเพิ่มเติม)";

    const prompt = `คุณคือนักวิเคราะห์ข่าวเศรษฐกิจมหภาคสำหรับเทรดเดอร์ Gold (XAUUSD) / USD / NASDAQ-100 (NQ1!) / BTCUSD
ให้น้ำหนักกับ "ข่าว" เป็นหลัก โดยรวมทั้ง:
1) ข่าวใน (ตารางข่าวกล่องแดง USD High Impact จาก Forex Factory ประจำวันที่ ${selectedDate} เวลาไทย UTC+7):
${eventsPayload.length > 0 ? JSON.stringify(eventsPayload, null, 2) : "[] (ไม่มีข่าวกล่องแดง USD ในวันนี้)"}

2) ข่าวนอก (พาดหัวข่าวล่าสุดที่เกี่ยวกับ XAUUSD, Gold, Federal Reserve, DXY):
${extPayload}

จงประเมินความน่าจะเป็นของทิศทางราคา XAUUSD / ตลาดอิงตามน้ำหนักข่าวทั้งหมด (รวมกันต้องเท่ากับ 100 พอดี) โดยคำนึงถึง:
- เปรียบเทียบ Forecast vs Previous ของข่าวกล่องแดง USD (ถ้ามี)
- โทนข่าวภายนอก (Fed hawkish/dovish, geopolitics, safe-haven, DXY, yields)
- หากไม่มีข่าวกล่องแดงและข่าวนอกเงียบ ให้เพิ่มเปอร์เซ็นต์ choppy ให้เหมาะสม

ตอบเป็นภาษาไทย กระชับ ตรงประเด็น และส่งกลับเป็น JSON เท่านั้นตามโครงสร้างนี้:
{
  "overallSentiment": "BULLISH" | "BEARISH" | "VOLATILE" | "NEUTRAL",
  "dailyBias": "สรุปแนวโน้มหลักของวันสั้นๆ 1 บรรทัด",
  "summary": "สรุปภาพรวมความเสี่ยงและทิศทางตลาด 2-3 ประโยค",
  "probabilities": {
    "bearish": 0,
    "bullish": 0,
    "choppy": 0
  },
  "probabilityReason": "เหตุผลสั้นๆ 1 ประโยคว่าทำไมให้เปอร์เซ็นต์แบบนี้ โดยอิงทั้งข่าวในและข่าวนอก",
  "goldBias": "แนวโน้ม XAUUSD แบบสั้น เช่น ย่อซื้อ / ระวังแรงเทขาย / สวิงสองทาง",
  "nasdaqBias": "แนวโน้ม NQ1! แบบสั้น",
  "btcBias": "แนวโน้ม BTCUSD แบบสั้น",
  "cautionWindow": "ช่วงเวลาที่ควรระวังความผันผวนเป็นพิเศษ (เวลาไทย)",
  "events": [
    {
      "title": "ชื่อข่าวตรงตามต้นฉบับ",
      "biasLabel": "เช่น หนุน USD / กดดันทอง / ผันผวนสูง",
      "volatilityLevel": "EXTREME" | "HIGH" | "MEDIUM",
      "affectedPairs": "คู่หลักที่กระทบ",
      "likelyScenario": "เทียบ Forecast กับ Previous และอธิบายสั้นๆ ว่าถ้าออกสูงกว่า/ต่ำกว่าคาดจะกดดันหรือหนุน XAUUSD และ USD อย่างไร"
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
                        temperature: 0.35,
                        responseMimeType: "application/json"
                    }
                })
            });

            if (!response.ok) {
                errors.push(`${model}: HTTP ${response.status}`);
                if (response.status === 503 && i < modelsToTry.length - 1) {
                    await new Promise(r => setTimeout(r, 800));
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

    return { ok: false, reason: errors.join(" | ") || "Gemini API error" };
}

export default async function handler(req, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Cache-Control", req.query.refresh === "1" ? "no-store" : "s-maxage=600, stale-while-revalidate=300");

    if (req.method === "OPTIONS") return res.status(200).end();

    try {
        const forceRefresh = req.query.refresh === "1";
        const requestedDay = typeof req.query.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.day)
            ? req.query.day
            : formatDateKeyInTH(new Date());

        const cacheKey = requestedDay;
        const cached = memoryCache.get(cacheKey);
        if (!forceRefresh && cached && (Date.now() - cached.ts) < CACHE_TTL_MS) {
            return res.status(200).json({ ...cached.payload, cached: true });
        }

        // Fetch Forex Factory weekly JSON & external macro headlines in parallel (both cached 15 min)
        const [{ events: allRedEvents }, externalHeadlines] = await Promise.all([
            getForexFactoryRedEvents(false),
            getExternalMacroHeadlines(forceRefresh)
        ]);

        // Count red-folder events per day for dot indicators in UI
        const dayCounts = {};
        allRedEvents.forEach(e => {
            dayCounts[e.dateTH] = (dayCounts[e.dateTH] || 0) + 1;
        });

        const availableDays = Object.keys(dayCounts).sort().map(d => ({
            date: d,
            count: dayCounts[d]
        }));

        const dayEvents = allRedEvents.filter(e => e.dateTH === requestedDay);
        // Sort USD events to the top within the same time window feel
        dayEvents.sort((a, b) => {
            if (a.country === "USD" && b.country !== "USD") return -1;
            if (a.country !== "USD" && b.country === "USD") return 1;
            return a.timestamp - b.timestamp;
        });

        // Call Gemini even if there are no USD red-folder events, so external macro headlines still drive probabilities
        const aiResult = await callGeminiAnalysis(requestedDay, dayEvents, externalHeadlines);
        let payload;

        if (!aiResult.ok) {
            payload = buildFallbackResponse(requestedDay, allRedEvents, availableDays, aiResult.reason, externalHeadlines);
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
                    forecast: ev.forecast,
                    previous: ev.previous,
                    biasLabel: match.biasLabel || "HIGH IMPACT",
                    volatilityLevel: match.volatilityLevel || "HIGH",
                    affectedPairs: match.affectedPairs || (ev.country === "USD" ? "XAUUSD, NQ1!, BTCUSD" : `${ev.country} Pairs`),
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
                probabilities: normalizeProbabilities(ai.probabilities, dayEvents.length > 0),
                probabilityReason: ai.probabilityReason || "ประเมินจากข่าวกล่องแดง USD และกระแสข่าวเศรษฐกิจภายนอก",
                externalHeadlines,
                events: mergedEvents
            };
        }

        memoryCache.set(cacheKey, { ts: Date.now(), payload });
        return res.status(200).json(payload);
    } catch (err) {
        return res.status(500).json({ error: err?.message || "Internal server error" });
    }
}
