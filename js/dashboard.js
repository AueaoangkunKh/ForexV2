const user = JSON.parse(localStorage.getItem("user"));
if (!user) window.location = "login.html";

let equityChart = null;
let winChart = null;
let pnlChart = null;
let shareMiniChart = null;

let currentDate = new Date();
let selectedDate = null;
let currentTradesData = [];
let currentTransactionsData = [];
let currentEquityFilter = "all";
let currentGlobalScope = "all"; // 'all' | 'month'
let currentDistMode = "daily";  // 'daily' | 'weekday' | 'monthly'
let currentShareScope = "all";  // 'all' | 'month'
let currentPnLType = "win";
let currentTransType = "deposit";
let pendingDeleteTransId = null;

document.addEventListener("DOMContentLoaded", async () => {
    const welcomeEl = document.getElementById("welcomeUser");
    if (welcomeEl && user?.username) {
        welcomeEl.innerText = `OPERATOR: ${user.username.toUpperCase()}`;
    }

    await refreshDashboard();
    setTimeout(() => preloadTodayNewsInBackground(), 500);

    document.getElementById("saveTrade").onclick = saveTrade;
    document.getElementById("deleteTrade").onclick = () => document.getElementById("confirmModal").style.display = "flex";
    document.getElementById("confirmDeleteBtn").onclick = deleteTrade;
    document.getElementById("cancelDeleteBtn").onclick = () => document.getElementById("confirmModal").style.display = "none";
    document.getElementById("confirmTransDeleteBtn").onclick = executeDeleteTransaction;
    document.getElementById("confirmResetBtn").onclick = confirmReset;
    document.getElementById("cancelResetBtn").onclick = () => document.getElementById("resetModal").style.display = "none";
});

function logout() {
    localStorage.removeItem("user");
    window.location = "login.html";
}

function parseLocalDate(dateStr) {
    const [y, m, d] = dateStr.split("-").map(Number);
    return new Date(y, m - 1, d);
}

function getLocalDateStr(dateObj = new Date()) {
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, "0");
    const d = String(dateObj.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
}

function getTransactionDateKey(tr) {
    if (tr.date) return String(tr.date).slice(0, 10);
    if (tr.created_at) {
        const d = new Date(tr.created_at);
        if (!isNaN(d)) return getLocalDateStr(d);
    }
    return null;
}

function getScopeLabel(scope) {
    if (scope === "month") {
        return currentDate.toLocaleString("default", { month: "short" }).toUpperCase() + " " + currentDate.getFullYear();
    }
    return "ALL";
}

function getTradesForScope(scope, trades = currentTradesData) {
    if (scope === "month") {
        return trades.filter(t => {
            const d = parseLocalDate(t.date);
            return d.getMonth() === currentDate.getMonth() && d.getFullYear() === currentDate.getFullYear();
        });
    }
    return [...trades];
}

function computeStats(tradesList) {
    if (!tradesList || tradesList.length === 0) {
        return {
            labels: [],
            pnlList: [],
            totalPnL: 0,
            totalTradesCount: 0,
            wins: 0,
            losses: 0,
            winrate: 0,
            profitFactor: 0,
            avgWin: 0,
            avgLoss: 0,
            riskReward: 0,
            expectancy: 0,
            maxDD: 0,
            strategyScore: 0
        };
    }

    const sorted = [...tradesList].sort((a, b) => parseLocalDate(a.date) - parseLocalDate(b.date));
    const labels = [];
    const pnlList = [];
    let totalPnL = 0;
    let totalTradesCount = 0;
    let wins = 0;
    let losses = 0;
    let grossProfit = 0;
    let grossLoss = 0;
    let peak = 0;
    let maxDD = 0;

    sorted.forEach(t => {
        const pnl = Number(t.pnl);
        const count = Number(t.trades_count || 1);

        pnlList.push(pnl);
        totalPnL += pnl;
        totalTradesCount += count;
        labels.push(t.date);

        if (pnl > 0) {
            wins++;
            grossProfit += pnl;
        } else if (pnl < 0) {
            losses++;
            grossLoss += Math.abs(pnl);
        }

        if (totalPnL > peak) peak = totalPnL;
        const dd = peak - totalPnL;
        if (dd > maxDD) maxDD = dd;
    });

    const winrate = (wins / sorted.length) * 100;
    const profitFactor = grossLoss > 0 ? (grossProfit / grossLoss) : grossProfit;
    const avgWin = wins > 0 ? (grossProfit / wins) : 0;
    const avgLoss = losses > 0 ? (grossLoss / losses) : 0;
    const riskReward = avgLoss > 0 ? (avgWin / avgLoss) : avgWin;
    const expectancy = ((wins / sorted.length) * avgWin) - ((losses / sorted.length) * avgLoss);

    const pfScore = Math.min(profitFactor / 2, 1) * 40;
    const wrScore = (winrate / 100) * 40;
    const ddPenalty = peak > 0 ? Math.min(maxDD / peak, 1) * 20 : 0;
    const strategyScore = Math.max(0, pfScore + wrScore + (20 - ddPenalty));

    return {
        labels,
        pnlList,
        totalPnL,
        totalTradesCount,
        wins,
        losses,
        winrate,
        profitFactor,
        avgWin,
        avgLoss,
        riskReward,
        expectancy,
        maxDD,
        strategyScore
    };
}

/* ======================
   ANIMATED NUMBER COUNTER
====================== */
function animateValue(elementId, endValue, prefix = "", suffix = "", decimals = 2) {
    const el = document.getElementById(elementId);
    if (!el) return;

    const duration = 600;
    const startTime = performance.now();
    const startValue = 0;

    function update(currentTime) {
        const elapsed = currentTime - startTime;
        const progress = Math.min(elapsed / duration, 1);
        const easeOut = 1 - Math.pow(1 - progress, 3);
        const current = startValue + (endValue - startValue) * easeOut;

        const sign = current < 0 ? "-" : "";
        el.innerText = `${sign}${prefix}${Math.abs(current).toFixed(decimals)}${suffix}`;

        if (progress < 1) {
            requestAnimationFrame(update);
        } else {
            const finalSign = endValue < 0 ? "-" : "";
            el.innerText = `${finalSign}${prefix}${Math.abs(endValue).toFixed(decimals)}${suffix}`;
        }
    }
    requestAnimationFrame(update);
}

/* ======================
   VIEW, SCOPE & FILTER SWITCHERS
====================== */
function setGlobalScope(scope) {
    currentGlobalScope = scope;
    document.getElementById("scopeBtnAll")?.classList.toggle("active", scope === "all");
    document.getElementById("scopeBtnMonth")?.classList.toggle("active", scope === "month");

    // ซิงค์กราฟ Equity และ List View ให้เข้าใจง่าย
    updateKPIsAndCharts();
    if (document.getElementById("listContainer").style.display !== "none") {
        renderListView();
    }
}

function switchView(viewType) {
    const calendarCont = document.getElementById("calendarContainer");
    const listCont = document.getElementById("listContainer");
    const btnCal = document.getElementById("btnCalendarView");
    const btnList = document.getElementById("btnListView");

    if (viewType === "calendar") {
        calendarCont.style.display = "block";
        listCont.style.display = "none";
        btnCal.classList.add("active");
        btnList.classList.remove("active");
    } else {
        calendarCont.style.display = "none";
        listCont.style.display = "block";
        btnList.classList.add("active");
        btnCal.classList.remove("active");
        renderListView();
    }
}

function setEquityFilter(filter, btnEl) {
    currentEquityFilter = filter;
    document.querySelectorAll(".tf-btn").forEach(b => b.classList.remove("active"));
    if (btnEl) btnEl.classList.add("active");
    applyEquityFilterAndDraw();
}

function setDistChartMode(mode, btnEl) {
    currentDistMode = mode;
    document.querySelectorAll(".chart-mode-btn").forEach(b => b.classList.remove("active"));
    if (btnEl) btnEl.classList.add("active");

    const titleEl = document.getElementById("distChartTitle");
    const descEl = document.getElementById("distChartDesc");
    if (mode === "daily") {
        titleEl.innerText = "📊 Daily PnL Distribution";
        descEl.innerText = "Net daily profit & loss breakdown";
    } else if (mode === "weekday") {
        titleEl.innerText = "📊 Weekday PnL (จ.–ศ.)";
        descEl.innerText = "Cumulative profit & loss by day of week";
    } else {
        titleEl.innerText = "📊 Monthly PnL Breakdown";
        descEl.innerText = "Net profit & loss by calendar month";
    }

    drawPnLDistribution();
}

function applyEquityFilterAndDraw() {
    if (!currentTradesData || currentTradesData.length === 0) {
        drawEquity([], []);
        return;
    }

    const latestTradeDate = parseLocalDate(currentTradesData[currentTradesData.length - 1].date);
    let filtered = [...currentTradesData];

    if (currentEquityFilter === "7d") {
        const cutoff = new Date(latestTradeDate);
        cutoff.setDate(latestTradeDate.getDate() - 6);
        filtered = filtered.filter(t => parseLocalDate(t.date) >= cutoff);
    } else if (currentEquityFilter === "30d") {
        const cutoff = new Date(latestTradeDate);
        cutoff.setDate(latestTradeDate.getDate() - 29);
        filtered = filtered.filter(t => parseLocalDate(t.date) >= cutoff);
    } else if (currentEquityFilter === "month") {
        filtered = getTradesForScope("month");
    }

    let running = 0;
    const labels = [];
    const equity = [];

    filtered.forEach(t => {
        running += Number(t.pnl);
        labels.push(t.date);
        equity.push(running);
    });

    drawEquity(labels, equity);
}

/* ======================
   LIST & CALENDAR RENDER
====================== */
function renderListView() {
    const tradeList = document.getElementById("tradeList");
    const scopeNote = document.getElementById("listScopeNote");
    if (!tradeList) return;
    tradeList.innerHTML = "";

    const scoped = getTradesForScope(currentGlobalScope);
    if (scopeNote) {
        scopeNote.innerText = currentGlobalScope === "month"
            ? `Showing: ${getScopeLabel("month")}`
            : "Showing: ALL TIME";
    }

    if (!scoped || scoped.length === 0) {
        tradeList.innerHTML = `<div style="text-align:center; padding: 24px; opacity:0.5; font-size:12px;">No trade records found</div>`;
        return;
    }

    const sorted = [...scoped].sort((a, b) => new Date(b.date) - new Date(a.date));
    sorted.forEach(trade => {
        const pnl = Number(trade.pnl);
        const isWin = pnl >= 0;
        const item = document.createElement("div");
        item.className = `trade-item ${isWin ? "win-item" : "loss-item"}`;
        item.style.cursor = "pointer";
        item.onclick = () => openModal(trade.date);

        item.innerHTML = `
            <span>${trade.date}</span>
            <span style="font-weight:700; color: ${isWin ? '#4ade80' : '#f87171'}">
                ${isWin ? '+' : '-'}$${Math.abs(pnl).toFixed(2)}
            </span>
            <span style="font-size:11px; color:#94a3b8;">
                ${trade.trades_count || 1} ${trade.trades_count > 1 ? 'trades' : 'trade'}
            </span>
        `;
        tradeList.appendChild(item);
    });
}

async function renderCalendar() {
    const calendar = document.getElementById("calendar");
    if (!calendar) return;
    calendar.innerHTML = "";

    const year = currentDate.getFullYear();
    const month = currentDate.getMonth();

    const today = new Date();
    const todayYear = today.getFullYear();
    const todayMonth = today.getMonth();
    const todayDay = today.getDate();

    document.getElementById("monthYear").innerText =
        currentDate.toLocaleString("default", { month: "long" }) + " " + year;

    const firstDay = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();

    const [{ data }, { data: transData }] = await Promise.all([
        client.from("trades").select("*").eq("user_id", user.id),
        client.from("transactions").select("*").eq("user_id", String(user.id))
    ]);

    currentTransactionsData = transData || [];

    const tradeMap = {};
    if (data) {
        data.forEach(t => {
            if (!tradeMap[t.date]) tradeMap[t.date] = { pnl: 0, count: 0 };
            tradeMap[t.date].pnl += Number(t.pnl);
            tradeMap[t.date].count += Number(t.trades_count || 1);
        });
    }

    const transMap = {};
    if (transData) {
        transData.forEach(tr => {
            const dateKey = getTransactionDateKey(tr);
            if (!dateKey) return;
            if (!transMap[dateKey]) transMap[dateKey] = { deposit: 0, withdraw: 0 };
            if (tr.type === "deposit") transMap[dateKey].deposit += Number(tr.amount);
            else if (tr.type === "withdraw") transMap[dateKey].withdraw += Number(tr.amount);
        });
    }

    const formatCompact = (val) => {
        const n = Number(val);
        return Number.isInteger(n) ? n.toString() : n.toFixed(2);
    };

    for (let i = 0; i < firstDay; i++) {
        calendar.appendChild(document.createElement("div"));
    }

    const weeklyTotals = [];
    let monthTotalPnL = 0;
    let monthWins = 0;
    let monthLosses = 0;
    let monthTrades = 0;

    for (let day = 1; day <= daysInMonth; day++) {
        const dateObj = new Date(year, month, day);
        const isWeekend = dateObj.getDay() === 0 || dateObj.getDay() === 6;
        const isToday = year === todayYear && month === todayMonth && day === todayDay;
        const dateStr = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

        const weekIndex = Math.floor((firstDay + day - 1) / 7);
        if (weeklyTotals[weekIndex] === undefined) weeklyTotals[weekIndex] = { pnl: 0, hasTrade: false };

        const tradeInfo = tradeMap[dateStr];
        const transInfo = transMap[dateStr];
        const box = document.createElement("div");
        box.className = "day";

        if (isToday) {
            box.classList.add("today");
        }

        let transHtml = "";
        const tooltipParts = [];
        if (isToday) tooltipParts.push("Today");

        if (transInfo) {
            box.classList.add("has-trans");
            const badges = [];
            if (transInfo.deposit > 0) {
                badges.push(`<span class="trans-badge dep">ฝาก +$${formatCompact(transInfo.deposit)}</span>`);
                tooltipParts.push(`ฝาก +$${transInfo.deposit.toFixed(2)}`);
            }
            if (transInfo.withdraw > 0) {
                badges.push(`<span class="trans-badge wth">ถอน -$${formatCompact(transInfo.withdraw)}</span>`);
                tooltipParts.push(`ถอน -$${transInfo.withdraw.toFixed(2)}`);
            }
            if (badges.length > 0) {
                transHtml = `<div class="day-trans">${badges.join("")}</div>`;
            }
        }

        if (tradeInfo) {
            const pnl = tradeInfo.pnl;
            const count = Math.abs(tradeInfo.count);

            weeklyTotals[weekIndex].pnl += pnl;
            weeklyTotals[weekIndex].hasTrade = true;
            monthTotalPnL += pnl;
            monthTrades += count;
            if (pnl > 0) monthWins++;
            else if (pnl < 0) monthLosses++;

            box.innerHTML = `
                <div class="day-top-row">
                    <div class="day-number">${day}</div>
                    ${transHtml}
                </div>
                <div>
                    <div class="day-pnl">${pnl >= 0 ? "+" : "-"}$${Math.abs(pnl).toFixed(2)}</div>
                    <div class="day-count">${count} ${count > 1 ? 'trades' : 'trade'}</div>
                </div>
            `;
            if (pnl > 0) box.classList.add("win");
            if (pnl < 0) box.classList.add("loss");
        } else {
            box.innerHTML = `
                <div class="day-top-row">
                    <div class="day-number">${day}</div>
                    ${transHtml}
                </div>
            `;
        }

        if (isWeekend) {
            box.classList.add("disabled-day");
            tooltipParts.push("Market Closed");
        } else {
            box.onclick = () => openModal(dateStr);
        }

        if (tooltipParts.length > 0) {
            box.title = tooltipParts.join(" • ");
        }

        calendar.appendChild(box);
    }

    // Weekly summary pills
    const weeklyRow = document.getElementById("weeklySummaryRow");
    if (weeklyRow) {
        weeklyRow.innerHTML = weeklyTotals.map((w, idx) => {
            if (!w) return "";
            const cls = !w.hasTrade ? "" : w.pnl > 0 ? "week-win" : w.pnl < 0 ? "week-loss" : "";
            const valText = !w.hasTrade ? "-" : `${w.pnl >= 0 ? "+" : "-"}$${Math.abs(w.pnl).toFixed(0)}`;
            return `<div class="week-pill ${cls}"><span>W${idx + 1}</span><strong>${valText}</strong></div>`;
        }).join("");
    }

    // Monthly net summary bar
    const monthLabelEl = document.getElementById("monthSummaryLabel");
    const monthPnLEl = document.getElementById("monthSummaryPnL");
    const monthMetaEl = document.getElementById("monthSummaryMeta");
    if (monthLabelEl && monthPnLEl && monthMetaEl) {
        monthLabelEl.innerText = `สรุป ${currentDate.toLocaleString("default", { month: "short" })} ${year}`;
        monthPnLEl.innerText = `${monthTotalPnL >= 0 ? "+" : "-"}$${Math.abs(monthTotalPnL).toFixed(2)}`;
        monthPnLEl.style.color = monthTotalPnL > 0 ? "#4ade80" : monthTotalPnL < 0 ? "#f87171" : "#94a3b8";
        monthMetaEl.innerText = `${monthWins}W / ${monthLosses}L • ${monthTrades} trades`;
    }
}

/* ======================
   MODALS & CRUD
====================== */
function openModal(date) {
    selectedDate = date;
    document.getElementById("modalDate").innerText = date;
    document.getElementById("tradeModal").style.display = "flex";
    loadTrade(date);
}

function closeModal() {
    document.getElementById("tradeModal").style.display = "none";
}

function closeSummaryModal() {
    document.getElementById("summaryModal").style.display = "none";
}

function openTransactionModal(type) {
    currentTransType = type;
    document.getElementById("transModalTitle").innerText =
        type === "deposit" ? "💵 ฝากเงิน (Deposit)" : "💸 ถอนเงิน (Withdraw)";
    document.getElementById("transAmountInput").value = "";
    document.getElementById("transDateInput").value = getLocalDateStr();
    document.getElementById("transactionModal").style.display = "flex";
}

function closeTransactionModal() {
    document.getElementById("transactionModal").style.display = "none";
}

async function saveTransaction() {
    const amountVal = parseFloat(document.getElementById("transAmountInput").value);
    const dateVal = document.getElementById("transDateInput").value || getLocalDateStr();

    if (isNaN(amountVal) || amountVal <= 0) {
        showToast("กรุณากรอกจำนวนเงินให้ถูกต้อง", "error");
        return;
    }

    const basePayload = {
        user_id: String(user.id),
        type: currentTransType,
        amount: amountVal
    };

    // ลองบันทึกพร้อมคอลัมน์ date ก่อน หากตารางยังไม่มีคอลัมน์ date จะ fallback ไปตั้ง created_at แทน
    let { error } = await client.from("transactions").insert([{
        ...basePayload,
        date: dateVal
    }]);

    if (error && String(error.message || "").toLowerCase().includes("date")) {
        const localNoon = new Date(`${dateVal}T12:00:00`);
        const isoDate = !isNaN(localNoon) ? localNoon.toISOString() : new Date().toISOString();
        const fallbackRes = await client.from("transactions").insert([{
            ...basePayload,
            created_at: isoDate
        }]);
        error = fallbackRes.error;
    }

    if (error) {
        showToast("เกิดข้อผิดพลาดในการบันทึก", "error");
    } else {
        showToast(currentTransType === "deposit" ? "ฝากเงินสำเร็จ 🟢" : "ถอนเงินสำเร็จ 🔴", "success");
        closeTransactionModal();
        await refreshDashboard();
    }
}

async function openTransactionHistoryModal() {
    const { data } = await client
        .from("transactions")
        .select("*")
        .eq("user_id", String(user.id));

    currentTransactionsData = data || [];
    renderTransactionHistory();
    document.getElementById("transHistoryModal").style.display = "flex";
}

function closeTransactionHistoryModal() {
    document.getElementById("transHistoryModal").style.display = "none";
}

function renderTransactionHistory() {
    const listEl = document.getElementById("transHistoryList");
    const summaryEl = document.getElementById("transHistorySummary");
    if (!listEl || !summaryEl) return;

    let totalDep = 0;
    let totalWth = 0;
    currentTransactionsData.forEach(tr => {
        if (tr.type === "deposit") totalDep += Number(tr.amount);
        else if (tr.type === "withdraw") totalWth += Number(tr.amount);
    });

    summaryEl.innerText = `รวมฝาก +$${totalDep.toFixed(2)} • รวมถอน -$${totalWth.toFixed(2)}`;

    if (!currentTransactionsData.length) {
        listEl.innerHTML = `<div style="text-align:center; padding: 24px; opacity:0.5; font-size:12px;">ยังไม่มีประวัติฝาก-ถอน</div>`;
        return;
    }

    const sorted = [...currentTransactionsData].sort((a, b) => {
        const da = getTransactionDateKey(a) || "";
        const db = getTransactionDateKey(b) || "";
        if (da !== db) return db.localeCompare(da);
        return (Number(b.id) || 0) - (Number(a.id) || 0);
    });

    listEl.innerHTML = "";
    sorted.forEach(tr => {
        const isDep = tr.type === "deposit";
        const dateKey = getTransactionDateKey(tr) || "-";
        const amount = Number(tr.amount);

        const row = document.createElement("div");
        row.className = `trans-history-item ${isDep ? "dep" : "wth"}`;

        const left = document.createElement("div");
        left.className = "trans-hist-left";
        left.innerHTML = `
            <span class="trans-hist-type ${isDep ? "dep" : "wth"}">${isDep ? "ฝากเงิน (Deposit)" : "ถอนเงิน (Withdraw)"}</span>
            <span class="trans-hist-date">${dateKey}</span>
        `;

        const right = document.createElement("div");
        right.className = "trans-hist-right";

        const amountSpan = document.createElement("span");
        amountSpan.style.fontWeight = "700";
        amountSpan.style.color = isDep ? "#4ade80" : "#fb923c";
        amountSpan.innerText = `${isDep ? "+" : "-"}$${amount.toFixed(2)}`;

        const delBtn = document.createElement("button");
        delBtn.className = "trans-del-btn";
        delBtn.innerText = "ลบ";
        delBtn.onclick = () => promptDeleteTransaction(tr);

        right.appendChild(amountSpan);
        right.appendChild(delBtn);

        row.appendChild(left);
        row.appendChild(right);
        listEl.appendChild(row);
    });
}

function promptDeleteTransaction(tr) {
    pendingDeleteTransId = tr.id;
    const isDep = tr.type === "deposit";
    const dateKey = getTransactionDateKey(tr) || "-";
    document.getElementById("confirmTransDeleteText").innerText =
        `ยืนยันลบรายการ ${isDep ? "ฝาก" : "ถอน"} $${Number(tr.amount).toFixed(2)} (${dateKey})?`;
    document.getElementById("confirmTransDeleteModal").style.display = "flex";
}

function closeConfirmTransDeleteModal() {
    pendingDeleteTransId = null;
    document.getElementById("confirmTransDeleteModal").style.display = "none";
}

async function executeDeleteTransaction() {
    if (pendingDeleteTransId === null || pendingDeleteTransId === undefined) return;

    const { error } = await client
        .from("transactions")
        .delete()
        .eq("id", pendingDeleteTransId)
        .eq("user_id", String(user.id));

    closeConfirmTransDeleteModal();

    if (error) {
        showToast("ลบรายการไม่สำเร็จ", "error");
        return;
    }

    showToast("ลบรายการฝาก-ถอนแล้ว", "error");
    await refreshDashboard();
    if (document.getElementById("transHistoryModal").style.display === "flex") {
        renderTransactionHistory();
    }
}

async function getTotalCapital() {
    const { data, error } = await client.from("transactions").select("*").eq("user_id", String(user.id));
    if (error || !data) return 0;
    currentTransactionsData = data;
    return data.reduce((acc, curr) => curr.type === "deposit" ? acc + Number(curr.amount) : acc - Number(curr.amount), 0);
}

function setPnLType(type) {
    currentPnLType = type;
    const btnWin = document.getElementById("btnWin");
    const btnLoss = document.getElementById("btnLoss");
    const pnlInput = document.getElementById("pnlInput");

    if (type === "win") {
        btnWin.classList.add("active");
        btnLoss.classList.remove("active");
        if (pnlInput.value) pnlInput.value = Math.abs(parseFloat(pnlInput.value) || 0);
    } else {
        btnLoss.classList.add("active");
        btnWin.classList.remove("active");
        if (pnlInput.value) {
            const absVal = Math.abs(parseFloat(pnlInput.value) || 0);
            pnlInput.value = absVal > 0 ? -absVal : "";
        }
    }
}

function updatePnLSign() {
    const pnlInput = document.getElementById("pnlInput");
    if (!pnlInput.value) return;
    const val = parseFloat(pnlInput.value);
    if (isNaN(val)) return;
    if (currentPnLType === "loss" && val > 0) pnlInput.value = -val;
    if (currentPnLType === "win" && val < 0) pnlInput.value = Math.abs(val);
}

async function loadTrade(date) {
    const { data } = await client.from("trades").select("*").eq("user_id", user.id).eq("date", date);
    if (data && data.length > 0) {
        const pnl = Number(data[0].pnl);
        document.getElementById("pnlInput").value = pnl;
        document.getElementById("tradesCountInput").value = data[0].trades_count || 1;
        setPnLType(pnl < 0 ? "loss" : "win");
    } else {
        document.getElementById("pnlInput").value = "";
        document.getElementById("tradesCountInput").value = "1";
        setPnLType("win");
    }
}

async function saveTrade() {
    const pnlInputVal = document.getElementById("pnlInput").value;
    const pnl = parseFloat(pnlInputVal);
    const tradesCount = Math.abs(parseInt(document.getElementById("tradesCountInput").value)) || 1;

    if (isNaN(pnl) || pnlInputVal.trim() === "") {
        showToast("กรุณากรอกตัวเลข PnL", "error");
        return;
    }

    const { data } = await client.from("trades").select("*").eq("user_id", user.id).eq("date", selectedDate);

    if (data && data.length > 0) {
        await client.from("trades").update({ pnl, trades_count: tradesCount }).eq("user_id", user.id).eq("date", selectedDate);
    } else {
        await client.from("trades").insert([{ user_id: user.id, date: selectedDate, pnl, trades_count: tradesCount }]);
    }

    closeModal();
    showToast("Trade Saved 📈", "success");
    await refreshDashboard();
}

async function deleteTrade() {
    if (!selectedDate) return;
    await client.from("trades").delete().eq("user_id", user.id).eq("date", selectedDate);
    document.getElementById("confirmModal").style.display = "none";
    closeModal();
    showToast("Trade Deleted", "error");
    await refreshDashboard();
}

function resetTrades() {
    document.getElementById("resetModal").style.display = "flex";
}

async function confirmReset() {
    await client.from("trades").delete().eq("user_id", user.id);
    // แก้ให้ใช้ String(user.id) ตรงกับ saveTransaction และ getTotalCapital
    await client.from("transactions").delete().eq("user_id", String(user.id));
    document.getElementById("resetModal").style.display = "none";
    showToast("Terminal Reset Complete", "error");
    await refreshDashboard();
}

function prevMonth() {
    currentDate.setMonth(currentDate.getMonth() - 1);
    renderCalendar();
    if (currentEquityFilter === "month") applyEquityFilterAndDraw();
    if (currentGlobalScope === "month") {
        updateKPIsAndCharts();
        if (document.getElementById("listContainer").style.display !== "none") renderListView();
    }
}

function nextMonth() {
    currentDate.setMonth(currentDate.getMonth() + 1);
    renderCalendar();
    if (currentEquityFilter === "month") applyEquityFilterAndDraw();
    if (currentGlobalScope === "month") {
        updateKPIsAndCharts();
        if (document.getElementById("listContainer").style.display !== "none") renderListView();
    }
}

/* ======================
   LOAD METRICS & STREAK
====================== */
let cachedCapital = 0;

async function loadTrades() {
    cachedCapital = await getTotalCapital();
    const { data } = await client.from("trades").select("*").eq("user_id", user.id).order("date", { ascending: true });
    currentTradesData = data || [];

    updateKPIsAndCharts();
}

function updateKPIsAndCharts() {
    const scopeLabel = getScopeLabel(currentGlobalScope);
    ["pnlScopeBadge", "winrateScopeBadge", "tradesScopeBadge", "ddScopeBadge"].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.innerText = scopeLabel;
    });

    // Current Balance เป็นยอดเงินทุนสะสม + PnL ทั้งหมดเสมอ
    const allTimePnL = currentTradesData.reduce((sum, t) => sum + Number(t.pnl), 0);
    const currentBalance = cachedCapital + allTimePnL;

    const balanceElem = document.getElementById("totalBalance");
    if (balanceElem) balanceElem.style.color = currentBalance >= 0 ? "#38bdf8" : "#f87171";
    animateValue("totalBalance", currentBalance, "$", "", 2);

    // Streak นับจากประวัติทั้งหมดล่าสุดย้อนหลัง
    let currentStreak = 0;
    for (let i = currentTradesData.length - 1; i >= 0; i--) {
        if (Number(currentTradesData[i].pnl) > 0) currentStreak++;
        else break;
    }
    document.getElementById("streakBadge").innerText = `🔥 ${currentStreak} Day Streak`;

    const scopedTrades = getTradesForScope(currentGlobalScope);
    const stats = computeStats(scopedTrades);

    const pnlElem = document.getElementById("totalPnL");
    const pnlCard = document.getElementById("pnlCardGlow");
    pnlElem.style.color = stats.totalPnL >= 0 ? "#4ade80" : "#f87171";
    pnlCard.classList.remove("glow-win", "glow-loss");
    if (stats.totalPnL > 0) pnlCard.classList.add("glow-win");
    if (stats.totalPnL < 0) pnlCard.classList.add("glow-loss");

    animateValue("totalPnL", stats.totalPnL, "$", "", 2);
    animateValue("winrate", stats.winrate, "", "%", 1);
    animateValue("totalTrades", stats.totalTradesCount, "", "", 0);
    animateValue("maxDD", stats.maxDD, "$", "", 2);

    const roi = cachedCapital > 0 ? (stats.totalPnL / cachedCapital) * 100 : 0;
    document.getElementById("roiPercent").innerText = `ROI: ${roi >= 0 ? '+' : ''}${roi.toFixed(1)}%`;
    document.getElementById("winLossCount").innerText = `${stats.wins}W / ${stats.losses}L Days`;
    document.getElementById("avgTradesDay").innerText = scopedTrades.length > 0
        ? `Avg ${(stats.totalTradesCount / scopedTrades.length).toFixed(1)} / day`
        : "Avg 0.0 / day";

    document.getElementById("profitFactor").innerText = stats.profitFactor.toFixed(2);
    document.getElementById("riskReward").innerText = stats.riskReward.toFixed(2);
    document.getElementById("expectancy").innerText = (stats.expectancy >= 0 ? "$" : "-$") + Math.abs(stats.expectancy).toFixed(2);
    document.getElementById("strategyScore").innerText = stats.strategyScore.toFixed(1);

    applyEquityFilterAndDraw();
    drawWin(stats.pnlList);
    drawPnLDistribution();

    if (document.getElementById("listContainer").style.display !== "none") {
        renderListView();
    }
}

/* ======================
   CHARTS
====================== */
function drawEquity(labels, data) {
    if (equityChart) equityChart.destroy();
    const ctx = document.getElementById("equityChart")?.getContext("2d");
    if (!ctx) return;

    const lastVal = data.length > 0 ? data[data.length - 1] : 0;
    const isPositive = lastVal >= 0;
    const lineColor = isPositive ? "#22c55e" : "#ef4444";

    const gradient = ctx.createLinearGradient(0, 0, 0, 200);
    gradient.addColorStop(0, isPositive ? "rgba(34, 197, 94, 0.35)" : "rgba(239, 68, 68, 0.35)");
    gradient.addColorStop(1, "rgba(2, 6, 23, 0.0)");

    const zeroLine = labels.map(() => 0);

    equityChart = new Chart(ctx, {
        type: "line",
        data: {
            labels,
            datasets: [
                {
                    label: "Equity ($)",
                    data,
                    borderColor: lineColor,
                    borderWidth: 2.5,
                    backgroundColor: gradient,
                    fill: true,
                    tension: 0.32,
                    pointBackgroundColor: lineColor,
                    pointRadius: data.length <= 2 ? 4 : 2.5,
                    pointHoverRadius: 6
                },
                {
                    label: "Break-even ($0)",
                    data: zeroLine,
                    borderColor: "rgba(148, 163, 184, 0.35)",
                    borderWidth: 1.2,
                    borderDash: [5, 5],
                    pointRadius: 0,
                    fill: false
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: {
                    filter: (item) => item.datasetIndex === 0,
                    callbacks: { label: (c) => ` Net Equity: ${c.raw >= 0 ? '+' : '-'}$${Math.abs(c.raw).toFixed(2)}` }
                }
            },
            scales: {
                x: {
                    grid: { color: "rgba(255, 255, 255, 0.04)" },
                    ticks: { color: "#94a3b8", maxTicksLimit: 8, font: { size: 10 } }
                },
                y: {
                    min: data.length === 0 ? -100 : undefined,
                    max: data.length === 0 ? 100 : undefined,
                    grid: { color: "rgba(255, 255, 255, 0.04)" },
                    ticks: {
                        color: "#94a3b8",
                        font: { size: 10 },
                        maxTicksLimit: 5,
                        callback: (v) => (v >= 0 ? "$" : "-$") + Math.abs(v)
                    }
                }
            }
        }
    });
}

function drawWin(pnlList) {
    if (winChart) winChart.destroy();
    const ctx = document.getElementById("winChart")?.getContext("2d");
    if (!ctx) return;

    let wins = 0, losses = 0, grossWin = 0, grossLoss = 0;
    pnlList.forEach(p => {
        if (p > 0) {
            wins++;
            grossWin += p;
        } else if (p < 0) {
            losses++;
            grossLoss += Math.abs(p);
        }
    });

    const total = wins + losses;
    const winrate = total > 0 ? (wins / total) * 100 : 0;
    const avgWin = wins > 0 ? grossWin / wins : 0;
    const avgLoss = losses > 0 ? grossLoss / losses : 0;
    const payoff = avgLoss > 0 ? (avgWin / avgLoss) : avgWin;

    const gaugeText = document.getElementById("gaugeWinrate");
    if (gaugeText) gaugeText.innerText = winrate.toFixed(1) + "%";

    const avgWinEl = document.getElementById("avgWinText");
    if (avgWinEl) avgWinEl.innerText = `+$${avgWin.toFixed(2)}`;

    const avgLossEl = document.getElementById("avgLossText");
    if (avgLossEl) avgLossEl.innerText = `-$${avgLoss.toFixed(2)}`;

    const payoffEl = document.getElementById("payoffBadge");
    if (payoffEl) payoffEl.innerText = `PAYOFF ${payoff.toFixed(2)}R`;

    const chartData = total > 0 ? [wins, losses] : [1, 0];
    const chartColors = total > 0
        ? ["#22c55e", "rgba(239, 68, 68, 0.75)"]
        : ["rgba(255, 255, 255, 0.08)", "transparent"];

    winChart = new Chart(ctx, {
        type: "doughnut",
        data: {
            labels: ["Winning Days", "Losing Days"],
            datasets: [{
                data: chartData,
                backgroundColor: chartColors,
                borderColor: "#0f172a",
                borderWidth: 3,
                hoverOffset: 5
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            cutout: "74%",
            plugins: {
                legend: { display: false },
                tooltip: {
                    enabled: total > 0,
                    callbacks: { label: (c) => ` ${c.label}: ${c.raw} days` }
                }
            }
        }
    });
}

function drawPnLDistribution() {
    const scopedTrades = getTradesForScope(currentGlobalScope);

    if (currentDistMode === "daily") {
        const labels = scopedTrades.map(t => {
            const p = t.date.split("-");
            return p.length === 3 ? `${p[2]}/${p[1]}` : t.date;
        });
        const values = scopedTrades.map(t => Number(t.pnl));
        drawPnL(labels, values);
        return;
    }

    if (currentDistMode === "weekday") {
        // 1=จ., 2=อ., 3=พ., 4=พฤ., 5=ศ.
        const dayNames = ["จ.", "อ.", "พ.", "พฤ.", "ศ."];
        const totals = [0, 0, 0, 0, 0];
        scopedTrades.forEach(t => {
            const dow = parseLocalDate(t.date).getDay();
            if (dow >= 1 && dow <= 5) {
                totals[dow - 1] += Number(t.pnl);
            }
        });
        drawPnL(dayNames, totals);
        return;
    }

    // Monthly breakdown (ใช้ข้อมูลทั้งหมดเสมอเพื่อให้เปรียบเทียบข้ามเดือนได้)
    const monthMap = {};
    currentTradesData.forEach(t => {
        const key = String(t.date).slice(0, 7); // YYYY-MM
        monthMap[key] = (monthMap[key] || 0) + Number(t.pnl);
    });
    const keys = Object.keys(monthMap).sort();
    const labels = keys.map(k => {
        const [y, m] = k.split("-").map(Number);
        const dt = new Date(y, m - 1, 1);
        return dt.toLocaleString("default", { month: "short" }) + " " + String(y).slice(2);
    });
    const values = keys.map(k => monthMap[k]);
    drawPnL(labels, values);
}

function drawPnL(labels, data) {
    if (pnlChart) pnlChart.destroy();
    const ctx = document.getElementById("pnlChart")?.getContext("2d");
    if (!ctx) return;

    const bestVal = data.length > 0 ? Math.max(...data, 0) : 0;
    const worstVal = data.length > 0 ? Math.min(...data, 0) : 0;
    const bestEl = document.getElementById("bestDayBadge");
    const worstEl = document.getElementById("worstDayBadge");
    if (bestEl) bestEl.innerText = `MAX +$${bestVal.toFixed(0)}`;
    if (worstEl) worstEl.innerText = `MIN -$${Math.abs(worstVal).toFixed(0)}`;

    const gradH = ctx.canvas.clientHeight || 360;
    const winGrad = ctx.createLinearGradient(0, 0, 0, gradH);
    winGrad.addColorStop(0, "rgba(34, 197, 94, 0.95)");
    winGrad.addColorStop(1, "rgba(34, 197, 94, 0.15)");

    const lossGrad = ctx.createLinearGradient(0, 0, 0, gradH);
    lossGrad.addColorStop(0, "rgba(239, 68, 68, 0.15)");
    lossGrad.addColorStop(1, "rgba(239, 68, 68, 0.95)");

    const barValuePlugin = {
        id: "barValuePlugin",
        afterDatasetsDraw(chart) {
            const { ctx } = chart;
            ctx.save();
            ctx.font = "600 10.5px 'JetBrains Mono', monospace";
            ctx.textAlign = "center";

            chart.getDatasetMeta(0).data.forEach((bar, index) => {
                const val = data[index];
                if (val === undefined) return;
                const text = (val >= 0 ? "+$" : "-$") + Math.abs(val).toFixed(0);
                ctx.fillStyle = val > 0 ? "#4ade80" : val < 0 ? "#f87171" : "#64748b";
                const yPos = val >= 0 ? bar.y - 8 : bar.y + 15;
                ctx.fillText(text, bar.x, yPos);
            });
            ctx.restore();
        }
    };

    pnlChart = new Chart(ctx, {
        type: "bar",
        data: {
            labels,
            datasets: [{
                data,
                backgroundColor: data.map(v => v >= 0 ? winGrad : lossGrad),
                borderColor: data.map(v => v > 0 ? "#4ade80" : v < 0 ? "#f87171" : "#475569"),
                borderWidth: 1.5,
                borderRadius: 8,
                maxBarThickness: 46
            }]
        },
        plugins: [barValuePlugin],
        options: {
            responsive: true,
            maintainAspectRatio: false,
            layout: { padding: { top: 20, bottom: 2 } },
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        label: (c) => ` Net PnL: ${c.raw >= 0 ? '+' : '-'}$${Math.abs(c.raw).toFixed(2)}`
                    }
                }
            },
            scales: {
                x: {
                    grid: { display: false },
                    ticks: {
                        padding: 8,
                        color: "#cbd5e1",
                        font: { family: "'JetBrains Mono', monospace", size: 11 }
                    }
                },
                y: {
                    min: data.length === 0 ? -100 : undefined,
                    max: data.length === 0 ? 100 : undefined,
                    grace: "18%",
                    grid: { color: "rgba(255, 255, 255, 0.04)" },
                    ticks: {
                        color: "#64748b",
                        maxTicksLimit: 5,
                        callback: (v) => (v >= 0 ? "$" : "-$") + Math.abs(v)
                    }
                }
            }
        }
    });
}

/* ======================
   SHARE CARD & MINI CHART
====================== */
function setShareTheme(themeName, btnEl) {
    const card = document.getElementById("summaryCard");
    card.classList.remove("theme-cyber", "theme-gold", "theme-minimal");
    card.classList.add(`theme-${themeName}`);

    document.querySelectorAll(".theme-chip").forEach(c => c.classList.remove("active"));
    if (btnEl) btnEl.classList.add("active");
}

function setShareScope(scope, btnEl) {
    currentShareScope = scope;
    document.querySelectorAll(".scope-chip").forEach(c => c.classList.remove("active"));
    if (btnEl) btnEl.classList.add("active");
    renderSummaryCard();
}

function openSummaryModal() {
    currentShareScope = currentGlobalScope;
    document.getElementById("shareScopeMonth")?.classList.toggle("active", currentShareScope === "month");
    document.getElementById("shareScopeAll")?.classList.toggle("active", currentShareScope === "all");

    renderSummaryCard();
    document.getElementById("summaryModal").style.display = "flex";
}

function renderSummaryCard() {
    document.getElementById("summaryUsername").innerText = (user?.username || "TRADER").toUpperCase();
    document.getElementById("summaryDate").innerText =
        currentShareScope === "month"
            ? (document.getElementById("monthYear")?.innerText || "")
            : "ALL TIME";

    const scoped = getTradesForScope(currentShareScope);
    const stats = computeStats(scoped);

    const sumPnLEl = document.getElementById("sumTotalPnL");
    sumPnLEl.innerText = `${stats.totalPnL < 0 ? "-" : ""}$${Math.abs(stats.totalPnL).toFixed(2)}`;
    sumPnLEl.style.color = stats.totalPnL < 0 ? "#f87171" : "#4ade80";

    document.getElementById("sumWinrate").innerText = `${stats.winrate.toFixed(1)}%`;
    document.getElementById("sumPF").innerText = stats.profitFactor.toFixed(2);
    document.getElementById("sumTrades").innerText = `${stats.totalTradesCount}`;
    document.getElementById("sumMaxDD").innerText = `$${stats.maxDD.toFixed(2)}`;

    drawShareMiniChart(scoped);
}

function drawShareMiniChart(tradesList = currentTradesData) {
    if (shareMiniChart) shareMiniChart.destroy();
    const ctx = document.getElementById("shareMiniChart")?.getContext("2d");
    if (!ctx) return;

    let running = 0;
    const points = tradesList.map(t => {
        running += Number(t.pnl);
        return running;
    });

    if (points.length === 0) points.push(0, 0);
    const isPos = points[points.length - 1] >= 0;

    shareMiniChart = new Chart(ctx, {
        type: "line",
        data: {
            labels: points.map((_, i) => i),
            datasets: [{
                data: points,
                borderColor: isPos ? "#4ade80" : "#f87171",
                borderWidth: 2,
                pointRadius: 0,
                tension: 0.35,
                fill: false
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            animation: false,
            plugins: { legend: { display: false }, tooltip: { enabled: false } },
            scales: { x: { display: false }, y: { display: false } }
        }
    });
}

async function copySummaryImage() {
    const card = document.getElementById("summaryCard");
    if (!card) return;

    showToast("Generating certificate...", "success");
    const canvas = await html2canvas(card, { scale: 3, backgroundColor: null, useCORS: true });

    canvas.toBlob(async (blob) => {
        if (!blob) return;
        try {
            await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
            showToast("Copied certificate to clipboard! 📋", "success");
        } catch (err) {
            const win = window.open();
            win.document.write(`<img src="${canvas.toDataURL("image/png")}" style="max-width:100%;" />`);
        }
    });
}

async function refreshDashboard() {
    await renderCalendar();
    await loadTrades();
}

function showToast(text, type = "success") {
    const toast = document.getElementById("toast");
    const toastText = document.getElementById("toastText");
    toastText.innerText = text;
    toast.classList.remove("success", "error");
    toast.classList.add(type, "show");
    setTimeout(() => toast.classList.remove("show"), 2800);
}

/* ======================
   AI RED FOLDER NEWS (FOREX FACTORY)
====================== */
let selectedNewsDate = null;
let cachedNewsDayCounts = {};
let activeNewsAbortController = null;

function escapeHtml(str) {
    return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function getCurrentWeekdaysTH() {
    const now = new Date();
    const day = now.getDay(); // 0=Sun..6=Sat
    const mondayOffset = day === 0 ? 1 : day === 6 ? 2 : 1 - day;
    const monday = new Date(now);
    monday.setDate(now.getDate() + mondayOffset);

    const names = ["จ.", "อ.", "พ.", "พฤ.", "ศ."];
    const days = [];
    for (let i = 0; i < 5; i++) {
        const d = new Date(monday);
        d.setDate(monday.getDate() + i);
        days.push({
            date: getLocalDateStr(d),
            label: `${names[i]} ${d.getDate()}/${d.getMonth() + 1}`
        });
    }
    return days;
}

function renderNewsDayTabs(availableDays = []) {
    const container = document.getElementById("newsDayTabs");
    if (!container) return;

    const countMap = { ...cachedNewsDayCounts };
    availableDays.forEach(item => {
        if (item?.date) countMap[item.date] = item.count;
    });
    cachedNewsDayCounts = countMap;

    const weekdays = getCurrentWeekdaysTH();
    container.innerHTML = weekdays.map(d => {
        const cnt = countMap[d.date] || 0;
        const activeCls = d.date === selectedNewsDate ? "active" : "";
        const isActiveNyDay = d.date === getActiveTradingDateStr(new Date());
        const isWeekendNow = [0, 6].includes(new Date().getDay());
        const dotText = cnt > 0 ? `🔴 ${cnt} ข่าว` : (isActiveNyDay && isWeekendNow ? "รอบถัดไป" : "–");
        const labelText = isActiveNyDay ? `${d.label}${isWeekendNow ? "" : " • วันนี้"}` : d.label;
        return `
            <button type="button" class="news-day-tab ${activeCls}" onclick="selectNewsDay('${d.date}')">
                <span>${labelText}</span>
                <span class="red-count-dot">${dotText}</span>
            </button>
        `;
    }).join("");
}

function openNewsModal() {
    if (!selectedNewsDate) {
        selectedNewsDate = getDefaultNewsDate();
    }
    document.getElementById("newsModal").style.display = "flex";
    renderNewsDayTabs();
    fetchNewsAnalysis(selectedNewsDate, false);
}

function closeNewsModal() {
    document.getElementById("newsModal").style.display = "none";
}

function selectNewsDay(dateStr) {
    selectedNewsDate = dateStr;
    renderNewsDayTabs();
    fetchNewsAnalysis(dateStr, false);
}

function refreshNewsAnalysis() {
    if (!selectedNewsDate) return;
    fetchNewsAnalysis(selectedNewsDate, true);
}

const clientNewsCache = new Map();
const NEWS_LOCAL_TTL_MS = 12 * 60 * 60 * 1000; // Locked Daily Bias stays consistent all day
const SCHEDULE_LOCAL_TTL_MS = 10 * 60 * 1000;

function getNyTradingDateStr(dateObj = new Date()) {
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

function getDefaultNewsDate() {
    return getActiveTradingDateStr(new Date());
}

function readLocalNewsCache(dateStr) {
    if (clientNewsCache.has(dateStr)) return clientNewsCache.get(dateStr);
    try {
        const raw = localStorage.getItem(`ff_news_cache_v3_${dateStr}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        const ttl = parsed?.data?.scheduleOnly ? SCHEDULE_LOCAL_TTL_MS : NEWS_LOCAL_TTL_MS;
        if (parsed?.data && (Date.now() - parsed.ts) < ttl) {
            clientNewsCache.set(dateStr, parsed.data);
            return parsed.data;
        }
    } catch {}
    return null;
}

function writeLocalNewsCache(dateStr, data) {
    clientNewsCache.set(dateStr, data);
    try {
        localStorage.setItem(`ff_news_cache_v3_${dateStr}`, JSON.stringify({ ts: Date.now(), data }));
    } catch {}
}

async function preloadTodayNewsInBackground() {
    const targetDate = getDefaultNewsDate();
    if (readLocalNewsCache(targetDate)) return;
    try {
        const res = await fetch(`/api/news-analysis?day=${encodeURIComponent(targetDate)}`);
        if (!res.ok) return;
        const data = await res.json();
        if (data && !data.error && data.aiEnabled !== false) {
            writeLocalNewsCache(targetDate, data);
            if (Array.isArray(data.availableDays)) {
                data.availableDays.forEach(item => {
                    if (item?.date) cachedNewsDayCounts[item.date] = item.count;
                });
            }
        }
    } catch {}
}

async function fetchNewsAnalysis(dateStr, forceRefresh = false) {
    const bodyEl = document.getElementById("newsModalBody");
    if (!bodyEl) return;

    if (!forceRefresh) {
        const cached = readLocalNewsCache(dateStr);
        if (cached) {
            if (Array.isArray(cached.availableDays)) renderNewsDayTabs(cached.availableDays);
            renderNewsModalContent(cached);
            return;
        }
    }

    bodyEl.innerHTML = `<div class="news-loading">⏳ กำลังดึงข่าวกล่องแดงวันที่ ${escapeHtml(dateStr)} และวิเคราะห์แนวโน้มด้วย AI...</div>`;

    if (activeNewsAbortController) {
        activeNewsAbortController.abort();
    }
    const controller = new AbortController();
    activeNewsAbortController = controller;

    try {
        const url = `/api/news-analysis?day=${encodeURIComponent(dateStr)}${forceRefresh ? "&refresh=1" : ""}`;
        const res = await fetch(url, { signal: controller.signal });
        const data = await res.json();

        if (controller.signal.aborted) return;

        if (!res.ok || data.error) {
            throw new Error(data.error || `HTTP ${res.status}`);
        }

        if (Array.isArray(data.availableDays)) {
            renderNewsDayTabs(data.availableDays);
        }

        if (data.aiEnabled !== false || data.scheduleOnly) writeLocalNewsCache(dateStr, data);
        renderNewsModalContent(data);
    } catch (err) {
        if (err?.name === "AbortError") return;
        bodyEl.innerHTML = `
            <div class="news-error">
                <strong>ไม่สามารถโหลดบทวิเคราะห์ข่าวได้</strong><br>
                ${escapeHtml(err.message || "เกิดข้อผิดพลาดในการเชื่อมต่อ /api/news-analysis")}<br>
                <small style="opacity:0.8;">ตรวจสอบว่าวางไฟล์ <code>api/news-analysis.js</code> บน Vercel และตั้งค่า <code>GEMINI_API_KEY</code> แล้ว</small>
            </div>
        `;
    }
}

function renderNewsModalContent(data) {
    const bodyEl = document.getElementById("newsModalBody");
    if (!bodyEl) return;

    if (data.scheduleOnly) {
        const events = Array.isArray(data.events) ? data.events : [];
        const closeText = data.nyCloseTH || "05:00 น.";
        const infoHtml = `
            <div class="news-fallback-note" style="color:#93c5fd; background:rgba(56,189,248,0.1); border-color:rgba(56,189,248,0.3);">
                📅 <strong>ตารางข่าวล่วงหน้า/ย้อนหลัง (${escapeHtml(data.date)})</strong> — AI จะวิเคราะห์เฉพาะวันเทรดปัจจุบันเท่านั้น เพื่อความแม่นยำและไม่เปลืองโควตา (รีเซ็ตวันใหม่หลังตลาด NY ปิด ~${escapeHtml(closeText)} เวลาไทย)
            </div>
        `;
        const eventsHtml = events.length === 0
            ? `<div class="news-empty">${data.feedPendingNextWeek
                ? `Forex Factory ยังไม่อัปเดตตารางข่าวสัปดาห์หน้าสำหรับวันที่ ${escapeHtml(data.date)} (ปกติอัปเดตช่วงวันอาทิตย์)`
                : `ไม่มีข่าวกล่องแดง USD (High Impact) ในวันที่ ${escapeHtml(data.date)}`}</div>`
            : `<div class="news-event-list">
                ${events.map(ev => `
                    <div class="news-event-card">
                        <div class="news-ev-top">
                            <div class="news-ev-meta">
                                <span class="ev-ccy">🔴 ${escapeHtml(ev.country)}</span>
                                <span class="ev-time">${escapeHtml(ev.timeTH)}</span>
                                <span style="color:#94a3b8;">${escapeHtml(ev.affectedPairs || "")}</span>
                            </div>
                            <span class="ev-bias-badge">${escapeHtml(ev.biasLabel || "SCHEDULED")}</span>
                        </div>
                        <div class="news-ev-title">${escapeHtml(ev.title)}</div>
                        <div class="news-ev-nums">
                            ${ev.actual ? `<span>Actual: <b class="ev-actual-val">${escapeHtml(ev.actual)}</b> <span class="ev-released-pill">ออกแล้ว</span></span>` : ""}
                            <span>Forecast: <b>${escapeHtml(ev.forecast || "-")}</b></span>
                            <span>Previous: <b>${escapeHtml(ev.previous || "-")}</b></span>
                        </div>
                    </div>
                `).join("")}
            </div>`;
        bodyEl.innerHTML = infoHtml + eventsHtml;
        return;
    }

    const sentRaw = String(data.overallSentiment || "NEUTRAL").toUpperCase();
    const sentCls = sentRaw === "BULLISH" ? "sent-bullish"
        : sentRaw === "BEARISH" ? "sent-bearish"
        : sentRaw === "VOLATILE" ? "sent-volatile"
        : "sent-neutral";

    const fallbackHtml = (!data.aiEnabled && data.fallbackReason)
        ? `<div class="news-fallback-note">⚠️ โหมดแสดงข่าวอย่างเดียว: ${escapeHtml(data.fallbackReason)}</div>`
        : "";

    const probs = data.probabilities || { bearish: 0, bullish: 0, choppy: 0 };
    const bearPct = Math.max(0, Math.round(Number(probs.bearish) || 0));
    const bullPct = Math.max(0, Math.round(Number(probs.bullish) || 0));
    const chopPct = Math.max(0, Math.round(Number(probs.choppy) || 0));

    const probHtml = `
        <div class="news-prob-box">
            <div class="news-prob-header">
                <span>น้ำหนักโอกาสจากข่าวใน + ข่าวนอก</span>
                <span>XAUUSD / USD</span>
            </div>
            <div class="news-prob-bar">
                <div class="prob-seg bear" style="width: ${bearPct}%;"></div>
                <div class="prob-seg bull" style="width: ${bullPct}%;"></div>
                <div class="prob-seg chop" style="width: ${chopPct}%;"></div>
            </div>
            <div class="news-prob-stats">
                <div class="prob-stat-pill bear">
                    <span>ลง (Bearish)</span>
                    <strong>${bearPct}%</strong>
                </div>
                <div class="prob-stat-pill bull">
                    <span>ขึ้น (Bullish)</span>
                    <strong>${bullPct}%</strong>
                </div>
                <div class="prob-stat-pill chop">
                    <span>ไม่มีอะไรเกิดขึ้น / Choppy</span>
                    <strong>${chopPct}%</strong>
                </div>
            </div>
            ${data.probabilityReason ? `<div class="news-prob-reason">${escapeHtml(data.probabilityReason)}</div>` : ""}
        </div>
    `;

    const marketItems = (Array.isArray(data.marketSnapshot) ? data.marketSnapshot : []).filter(m => m.symbol !== "BTCUSD" && m.symbol !== "VIX");
    const marketHtml = marketItems.length > 0
        ? `<div class="news-market-strip">
            ${marketItems.map(m => {
                const isUp = Number(m.changePct) >= 0;
                return `
                    <div class="mkt-chip">
                        <div class="mkt-chip-left">
                            <span class="mkt-sym">${escapeHtml(m.symbol)}</span>
                            <span class="mkt-val">${escapeHtml(m.price)}</span>
                        </div>
                        <span class="mkt-chg ${isUp ? "up" : "down"}">${isUp ? "+" : ""}${escapeHtml(m.changePct)}%</span>
                    </div>
                `;
            }).join("")}
        </div>`
        : "";

    const dayTrade = currentTradesData.find(t => t.date === data.date);
    const myTradeHtml = dayTrade
        ? `<div class="news-my-trade-bar">
            <span>📒 บันทึกเทรดของคุณวันนี้ (${escapeHtml(data.date)})</span>
            <strong style="color:${Number(dayTrade.pnl) >= 0 ? "#4ade80" : "#f87171"}">
                ${Number(dayTrade.pnl) >= 0 ? "+" : "-"}$${Math.abs(Number(dayTrade.pnl)).toFixed(2)} (${dayTrade.trades_count || 1} trades)
            </strong>
        </div>`
        : "";

    const focus = data.dailyFocus;
    const focusHtml = focus && Array.isArray(focus.ranking) && focus.ranking.length > 0
        ? (() => {
            const actCls = (a) => a === "BUY" ? "act-buy" : a === "SELL" ? "act-sell" : "act-wait";
            const zoneBadge = (z) => {
                if (!z) return "";
                const cls = z === "PREMIUM" ? "z-prem" : z === "DISCOUNT" ? "z-disc" : "z-eq";
                return `<span class="zone-tag ${cls}">${escapeHtml(z)}</span>`;
            };
            const bestAct = String(focus.bestAction || "WAIT").toUpperCase();
            return `
                <div class="news-focus-card">
                    <div class="news-focus-top">
                        <div>
                            <div class="news-focus-kicker">🔒 ${data.biasLocked ? "LOCKED DAILY BIAS" : "AI DAILY FOCUS"}${data.lockedAtTH ? ` • ล็อกเมื่อ ${escapeHtml(data.lockedAtTH)}` : ""} (รีเซ็ตหลัง NY ปิด ${escapeHtml(data.nyCloseTH || '05:00 น.')})</div>
                            <div class="news-focus-pick-wrap">
                                <span class="news-focus-pair">${escapeHtml(focus.bestPick || "WAIT")}</span>
                                <span class="focus-action-pill ${actCls(bestAct)}">${escapeHtml(bestAct)}</span>
                            </div>
                        </div>
                        <div class="news-focus-conf">
                            ${data.cacheSource ? `<span style="color:${String(data.cacheSource).includes("locked") ? "#38bdf8" : "#4ade80"}; margin-right:6px;">${String(data.cacheSource).includes("locked") ? "🔒LOCKED" : "⚡LIVE"}${data.latencyMs ? ` ${(data.latencyMs / 1000).toFixed(1)}s` : ""}</span>` : ""}
                            Confluence <strong>${escapeHtml(focus.bestConfidence ?? 0)}%</strong>
                        </div>
                    </div>
                    <div class="news-focus-reason">${escapeHtml(focus.bestReason || "")}${focus.invalidation && focus.invalidation !== "-" ? `<div style="margin-top:4px; font-size:10.5px; color:#fca5a5;"><strong>Invalidation:</strong> ${escapeHtml(focus.invalidation)}</div>` : ""}</div>
                    <div class="news-rank-grid">
                        ${focus.ranking.map((r, idx) => {
                            const rAct = String(r.action || "WAIT").toUpperCase();
                            const sweepLabel = r.sweepStatus && r.sweepStatus !== "INSIDE"
                                ? ` <span class="zone-tag z-eq">${escapeHtml(r.sweepStatus.replace(/_/g, " "))}</span>`
                                : "";
                            const posLabel = (r.positionPct !== null && r.positionPct !== undefined)
                                ? ` (${escapeHtml(r.positionPct)}%)`
                                : "";
                            const lvlText = (r.pdh !== null && r.pdl !== null)
                                ? `PDH ${escapeHtml(r.pdh)} / PDL ${escapeHtml(r.pdl)}${zoneBadge(r.zone)}${posLabel}${sweepLabel}`
                                : `โซน: ${escapeHtml(r.zone || "-")}`;
                            return `
                                <div class="rank-card ${idx === 0 ? "rank-top" : ""}">
                                    <div class="rank-head">
                                        <span class="rank-sym">#${idx + 1} ${escapeHtml(r.symbol)}</span>
                                        <span class="focus-action-pill ${actCls(rAct)}" style="font-size:9px; padding:1px 6px;">${escapeHtml(rAct)}</span>
                                    </div>
                                    <div class="rank-lvls">Score: ${escapeHtml(r.score ?? 0)} • ${lvlText}</div>
                                    ${Array.isArray(r.factors) && r.factors.length ? `<div class="rank-lvls" style="color:#7dd3fc; margin-top:2px;">${r.factors.map(f => escapeHtml(f)).join(" • ")}</div>` : ""}<div class="rank-note">${escapeHtml(r.note || "")}</div>${r.invalidation && r.invalidation !== "-" ? `<div class="rank-lvls" style="color:#fca5a5; margin-top:2px;">❌ ${escapeHtml(r.invalidation)}</div>` : ""}
                                </div>
                            `;
                        }).join("")}
                    </div>
                </div>
            `;
        })()
        : "";

    const bannerHtml = `
        <div class="news-bias-banner ${sentCls}">
            <div class="news-bias-top">
                <span class="news-sent-pill ${sentCls}">${escapeHtml(sentRaw)}</span>
                <span class="news-caution-pill">⏰ ช่วงผันผวน: ${escapeHtml(data.cautionWindow || "-")}</span>
            </div>
            <div class="news-daily-bias-title">${escapeHtml(data.dailyBias || "ไม่มีข้อมูลแนวโน้ม")}</div>
            <p class="news-daily-summary">${escapeHtml(data.summary || "")}</p>
            ${probHtml}
            <div class="news-pair-grid">
                <div class="news-pair-box">
                    <span>XAUUSD</span>
                    <strong>${escapeHtml(data.goldBias || "-")}</strong>
                </div>
                <div class="news-pair-box">
                    <span>NQ1!</span>
                    <strong>${escapeHtml(data.nasdaqBias || "-")}</strong>
                </div>
                <div class="news-pair-box">
                    <span>BTCUSD</span>
                    <strong>${escapeHtml(data.btcBias || "-")}</strong>
                </div>
            </div>
            ${data.killzonePlan ? `<div class="news-killzone-box"><strong>⚡ KILLZONE PLAYBOOK:</strong> ${escapeHtml(data.killzonePlan)}</div>` : ""}
            ${data.conflictWarning ? `<div class="news-conflict-warn">⚠️ ${escapeHtml(data.conflictWarning)}</div>` : ""}
        </div>
    `;

    const events = Array.isArray(data.events) ? data.events : [];
    const eventsHtml = events.length === 0
        ? `<div class="news-empty">${data.feedPendingNextWeek
            ? `⏳ Forex Factory ยังไม่อัปเดตตารางข่าวสัปดาห์หน้าสำหรับวันที่ ${escapeHtml(data.date)} (ปกติจะอัปเดตช่วงวันอาทิตย์)`
            : `ไม่มีข่าวกล่องแดง (High Impact) ในวันที่ ${escapeHtml(data.date)}`}</div>`
        : `<div class="news-event-list">
            ${events.map(ev => `
                <div class="news-event-card">
                    <div class="news-ev-top">
                        <div class="news-ev-meta">
                            <span class="ev-ccy">🔴 ${escapeHtml(ev.country)}</span>
                            <span class="ev-time">${escapeHtml(ev.timeTH)}</span>
                            <span style="color:#94a3b8;">${escapeHtml(ev.affectedPairs || "")}</span>
                        </div>
                        <span class="ev-bias-badge">${escapeHtml(ev.biasLabel || "HIGH IMPACT")}</span>
                    </div>
                    <div class="news-ev-title">${escapeHtml(ev.title)}</div>
                    <div class="news-ev-nums">
                        ${ev.actual ? `<span>Actual: <b class="ev-actual-val">${escapeHtml(ev.actual)}</b> <span class="ev-released-pill">ออกแล้ว</span></span>` : ""}
                        <span>Forecast: <b>${escapeHtml(ev.forecast || "-")}</b></span>
                        <span>Previous: <b>${escapeHtml(ev.previous || "-")}</b></span>
                        <span>Volatility: <b>${escapeHtml(ev.volatilityLevel || "HIGH")}</b></span>
                    </div>
                    <div class="news-ev-analysis">${escapeHtml(ev.likelyScenario || "")}</div>
                </div>
            `).join("")}
        </div>`;

    const extItems = Array.isArray(data.externalHeadlines) ? data.externalHeadlines : [];
    const extHtml = extItems.length > 0
        ? `<div class="news-ext-box">
            <div class="news-ext-title">🌐 ข่าวนอกที่นำมาร่วมประเมิน (${extItems.length})</div>
            <ul class="news-ext-list">
                ${extItems.map(h => `<li>${escapeHtml(h.title)}${h.source ? ` <span class="news-ext-src">(${escapeHtml(h.source)})</span>` : ""}</li>`).join("")}
            </ul>
        </div>`
        : "";

    bodyEl.innerHTML = fallbackHtml + marketHtml + myTradeHtml + focusHtml + bannerHtml + eventsHtml + extHtml;
}