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

function buildFallbackResponse(selectedDate, allRedEvents, availableDays, reason) {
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
        cautionWindow: dayEvents.length > 0 ? dayEvents.map(e => e.timeTH).slice(0, 3).join(", ") : "-",
        events: dayEvents.map(e => ({
            title: e.title,
            country: e.country,
            timeTH: e.timeTH,
            forecast: e.forecast || "-",
            previous: e.previous || "-",
            biasLabel: "HIGH IMPACT",
            volatilityLevel: "HIGH",
            affectedPairs: e.country === "USD" ? "XAUUSD, NQ1!, BTCUSD" : `${e.country} Pairs`,
            likelyScenario: "รอตั้งค่า GEMINI_API_KEY บน Vercel หรือกดรีเฟรชใหม่อีกครั้งเพื่อดูบทวิเคราะห์"
        }))
    };
}

async function callGeminiAnalysis(selectedDate, dayEvents) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        return { ok: false, reason: "ยังไม่ได้ตั้งค่า GEMINI_API_KEY ใน Vercel Environment Variables" };
    }

    const modelsToTry = [
        process.env.GEMINI_MODEL || "gemini-3.8-flash",
        "gemini-2.5-flash"
    ].filter((m, idx, arr) => m && arr.indexOf(m) === idx);

    const eventsPayload = dayEvents.map(e => ({
        title: e.title,
        country: e.country,
        timeTH: e.timeTH,
        forecast: e.forecast || "N/A",
        previous: e.previous || "N/A"
    }));

    const prompt = `คุณคือนักวิเคราะห์ข่าวเศรษฐกิจมหภาคสำหรับเทรดเดอร์ Forex / Gold (XAUUSD) / NASDAQ-100 (NQ1!) / BTCUSD
วิเคราะห์เฉพาะข่าวกล่องแดง (High Impact) ของ Forex Factory ประจำวันที่ ${selectedDate} (เวลาประเทศไทย UTC+7):
${JSON.stringify(eventsPayload, null, 2)}

ตอบเป็นภาษาไทย กระชับ ตรงประเด็น และส่งกลับเป็น JSON เท่านั้นตามโครงสร้างนี้:
{
  "overallSentiment": "BULLISH" | "BEARISH" | "VOLATILE" | "NEUTRAL",
  "dailyBias": "สรุปแนวโน้มหลักของวันสั้นๆ 1 บรรทัด",
  "summary": "สรุปภาพรวมความเสี่ยงและทิศทางตลาด 2-3 ประโยค",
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

    let lastError = "Gemini API error";

    for (const model of modelsToTry) {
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
                lastError = `Gemini ${model} HTTP ${response.status}`;
                continue;
            }

            const data = await response.json();
            const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
            const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
            const parsed = JSON.parse(cleaned);
            return { ok: true, model, data: parsed };
        } catch (err) {
            lastError = err?.message || lastError;
        }
    }

    return { ok: false, reason: lastError };
}

export default async function handler(req, res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Cache-Control", "s-maxage=600, stale-while-revalidate=300");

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

        // Fetch Forex Factory weekly JSON using shared 15-min cache to avoid HTTP 429
        const { events: allRedEvents } = await getForexFactoryRedEvents(false);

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

        if (dayEvents.length === 0) {
            const emptyPayload = buildFallbackResponse(requestedDay, allRedEvents, availableDays, null);
            emptyPayload.aiEnabled = true;
            emptyPayload.dailyBias = "ไม่มีข่าวกล่องแดง USD (High Impact) ในวันนี้";
            emptyPayload.summary = "ตาราง Forex Factory ไม่พบข่าวกล่องแดง USD ในวันที่เลือก แนวโน้มราคามักวิ่งตามโครงสร้างเทคนิคและสภาพคล่องของ Session ปกติ";
            memoryCache.set(cacheKey, { ts: Date.now(), payload: emptyPayload });
            return res.status(200).json(emptyPayload);
        }

        const aiResult = await callGeminiAnalysis(requestedDay, dayEvents);
        let payload;

        if (!aiResult.ok) {
            payload = buildFallbackResponse(requestedDay, allRedEvents, availableDays, aiResult.reason);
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
                events: mergedEvents
            };
        }

        memoryCache.set(cacheKey, { ts: Date.now(), payload });
        return res.status(200).json(payload);
    } catch (err) {
        return res.status(500).json({ error: err?.message || "Internal server error" });
    }
}
