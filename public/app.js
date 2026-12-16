import {
  ASSET_CATEGORIES,
  LIABILITY_CATEGORIES,
  CASHFLOW_FREQUENCIES,
  calcMonthlyLoanStep,
  runHouseholdProjection,
} from "./projection.mjs";

const LS_SESSION = "xiaojia_session_token";
const LS_ONBOARDED = "xiaojia_onboarded_v2";

const SCENARIOS = {
  base: { label: "基准路线", params: {} },
  prepay30: { label: "提前还贷 30 万", params: { extraPrepay: 300000 } },
  salary80: { label: "降薪 20%", params: { salaryMultiplier: 0.8 } },
  noFlex: { label: "砍掉机动消费", params: { includeFlexible: false } },
  rateDown: { label: "房贷降息 0.5%", params: { loanRateDeltaPct: -0.5 } },
  bear: { label: "投资收益 -2%", params: { returnDeltaPct: -2 } },
};

let appState = null;
let realityState = null; // 处于推演副本时，保存现实账本用于同图对比
let plans = []; // [{ id, plan_label, is_reality }]
let activePlanId = null;
let localPlansStore = null; // 未登录演示模式下的内存多方案池
let currentUser = null; // { id, username, household_id, household_name, ai_token_preview }
let readOnlyShare = null;
let projectionYears = 25;
let activeScenario = "base";
let activeChartView = "wealth"; // 'wealth' | 'cashflow'
let lastBaseProj = null;
let pendingWizardData = null;

function isOnReality() {
  if (!appState?.household) return true;
  return appState.household.is_reality !== false;
}

function planQuery(prefix = "?") {
  return activePlanId && !isOnReality() ? `${prefix}plan_id=${encodeURIComponent(activePlanId)}` : "";
}

const $ = (id) => document.getElementById(id);

function getSession() {
  return localStorage.getItem(LS_SESSION) || "";
}

function authHeaders() {
  const s = getSession();
  return s ? { Authorization: `Bearer ${s}`, "Content-Type": "application/json" } : { "Content-Type": "application/json" };
}

function fmtMoney(n) {
  const num = Number(n || 0);
  const abs = Math.abs(num);
  const sign = num < 0 ? "-" : "";
  if (abs >= 100000000) return `${sign}¥${(abs / 100000000).toFixed(2)}亿`;
  if (abs >= 10000) return `${sign}¥${(abs / 10000).toFixed(1)}万`;
  return `${sign}¥${Math.round(abs).toLocaleString()}`;
}

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 2500);
}

function openModal(title, html) {
  $("modalTitle").textContent = title;
  $("modalBody").innerHTML = html;
  $("modalBackdrop").classList.remove("hidden");
}

function closeModal() {
  $("modalBackdrop").classList.add("hidden");
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function apiFetch(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { ...authHeaders(), ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

async function loadInitialData() {
  const url = new URL(location.href);
  const shareToken = url.searchParams.get("share");

  $("openapiUrlBox").textContent = `${location.origin}/openapi.json`;
  $("mcpUrlBox").textContent = `${location.origin}/mcp`;

  if (shareToken) {
    try {
      const res = await fetch(`/api/share/${encodeURIComponent(shareToken)}`);
      const json = await res.json();
      if (!res.ok || json.code !== 0) throw new Error(json.error || "分享链接不存在或已过期");
      readOnlyShare = { token: json.data.token, title: json.data.title, expires_at: json.data.expires_at };
      const snap = json.data.snapshot;
      appState = { household: snap.household, assets: snap.assets || [], liabilities: snap.liabilities || [], cashflows: snap.cashflows || [], logs: [] };
      applyReadOnlyUi();
      renderAll();
      return;
    } catch (err) {
      $("shareBanner").classList.remove("hidden");
      $("shareBanner").innerHTML = `<span>⚠️ ${escapeHtml(err.message)}</span><a class="btn btn-sm btn-cream" href="/">回到首页</a>`;
    }
  }

  const res = await apiFetch(`/api/state${activePlanId ? `?plan_id=${encodeURIComponent(activePlanId)}` : ""}`);
  appState = res.data;
  realityState = res.realityState || null;
  plans = res.plans || [{ id: appState.household.id, plan_label: "现实账本", is_reality: true }];
  activePlanId = res.activePlanId || appState.household.id;
  currentUser = res.loggedIn ? res.user : null;
  if (!res.loggedIn && getSession()) {
    localStorage.removeItem(LS_SESSION);
  }
  if (!currentUser && !localPlansStore) {
    localPlansStore = { [appState.household.id]: structuredClone(appState) };
  }
  updateAuthUi();
  renderAll();

  // 首次访问的未登录新人自动弹出 3 步趣味引导
  if (!currentUser && !localStorage.getItem(LS_ONBOARDED)) {
    localStorage.setItem(LS_ONBOARDED, "1");
    setTimeout(() => openWizardModal(1), 350);
  }
}

function applyReadOnlyUi() {
  const badge = $("modeBadge");
  badge.textContent = "24h 只读分享";
  badge.className = "beta-pill readonly";
  $("btnAuth").classList.add("hidden");
  document.querySelectorAll(".edit-only").forEach((el) => el.classList.add("hidden"));

  const exp = new Date(readOnlyShare.expires_at);
  const remainH = Math.max(0, Math.round((exp.getTime() - Date.now()) / 3600000));
  $("shareBanner").classList.remove("hidden");
  $("shareBanner").innerHTML = `
    <span>💌 只读战报：<strong>${escapeHtml(readOnlyShare.title)}</strong>（剩余约 ${remainH} 小时有效）</span>
    <div style="display:flex;gap:8px;">
      <button class="btn btn-sm btn-peach" id="btnBannerPoster">📸 保存分享图</button>
      <a class="btn btn-sm btn-cream" href="/" style="text-decoration:none;">我也要算一算 →</a>
    </div>
  `;
  $("btnBannerPoster").onclick = () => openSharePosterModal();
}

function updateAuthUi() {
  const badge = $("modeBadge");
  if (currentUser) {
    badge.textContent = "云端已同步";
    badge.className = "beta-pill unlocked";
    $("btnAuth").textContent = `👤 ${currentUser.username}`;
  } else {
    badge.textContent = "演示模式";
    badge.className = "beta-pill";
    $("btnAuth").textContent = "👤 登录 / 注册";
  }
}

function renderAll() {
  if (!appState) return;
  renderPlanBar();
  const baseProj = runHouseholdProjection(appState, { years: projectionYears });
  let compareProj = null;
  let compareLabel = "";

  if (activeScenario !== "base") {
    compareProj = runHouseholdProjection(appState, { years: projectionYears, ...SCENARIOS[activeScenario].params });
    compareLabel = SCENARIOS[activeScenario].label;
  } else if (!isOnReality() && realityState) {
    // 切换到「推演 N」且未选压力测试时，自动把「现实账本」画为虚线基准对比！
    compareProj = runHouseholdProjection(realityState, { years: projectionYears });
    compareLabel = "🏠 现实账本（基准）";
  }

  lastBaseProj = baseProj;
  const s = baseProj.summary;

  const planTag = isOnReality() ? "现实账本" : appState.household.plan_label || "推演方案";
  $("householdMeta").textContent = currentUser
    ? `${s.householdName} · ${planTag}（已登录 ${currentUser.username}）`
    : `${s.householdName} · ${planTag}（演示模式 · 登录后云端保存）`;
  $("illusSticker").textContent = `${isOnReality() ? "🏡" : "🔮"} ${s.householdName} · ${planTag}`;
  $("rankBadge").textContent = `${s.rank.badge} ${s.rank.title}`;
  $("agePill").textContent = `${s.currentAge} 岁 → ${s.retireAge} 岁退休${readOnlyShare ? "" : " ✏️"}`;
  $("lieFlatText").textContent = s.lieFlat.text;
  $("rankTagline").textContent = s.rank.tagline;

  $("kpiAssets").textContent = fmtMoney(s.initTotalAssets);
  $("kpiLiquid").textContent = `不含房/车残值 · 年化 ${s.weightedReturnPct}%`;
  $("kpiLiab").textContent = fmtMoney(s.initLiabilities);
  $("kpiMonthlyDebt").textContent = `月供约 ${fmtMoney(s.initMonthlyDebt)}`;
  $("kpiNetWorth").textContent = fmtMoney(s.initNetWorth);
  $("kpiDebtFree").textContent = s.netPositiveYear && s.initNetWorth < 0
    ? `预计 ${s.netPositiveYear} 年存款超负债`
    : s.debtFreeYear
    ? `${s.debtFreeYear} 年无债`
    : `${projectionYears} 年内仍有贷`;
  $("kpiFire").textContent = s.fireYear ? `${s.fireYear} 年 (${s.fireAge}岁)` : `>${projectionYears} 年`;
  $("kpiEndNet").textContent = `${projectionYears}年后存款 ${fmtMoney(s.endTotalAssets)}`;

  const diffEl = $("scenarioDiff");
  if (compareProj) {
    const cs = compareProj.summary;
    const isRealityCompare = activeScenario === "base" && !isOnReality();
    const netDiff = isRealityCompare ? s.endNetWorth - cs.endNetWorth : cs.endNetWorth - s.endNetWorth;
    diffEl.classList.remove("hidden");
    diffEl.innerHTML = isRealityCompare
      ? `🔮 <strong>${escapeHtml(planTag)}</strong> 对比 <strong>🏠 现实账本</strong>：${projectionYears}年后净资产 <strong>${netDiff >= 0 ? "+" : ""}${fmtMoney(netDiff)}</strong>（现实 ${fmtMoney(cs.endNetWorth)} → 本推演 ${fmtMoney(s.endNetWorth)}）`
      : `🧪 <strong>${compareLabel}</strong>：${projectionYears}年后净资产 <strong>${fmtMoney(cs.endNetWorth)}</strong>（${netDiff >= 0 ? "+" : ""}${fmtMoney(netDiff)}），自由躺平：<strong>${cs.fireYear ? `${cs.fireYear} 年` : `>${projectionYears} 年`}</strong>`;
    $("legendCompare").classList.remove("hidden");
    $("legendCompare").innerHTML = `<i class="dot dot-compare"></i> ${isRealityCompare ? "现实账本净资产（虚线）" : "假设方案（虚线）"}`;
  } else {
    diffEl.classList.add("hidden");
    $("legendCompare").classList.add("hidden");
  }

  $("btnAccrue").classList.toggle("hidden", !isOnReality() || Boolean(readOnlyShare));

  if (activeChartView === "cashflow") {
    renderCashflowBarChart(baseProj);
  } else {
    renderChart(baseProj, compareProj);
  }
  renderDonutAndMonthlyFlow(baseProj);
  renderMilestones(baseProj);
  renderAssets();
  renderLiabilities();
  renderCashflows();
  renderAiTab();
}

function renderPlanBar() {
  if (readOnlyShare) return;
  const tabsEl = $("planTabs");
  const toolsEl = $("planTools");
  tabsEl.innerHTML =
    plans
      .map((p) => {
        const active = p.id === activePlanId;
        return `<button class="plan-pill ${active ? "active" : ""} ${p.is_reality ? "reality" : "sim"}" data-switch-plan="${p.id}">
          ${p.is_reality ? "🏠" : "🔮"} ${escapeHtml(p.plan_label)}
        </button>`;
      })
      .join("") + `<button class="plan-pill add-plan" id="btnNewPlan">+ 从现实新建推演</button>`;

  tabsEl.querySelectorAll("[data-switch-plan]").forEach((btn) => {
    btn.onclick = () => switchPlan(btn.dataset.switchPlan);
  });
  $("btnNewPlan").onclick = createNewPlanFromReality;

  if (isOnReality()) {
    toolsEl.innerHTML = `<span>🤖 MCP / 豆包 / Gemini 仅读写此现实账本</span>`;
  } else {
    toolsEl.innerHTML = `
      <button class="btn btn-xs btn-cream" id="btnRenamePlan">✏️ 改名</button>
      <button class="btn btn-xs btn-sky" id="btnSyncPlan" title="丢弃本推演修改，重新复制最新现实账本">🔄 从现实重置</button>
      <button class="btn btn-xs btn-peach" id="btnDelPlan">🗑 删除</button>
    `;
    $("btnRenamePlan").onclick = renameActivePlan;
    $("btnSyncPlan").onclick = syncActivePlanFromReality;
    $("btnDelPlan").onclick = deleteActivePlan;
  }
}

async function switchPlan(planId) {
  if (planId === activePlanId) return;
  activeScenario = "base";
  $("scenarioBar").querySelectorAll(".chip").forEach((b) => b.classList.toggle("active", b.dataset.sc === "base"));

  if (currentUser) {
    try {
      const res = await apiFetch(`/api/state?plan_id=${encodeURIComponent(planId)}`);
      appState = res.data;
      realityState = res.realityState || null;
      plans = res.plans || plans;
      activePlanId = res.activePlanId;
      renderAll();
    } catch (err) {
      showToast(`❌ 切换失败：${err.message}`);
    }
  } else {
    localPlansStore[activePlanId] = structuredClone(appState);
    activePlanId = planId;
    appState = structuredClone(localPlansStore[planId]);
    const realPlan = plans.find((p) => p.is_reality);
    realityState = planId === realPlan.id ? null : structuredClone(localPlansStore[realPlan.id]);
    renderAll();
  }
}

async function createNewPlanFromReality() {
  const simCount = plans.filter((p) => !p.is_reality).length;
  const label = prompt("给新推演起个名字（留空默认「推演 " + (simCount + 1) + "」）：", `推演 ${simCount + 1}`);
  if (label === null) return;
  const finalLabel = label.trim() || `推演 ${simCount + 1}`;

  if (currentUser) {
    try {
      const res = await apiFetch("/api/plans", { method: "POST", body: JSON.stringify({ plan_label: finalLabel }) });
      const newId = res.data.id;
      const fresh = await apiFetch(`/api/state?plan_id=${encodeURIComponent(newId)}`);
      appState = fresh.data;
      realityState = fresh.realityState || null;
      plans = fresh.plans;
      activePlanId = fresh.activePlanId;
      renderAll();
      showToast(`🔮 已从现实账本复制生成「${finalLabel}」`);
    } catch (err) {
      showToast(`❌ ${err.message}`);
    }
  } else {
    localPlansStore[activePlanId] = structuredClone(appState);
    const realPlan = plans.find((p) => p.is_reality);
    const cloned = structuredClone(localPlansStore[realPlan.id]);
    const newId = `local_plan_${Date.now()}`;
    cloned.household.id = newId;
    cloned.household.is_reality = false;
    cloned.household.plan_label = finalLabel;
    localPlansStore[newId] = cloned;
    plans.push({ id: newId, plan_label: finalLabel, is_reality: false });
    activePlanId = newId;
    appState = structuredClone(cloned);
    realityState = structuredClone(localPlansStore[realPlan.id]);
    renderAll();
    showToast(`🔮 已在演示模式复制出「${finalLabel}」（登录可云端保存）`);
  }
}

async function renameActivePlan() {
  const cur = appState.household.plan_label || "推演方案";
  const next = prompt("输入新的推演方案名称：", cur);
  if (!next || !next.trim()) return;
  if (currentUser) {
    try {
      await apiFetch(`/api/plans/${encodeURIComponent(activePlanId)}`, { method: "PATCH", body: JSON.stringify({ plan_label: next.trim() }) });
      appState.household.plan_label = next.trim();
      const p = plans.find((x) => x.id === activePlanId);
      if (p) p.plan_label = next.trim();
      renderAll();
      showToast("✅ 已重命名");
    } catch (err) {
      showToast(`❌ ${err.message}`);
    }
  } else {
    appState.household.plan_label = next.trim();
    const p = plans.find((x) => x.id === activePlanId);
    if (p) p.plan_label = next.trim();
    localPlansStore[activePlanId] = structuredClone(appState);
    renderAll();
  }
}

async function syncActivePlanFromReality() {
  if (!confirm("确定用最新的「现实账本」覆盖当前推演方案的数据吗？")) return;
  if (currentUser) {
    try {
      await apiFetch(`/api/plans/${encodeURIComponent(activePlanId)}/sync`, { method: "POST" });
      const fresh = await apiFetch(`/api/state?plan_id=${encodeURIComponent(activePlanId)}`);
      appState = fresh.data;
      realityState = fresh.realityState || null;
      renderAll();
      showToast("🔄 已重新从现实账本同步最新值");
    } catch (err) {
      showToast(`❌ ${err.message}`);
    }
  } else {
    const realPlan = plans.find((p) => p.is_reality);
    const label = appState.household.plan_label;
    appState = structuredClone(localPlansStore[realPlan.id]);
    appState.household.id = activePlanId;
    appState.household.is_reality = false;
    appState.household.plan_label = label;
    localPlansStore[activePlanId] = structuredClone(appState);
    renderAll();
    showToast("🔄 已重置为现实账本数据");
  }
}

async function deleteActivePlan() {
  if (!confirm(`确定删除推演方案「${appState.household.plan_label}」吗？`)) return;
  const realPlan = plans.find((p) => p.is_reality);
  if (currentUser) {
    try {
      await apiFetch(`/api/plans/${encodeURIComponent(activePlanId)}`, { method: "DELETE" });
      activePlanId = realPlan.id;
      const fresh = await apiFetch(`/api/state?plan_id=${encodeURIComponent(activePlanId)}`);
      appState = fresh.data;
      realityState = null;
      plans = fresh.plans;
      renderAll();
      showToast("🗑 已删除推演方案，返回现实账本");
    } catch (err) {
      showToast(`❌ ${err.message}`);
    }
  } else {
    delete localPlansStore[activePlanId];
    plans = plans.filter((p) => p.id !== activePlanId);
    activePlanId = realPlan.id;
    appState = structuredClone(localPlansStore[realPlan.id]);
    realityState = null;
    renderAll();
    showToast("🗑 已删除推演方案");
  }
}

function renderChart(baseProj, compareProj) {
  const svg = $("projectionSvg");
  const W = 920, H = 340;
  const pad = { top: 24, right: 26, bottom: 38, left: 76 };
  const innerW = W - pad.left - pad.right;
  const innerH = H - pad.top - pad.bottom;

  $("chartLegend").innerHTML = `
    <span><i class="dot dot-assets"></i> 金融总资产（存款/投资）</span>
    <span><i class="dot dot-liab"></i> 剩余负债</span>
    <span><i class="dot dot-net"></i> 金融净资产（存款−负债）</span>
    ${compareProj ? `<span><i class="dot dot-compare"></i> ${activeScenario === "base" && !isOnReality() ? "现实账本净资产（虚线）" : "假设方案净资产（虚线）"}</span>` : ""}
  `;

  const pts = baseProj.timeline;
  const cPts = compareProj ? compareProj.timeline : [];
  if (!pts.length) { svg.innerHTML = ""; return; }

  const allVals = [0, ...pts.flatMap((p) => [p.totalAssets, p.netWorth, p.totalLiabilities]), ...cPts.map((p) => p.netWorth)];
  const minVal = Math.min(0, ...allVals);
  const maxVal = Math.max(100000, ...allVals) * 1.08;

  const xOf = (i) => pad.left + (pts.length === 1 ? innerW / 2 : (i / (pts.length - 1)) * innerW);
  const yOf = (v) => pad.top + innerH - ((v - minVal) / (maxVal - minVal || 1)) * innerH;
  const toPath = (arr, fn) => arr.map((p, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yOf(fn(p)).toFixed(1)}`).join(" ");

  const zeroY = yOf(0);
  const assetsArea = `${toPath(pts, (p) => p.totalAssets)} L${xOf(pts.length - 1).toFixed(1)},${zeroY.toFixed(1)} L${xOf(0).toFixed(1)},${zeroY.toFixed(1)} Z`;

  let grid = "";
  for (let i = 0; i <= 4; i++) {
    const v = minVal + ((maxVal - minVal) * i) / 4;
    const y = yOf(v);
    grid += `<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="#eadfce" stroke-dasharray="4 4" stroke-width="1.2"/>`;
    grid += `<text x="${pad.left - 8}" y="${y + 4}" text-anchor="end" font-size="11.5" fill="#847266" font-weight="700">${fmtMoney(v)}</text>`;
  }

  // 清晰标出 ¥0 零轴线（金融净值正负分界线）
  const zeroLine = `<line x1="${pad.left}" y1="${zeroY}" x2="${W - pad.right}" y2="${zeroY}" stroke="#4a3b32" stroke-width="1.8" stroke-opacity="0.45"/>
    <text x="${W - pad.right - 2}" y="${zeroY - 5}" text-anchor="end" font-size="11" fill="#847266" font-weight="800">¥0 零轴</text>`;

  let xLabels = "";
  const step = Math.max(1, Math.ceil(pts.length / 8));
  pts.forEach((p, i) => {
    if (i % step === 0 || i === pts.length - 1) {
      xLabels += `<text x="${xOf(i)}" y="${H - 11}" text-anchor="middle" font-size="11.5" fill="#847266" font-weight="700">${p.year}(${p.age}岁)</text>`;
    }
  });

  let dots = "";
  pts.forEach((p, i) => {
    if (p.events?.length) dots += `<circle cx="${xOf(i)}" cy="${yOf(p.totalAssets)}" r="5.5" fill="#eadcf8" stroke="#4a3b32" stroke-width="2"/>`;
    if (baseProj.summary.netPositiveYear && p.year === baseProj.summary.netPositiveYear && baseProj.summary.initNetWorth < 0) {
      dots += `<circle cx="${xOf(i)}" cy="${yOf(p.netWorth)}" r="6" fill="#ffe8a3" stroke="#4a3b32" stroke-width="2.2"/>`;
    }
  });

  svg.innerHTML = `
    <defs><linearGradient id="assetGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#f4b942" stop-opacity="0.32"/><stop offset="100%" stop-color="#f4b942" stop-opacity="0.02"/></linearGradient></defs>
    ${grid}
    ${zeroLine}
    <path d="${assetsArea}" fill="url(#assetGrad)"/>
    <path d="${toPath(pts, (p) => p.totalAssets)}" fill="none" stroke="#e6a229" stroke-width="3.2" stroke-linecap="round"/>
    <path d="${toPath(pts, (p) => p.totalLiabilities)}" fill="none" stroke="#e76f51" stroke-width="2.6" stroke-linecap="round"/>
    <path d="${toPath(pts, (p) => p.netWorth)}" fill="none" stroke="#4c9a6e" stroke-width="3.4" stroke-linecap="round"/>
    ${compareProj ? `<path d="${toPath(cPts, (p) => p.netWorth)}" fill="none" stroke="#6b7fd7" stroke-width="2.8" stroke-dasharray="7 5" stroke-linecap="round"/>` : ""}
    ${dots}
    <line id="hoverGuide" x1="0" y1="${pad.top}" x2="0" y2="${H - pad.bottom}" stroke="#4a3b32" stroke-width="1.2" stroke-dasharray="3 3" opacity="0"/>
    ${xLabels}
  `;

  const tooltip = $("chartTooltip");
  const guide = svg.querySelector("#hoverGuide");
  svg.onmousemove = (e) => {
    const rect = svg.getBoundingClientRect();
    const relX = ((e.clientX - rect.left) / rect.width) * W;
    const idx = Math.round(Math.max(0, Math.min(1, (relX - pad.left) / innerW)) * (pts.length - 1));
    const p = pts[idx];
    const cp = cPts[idx];
    if (!p) return;
    const gx = xOf(idx);
    guide.setAttribute("x1", gx);
    guide.setAttribute("x2", gx);
    guide.setAttribute("opacity", "0.6");
    const evText = p.events?.length ? `<div style="margin-top:3px;color:#ffe8a3;">📌 ${p.events.map((ev) => `${ev.name} ${ev.direction === "income" ? "+" : "-"}${fmtMoney(ev.amount)}`).join(" / ")}</div>` : "";
    tooltip.innerHTML = `
      <div style="font-weight:800;margin-bottom:3px;">${p.year} 年 · ${p.age} 岁</div>
      <div>💰 金融总资产：<strong>${fmtMoney(p.totalAssets)}</strong></div>
      <div>🏠 剩余负债：${fmtMoney(p.totalLiabilities)}</div>
      <div>🌿 金融净资产：<strong>${fmtMoney(p.netWorth)}</strong></div>
      <div>✨ 年被动收益：${fmtMoney(p.yearPassiveIncome)}</div>
      ${cp ? `<div style="color:#b8c7ff;margin-top:2px;">🔮 对比净资产：<strong>${fmtMoney(cp.netWorth)}</strong></div>` : ""}
      ${evText}
    `;
    tooltip.classList.remove("hidden");
    const leftPct = (gx / W) * 100;
    tooltip.style.left = leftPct > 65 ? `${leftPct - 28}%` : `${leftPct + 3}%`;
    tooltip.style.top = "12px";
  };
  svg.onmouseleave = () => { guide.setAttribute("opacity", "0"); tooltip.classList.add("hidden"); };
}

/** 视图 2：逐年收支现金流柱状图（收入 vs 支出含月供与一次性大额支付） */
function renderCashflowBarChart(baseProj) {
  const svg = $("projectionSvg");
  const W = 920, H = 340;
  const pad = { top: 24, right: 26, bottom: 38, left: 76 };
  const innerW = W - pad.left - pad.right;
  const innerH = H - pad.top - pad.bottom;

  $("chartLegend").innerHTML = `
    <span><i class="dot dot-net"></i> 年总收入（含工资/奖金）</span>
    <span><i class="dot dot-liab"></i> 年总支出（含月供与一次性大额支付）</span>
    <span><i class="dot dot-assets"></i> 年被动投资收益</span>
  `;

  const pts = baseProj.timeline;
  if (!pts.length) { svg.innerHTML = ""; return; }

  const maxVal = Math.max(100000, ...pts.flatMap((p) => [p.yearIncome, p.yearExpense])) * 1.12;
  const yOf = (v) => pad.top + innerH - (v / (maxVal || 1)) * innerH;
  const slotW = innerW / pts.length;
  const barW = Math.max(4, Math.min(16, slotW * 0.36));

  let grid = "";
  for (let i = 0; i <= 4; i++) {
    const v = (maxVal * i) / 4;
    const y = yOf(v);
    grid += `<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="#eadfce" stroke-dasharray="4 4" stroke-width="1.2"/>`;
    grid += `<text x="${pad.left - 8}" y="${y + 4}" text-anchor="end" font-size="11.5" fill="#847266" font-weight="700">${fmtMoney(v)}</text>`;
  }

  let bars = "";
  let xLabels = "";
  const step = Math.max(1, Math.ceil(pts.length / 8));
  pts.forEach((p, i) => {
    const cx = pad.left + slotW * (i + 0.5);
    const incY = yOf(p.yearIncome);
    const expY = yOf(p.yearExpense);
    const baseY = pad.top + innerH;
    bars += `<rect x="${(cx - barW - 1).toFixed(1)}" y="${incY.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, baseY - incY).toFixed(1)}" rx="3" fill="#74c69d" stroke="#4a3b32" stroke-width="1.2"/>`;
    bars += `<rect x="${(cx + 1).toFixed(1)}" y="${expY.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, baseY - expY).toFixed(1)}" rx="3" fill="#f29479" stroke="#4a3b32" stroke-width="1.2"/>`;
    if (p.events?.length) {
      bars += `<circle cx="${cx.toFixed(1)}" cy="${Math.min(incY, expY) - 8}" r="4.5" fill="#eadcf8" stroke="#4a3b32" stroke-width="1.5"/>`;
    }
    if (i % step === 0 || i === pts.length - 1) {
      xLabels += `<text x="${cx}" y="${H - 11}" text-anchor="middle" font-size="11.5" fill="#847266" font-weight="700">${p.year}(${p.age}岁)</text>`;
    }
  });

  svg.innerHTML = `${grid}${bars}<line id="hoverGuide" x1="0" y1="${pad.top}" x2="0" y2="${H - pad.bottom}" stroke="#4a3b32" stroke-width="1.2" stroke-dasharray="3 3" opacity="0"/>${xLabels}`;

  const tooltip = $("chartTooltip");
  const guide = svg.querySelector("#hoverGuide");
  svg.onmousemove = (e) => {
    const rect = svg.getBoundingClientRect();
    const relX = ((e.clientX - rect.left) / rect.width) * W;
    const idx = Math.max(0, Math.min(pts.length - 1, Math.floor((relX - pad.left) / slotW)));
    const p = pts[idx];
    if (!p) return;
    const cx = pad.left + slotW * (idx + 0.5);
    guide.setAttribute("x1", cx);
    guide.setAttribute("x2", cx);
    guide.setAttribute("opacity", "0.55");
    const evText = p.events?.length ? `<div style="margin-top:3px;color:#ffe8a3;">📌 ${p.events.map((ev) => `${ev.name} ${ev.direction === "income" ? "+" : "-"}${fmtMoney(ev.amount)}`).join(" / ")}</div>` : "";
    tooltip.innerHTML = `
      <div style="font-weight:800;margin-bottom:3px;">${p.year} 年 · ${p.age} 岁收支</div>
      <div>💚 年总收入：<strong>${fmtMoney(p.yearIncome)}</strong></div>
      <div>🧡 年总支出：<strong>${fmtMoney(p.yearExpense)}</strong>（含月供 ${fmtMoney(p.yearDebtPayment)}）</div>
      <div>${p.yearSurplus >= 0 ? "🎉 当年净结余" : "🚨 当年净赤字"}：<strong>${p.yearSurplus >= 0 ? "+" : ""}${fmtMoney(p.yearSurplus)}</strong></div>
      <div>✨ 年被动投资收益：${fmtMoney(p.yearPassiveIncome)}</div>
      ${evText}
    `;
    tooltip.classList.remove("hidden");
    const leftPct = (cx / W) * 100;
    tooltip.style.left = leftPct > 65 ? `${leftPct - 28}%` : `${leftPct + 3}%`;
    tooltip.style.top = "12px";
  };
  svg.onmouseleave = () => { guide.setAttribute("opacity", "0"); tooltip.classList.add("hidden"); };
}

/** 视图 3：当前金融存款结构环形图 & 月度现金流拆解条 */
function renderDonutAndMonthlyFlow(baseProj) {
  const s = baseProj.summary;
  $("weightedReturnTag").textContent = `综合年化 ${s.weightedReturnPct}%`;

  const svg = $("donutSvg");
  const legend = $("donutLegend");
  const items = s.assetBreakdown || [];

  if (!items.length || s.initTotalAssets <= 0) {
    svg.innerHTML = `<circle cx="90" cy="90" r="62" fill="none" stroke="#eadfce" stroke-width="24"/><text x="90" y="95" text-anchor="middle" font-size="13" fill="#847266" font-weight="700">暂无存款</text>`;
    legend.innerHTML = `<div style="font-size:12.5px;color:#847266;">请先在下方录入活期、定存或基金资产</div>`;
  } else {
    const r = 62;
    const C = 2 * Math.PI * r;
    let offset = 0;
    const rings = items
      .map((it) => {
        const len = (it.amount / s.initTotalAssets) * C;
        const el = `<circle cx="90" cy="90" r="${r}" fill="none" stroke="${it.color}" stroke-width="24" stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 90 90)"/>`;
        offset += len;
        return el;
      })
      .join("");
    svg.innerHTML = `
      ${rings}
      <circle cx="90" cy="90" r="48" fill="#fffdf9" stroke="#4a3b32" stroke-width="2"/>
      <circle cx="90" cy="90" r="74" fill="none" stroke="#4a3b32" stroke-width="2"/>
      <text x="90" y="84" text-anchor="middle" font-size="11.5" fill="#847266" font-weight="700">金融总资产</text>
      <text x="90" y="106" text-anchor="middle" font-size="17" fill="#4a3b32" font-weight="900">${fmtMoney(s.initTotalAssets)}</text>
    `;
    legend.innerHTML = items
      .map(
        (it) => `<div class="donut-item">
          <span class="donut-left"><i class="donut-swatch" style="background:${it.color}"></i>${it.emoji} ${escapeHtml(it.label)}</span>
          <span>${fmtMoney(it.amount)} <small style="color:#847266;">(${it.pct}%)</small></span>
        </div>`
      )
      .join("");
  }

  // 月度现金流拆解
  const inc = Math.max(0, s.initMonthlyIncome || 0);
  const debt = Math.max(0, s.initMonthlyDebt || 0);
  const exp = Math.max(0, s.initMonthlyExpense || 0);
  const surplus = inc - debt - exp;
  const saveRate = inc > 0 ? Math.round((surplus / inc) * 100) : 0;

  const rateTag = $("savingRateTag");
  rateTag.textContent = surplus >= 0 ? `月储蓄率 ${saveRate}%` : `月缺口 ${fmtMoney(-surplus)}`;
  rateTag.className = `mini-tag ${surplus >= 0 ? "auto" : "debt"}`;

  const totalBase = Math.max(1, inc, debt + exp);
  const debtPct = Math.min(100, (debt / totalBase) * 100);
  const expPct = Math.min(100 - debtPct, (exp / totalBase) * 100);
  const surPct = surplus > 0 ? Math.max(0, 100 - debtPct - expPct) : 0;

  $("monthlyFlowViz").innerHTML = `
    <div class="flow-bar-track" title="房贷车贷月供 / 日常年付摊销开销 / 月结余">
      <div class="flow-seg" style="width:${debtPct.toFixed(1)}%;background:#f29479;"></div>
      <div class="flow-seg" style="width:${expPct.toFixed(1)}%;background:#ffe07d;"></div>
      <div class="flow-seg" style="width:${surPct.toFixed(1)}%;background:#74c69d;"></div>
    </div>
    <div class="flow-rows">
      <div class="flow-row"><span>💰 折合月均总收入</span><strong style="color:#4c9a6e;">+${fmtMoney(inc)}</strong></div>
      <div class="flow-row"><span>🏠 每月房贷 / 车贷月供</span><strong style="color:#e26d5a;">-${fmtMoney(debt)}</strong></div>
      <div class="flow-row"><span>🛍️ 月均生活 / 养娃 / 保险开销</span><strong style="color:#b87d2e;">-${fmtMoney(exp)}</strong></div>
      <div class="flow-row" style="background:${surplus >= 0 ? "#e1f4e7" : "#ffd8d4"};border-color:#4a3b32;">
        <span>${surplus >= 0 ? "🌱 每月可攒下（净结余）" : "🚨 每月现金流缺口"}</span>
        <strong>${surplus >= 0 ? "+" : ""}${fmtMoney(surplus)}/月</strong>
      </div>
    </div>
  `;
}

function renderMilestones(proj) {
  const tags = [];
  for (const m of proj.milestones || []) {
    tags.push(`<span class="milestone-tag ${m.type}">${m.emoji} ${m.year}年(${m.age}岁)：${escapeHtml(m.label)}</span>`);
  }
  for (const cf of appState.cashflows || []) {
    if (cf.frequency === "once") {
      tags.push(`<span class="milestone-tag event">🎯 ${escapeHtml(cf.trigger_ym || cf.start_year)}：${escapeHtml(cf.name)} (${cf.direction === "income" ? "+" : "-"}${fmtMoney(cf.amount)})</span>`);
    }
  }
  $("milestonesWrap").innerHTML = tags.join("");
}

/* ---------------- 极简卡片 + 内联快捷改金额 ---------------- */

function renderAssets() {
  const list = appState.assets || [];
  $("cntAssets").textContent = list.length;
  $("assetsList").innerHTML = list
    .map((a) => {
      const meta = ASSET_CATEGORIES[a.category] || ASSET_CATEGORIES.other;
      const wanVal = (Number(a.balance || 0) / 10000).toFixed(2).replace(/\.00$/, "");
      return `
      <div class="item-card">
        <div class="item-top">
          <span class="item-name">${meta.emoji} ${escapeHtml(a.name)}</span>
          <span class="mini-tag auto">年化 ${a.annual_return_rate}%</span>
        </div>
        <div class="inline-money-row">
          ${
            readOnlyShare
              ? `<strong style="font-size:20px;">${fmtMoney(a.balance)}</strong>`
              : `<div class="inline-input-wrap">
                  <input class="inline-num" type="number" step="0.5" min="0" data-inline-asset="${a.id}" value="${wanVal}" title="输入万元数，回车或点空白处自动保存"/>
                  <span class="inline-unit">万元</span>
                </div>
                <div class="quick-step-btns">
                  <button class="btn btn-xs" data-step-asset="${a.id}" data-delta="-10000">-1万</button>
                  <button class="btn btn-xs btn-matcha" data-step-asset="${a.id}" data-delta="10000">+1万</button>
                </div>`
          }
        </div>
        <div class="tag-row">
          <span class="mini-tag">${Number(a.monthly_delta) >= 0 ? "+" : ""}${fmtMoney(a.monthly_delta)}/月</span>
          ${Number(a.is_liquid) === 0 ? `<span class="mini-tag">不动产</span>` : `<span class="mini-tag">${Number(a.auto_accrue) === 1 ? "🔄 自动增长" : "手动"}</span>`}
        </div>
        ${
          !readOnlyShare
            ? `<div class="card-foot">
                <span class="item-note">${escapeHtml(a.note || "")}</span>
                <div class="card-foot-btns">
                  <button class="btn btn-xs btn-cream" data-edit-asset="${a.id}">⚙️ 规则</button>
                  <button class="btn btn-xs" data-del-asset="${a.id}">×</button>
                </div>
              </div>`
            : ""
        }
      </div>`;
    })
    .join("");

  $("assetsList").querySelectorAll("[data-inline-asset]").forEach((inp) => {
    const commit = () => {
      const item = list.find((x) => x.id === inp.dataset.inlineAsset);
      const nextVal = Math.max(0, Math.round(Number(inp.value || 0) * 10000));
      if (item && Math.abs(nextVal - Number(item.balance)) >= 1) {
        quickPatch("assets", item.id, { balance: nextVal });
      }
    };
    inp.onblur = commit;
    inp.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); inp.blur(); } };
  });
  $("assetsList").querySelectorAll("[data-step-asset]").forEach((btn) => {
    btn.onclick = () => {
      const item = list.find((x) => x.id === btn.dataset.stepAsset);
      if (!item) return;
      const nextVal = Math.max(0, Number(item.balance) + Number(btn.dataset.delta));
      quickPatch("assets", item.id, { balance: nextVal });
    };
  });
  $("assetsList").querySelectorAll("[data-edit-asset]").forEach((btn) => {
    btn.onclick = () => openAssetModal(list.find((x) => x.id === btn.dataset.editAsset));
  });
  $("assetsList").querySelectorAll("[data-del-asset]").forEach((btn) => {
    btn.onclick = () => deleteItem("assets", btn.dataset.delAsset);
  });
}

function renderLiabilities() {
  const list = appState.liabilities || [];
  $("cntLiab").textContent = list.length;
  $("liabilitiesList").innerHTML = list
    .map((l) => {
      const meta = LIABILITY_CATEGORIES[l.category] || LIABILITY_CATEGORIES.other;
      const step = calcMonthlyLoanStep(l.balance, l.annual_rate, l.remaining_months, l.repayment_method);
      const wanVal = (Number(l.balance || 0) / 10000).toFixed(2).replace(/\.00$/, "");
      return `
      <div class="item-card">
        <div class="item-top">
          <span class="item-name">${meta.emoji} ${escapeHtml(l.name)}</span>
          <span class="mini-tag debt">月供 ${fmtMoney(step.payment)}</span>
        </div>
        <div class="inline-money-row">
          ${
            readOnlyShare
              ? `<strong style="font-size:20px;color:#e26d5a;">-${fmtMoney(l.balance)}</strong>`
              : `<div class="inline-input-wrap">
                  <input class="inline-num expense" type="number" step="1" min="0" data-inline-liab="${l.id}" value="${wanVal}"/>
                  <span class="inline-unit">万元</span>
                </div>
                <div class="quick-step-btns">
                  <button class="btn btn-xs btn-matcha" data-step-liab="${l.id}" data-delta="-50000">-5万</button>
                  <button class="btn btn-xs" data-step-liab="${l.id}" data-delta="50000">+5万</button>
                </div>`
          }
        </div>
        <div class="tag-row">
          <span class="mini-tag">利率 ${l.annual_rate}%</span>
          <span class="mini-tag">剩 ${l.remaining_months} 期</span>
        </div>
        ${
          !readOnlyShare
            ? `<div class="card-foot">
                <span class="item-note">${escapeHtml(l.note || "")}</span>
                <div class="card-foot-btns">
                  <button class="btn btn-xs btn-peach" data-edit-liab="${l.id}">⚙️ 规则</button>
                  <button class="btn btn-xs" data-del-liab="${l.id}">×</button>
                </div>
              </div>`
            : ""
        }
      </div>`;
    })
    .join("");

  $("liabilitiesList").querySelectorAll("[data-inline-liab]").forEach((inp) => {
    const commit = () => {
      const item = list.find((x) => x.id === inp.dataset.inlineLiab);
      const nextVal = Math.max(0, Math.round(Number(inp.value || 0) * 10000));
      if (item && Math.abs(nextVal - Number(item.balance)) >= 1) {
        quickPatch("liabilities", item.id, { balance: nextVal });
      }
    };
    inp.onblur = commit;
    inp.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); inp.blur(); } };
  });
  $("liabilitiesList").querySelectorAll("[data-step-liab]").forEach((btn) => {
    btn.onclick = () => {
      const item = list.find((x) => x.id === btn.dataset.stepLiab);
      if (!item) return;
      quickPatch("liabilities", item.id, { balance: Math.max(0, Number(item.balance) + Number(btn.dataset.delta)) });
    };
  });
  $("liabilitiesList").querySelectorAll("[data-edit-liab]").forEach((btn) => {
    btn.onclick = () => openLiabModal(list.find((x) => x.id === btn.dataset.editLiab));
  });
  $("liabilitiesList").querySelectorAll("[data-del-liab]").forEach((btn) => {
    btn.onclick = () => deleteItem("liabilities", btn.dataset.delLiab);
  });
}

function renderCashflows() {
  const list = appState.cashflows || [];
  $("cntCf").textContent = list.length;
  $("cashflowsList").innerHTML = list
    .map((c) => {
      const freqLabel = CASHFLOW_FREQUENCIES[c.frequency] || c.frequency;
      const stepAmt = c.frequency === "monthly" ? 1000 : 10000;
      const stepTxt = c.frequency === "monthly" ? "1千" : "1万";
      return `
      <div class="item-card">
        <div class="item-top">
          <span class="item-name">${c.direction === "income" ? "💰" : c.category === "prepay_mortgage" ? "🏦" : "🛍️"} ${escapeHtml(c.name)}</span>
          <span class="mini-tag ${c.frequency === "once" ? "once" : ""}">${freqLabel}</span>
        </div>
        <div class="inline-money-row">
          ${
            readOnlyShare
              ? `<strong style="font-size:20px;">${c.direction === "income" ? "+" : "-"}${fmtMoney(c.amount)}</strong>`
              : `<div class="inline-input-wrap">
                  <input class="inline-num ${c.direction}" type="number" step="500" min="0" data-inline-cf="${c.id}" value="${Math.round(Number(c.amount || 0))}"/>
                  <span class="inline-unit">元</span>
                </div>
                <div class="quick-step-btns">
                  <button class="btn btn-xs" data-step-cf="${c.id}" data-delta="${-stepAmt}">-${stepTxt}</button>
                  <button class="btn btn-xs btn-sky" data-step-cf="${c.id}" data-delta="${stepAmt}">+${stepTxt}</button>
                </div>`
          }
        </div>
        <div class="tag-row">
          <span class="mini-tag">${c.frequency === "once" ? escapeHtml(c.trigger_ym || c.start_year) : `${c.start_year}~${c.end_year || "长期"}`}</span>
          ${Number(c.is_flexible) === 1 ? `<span class="mini-tag flex">🎈 机动项</span>` : ""}
        </div>
        ${
          !readOnlyShare
            ? `<div class="card-foot">
                <span class="item-note">${escapeHtml(c.note || "")}</span>
                <div class="card-foot-btns">
                  <button class="btn btn-xs btn-sky" data-edit-cf="${c.id}">⚙️ 规则</button>
                  <button class="btn btn-xs" data-del-cf="${c.id}">×</button>
                </div>
              </div>`
            : ""
        }
      </div>`;
    })
    .join("");

  $("cashflowsList").querySelectorAll("[data-inline-cf]").forEach((inp) => {
    const commit = () => {
      const item = list.find((x) => x.id === inp.dataset.inlineCf);
      const nextVal = Math.max(0, Math.round(Number(inp.value || 0)));
      if (item && Math.abs(nextVal - Number(item.amount)) >= 1) {
        quickPatch("cashflows", item.id, { amount: nextVal });
      }
    };
    inp.onblur = commit;
    inp.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); inp.blur(); } };
  });
  $("cashflowsList").querySelectorAll("[data-step-cf]").forEach((btn) => {
    btn.onclick = () => {
      const item = list.find((x) => x.id === btn.dataset.stepCf);
      if (!item) return;
      quickPatch("cashflows", item.id, { amount: Math.max(0, Number(item.amount) + Number(btn.dataset.delta)) });
    };
  });
  $("cashflowsList").querySelectorAll("[data-edit-cf]").forEach((btn) => {
    btn.onclick = () => openCfModal(list.find((x) => x.id === btn.dataset.editCf));
  });
  $("cashflowsList").querySelectorAll("[data-del-cf]").forEach((btn) => {
    btn.onclick = () => deleteItem("cashflows", btn.dataset.delCf);
  });
}

function renderAiTab() {
  const tokenBox = $("aiTokenCard");
  if (currentUser) {
    tokenBox.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <div>
          <strong style="font-size:14.5px;">🔑 我的家庭专属 AI 密钥（仅操作「${escapeHtml(appState.household.name)}」）</strong>
          <div style="font-size:12.5px;color:#5c4b40;margin-top:3px;">当前密钥预览：<code>${escapeHtml(currentUser.ai_token_preview || "未生成")}</code>（数据库仅存密文哈希，安全隔离）</div>
        </div>
        <button class="btn btn-sm btn-matcha" id="btnRotateToken">🔄 生成 / 重置专属密钥</button>
      </div>
    `;
    $("btnRotateToken").onclick = async () => {
      if (!confirm("重置后旧的 AI 密钥将立即失效，确定生成新的专属密钥吗？")) return;
      try {
        const res = await apiFetch("/api/auth/rotate-ai-token", { method: "POST" });
        currentUser.ai_token_preview = res.data.ai_token_preview;
        renderAiTab();
        openModal(
          "🎉 你的新家庭 AI 密钥（仅展示这一次）",
          `<p style="font-size:13px;color:#847266;margin-top:0;">请复制保存，填入豆包/扣子插件、Gemini Actions 或 MCP 客户端的 Bearer Token 即可远程对话改余额：</p>
           <div class="code-line">${escapeHtml(res.data.ai_token_once)}</div>
           <div class="form-actions"><button class="btn btn-matcha" id="btnCopyNewTok">📋 一键复制</button></div>`
        );
        $("btnCopyNewTok").onclick = async () => {
          await navigator.clipboard.writeText(res.data.ai_token_once);
          showToast("📋 已复制专属 AI 密钥");
        };
      } catch (err) {
        showToast(`❌ ${err.message}`);
      }
    };
  } else {
    tokenBox.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <div>
          <strong style="font-size:14px;">🤖 想让豆包 / Gemini 远程帮你对话改余额？</strong>
          <div style="font-size:12.5px;color:#5c4b40;margin-top:2px;">注册并登录你的小家账号后，即可获得专属 AI 密钥，与公共数据完全隔离。</div>
        </div>
        <button class="btn btn-sm btn-matcha" id="btnLoginFromAi">去登录 / 注册</button>
      </div>
    `;
    $("btnLoginFromAi").onclick = () => openAuthModal("register");
  }

  const logs = appState.logs || [];
  $("cntLogs").textContent = logs.length;
  $("logsList").innerHTML = logs.length
    ? logs
        .map(
          (g) => `<div class="log-row"><div><strong>${escapeHtml(g.target_name)}</strong>：${g.old_value !== null ? fmtMoney(g.old_value) : "-"} → <strong>${fmtMoney(g.new_value)}</strong> <span class="mini-tag">${escapeHtml(g.source)}</span></div><span style="color:#847266;">${new Date(g.created_at).toLocaleString()}</span></div>`
        )
        .join("")
    : `<div class="log-row">暂无云端变更记录</div>`;
}

async function quickPatch(kind, id, patch) {
  const arr = appState[kind];
  const idx = arr.findIndex((x) => x.id === id);
  if (idx >= 0) arr[idx] = { ...arr[idx], ...patch };
  renderAll();

  if (currentUser) {
    try {
      await apiFetch(`/api/${kind}/${encodeURIComponent(id)}${planQuery()}`, { method: "PATCH", body: JSON.stringify({ ...patch, plan_id: activePlanId }) });
      showToast("✅ 已实时保存");
    } catch (err) {
      showToast(`❌ 保存失败：${err.message}`);
    }
  } else {
    if (localPlansStore) localPlansStore[activePlanId] = structuredClone(appState);
    showToast("✨ 已即时更新（登录账号即可永久保存）");
  }
}

/* ---------------- 新人 3 步趣味引导向导 ---------------- */

function openWizardModal(step = 1, draft = null) {
  const hh = appState?.household || {};
  const d = draft || pendingWizardData || {
    household_name: hh.name === "小满一家" && !currentUser ? "我的温馨小家" : hh.name || "我的温馨小家",
    current_age: hh.current_age || 32,
    retire_age: hh.retire_age || 55,
    liquid_wan: 50,
    property_wan: 260,
    mortgage_wan: 110,
    monthly_income: 32000,
    monthly_expense: 11000,
  };
  pendingWizardData = d;

  const dots = `<div class="wizard-steps"><span class="w-dot ${step >= 1 ? "done" : ""}"></span><span class="w-dot ${step >= 2 ? "done" : ""}"></span><span class="w-dot ${step >= 3 ? "done" : ""}"></span></div>`;

  if (step === 1) {
    openModal(
      "✨ 新手引导 (1/3) · 认识你的小家",
      `${dots}
      <p style="font-size:13px;color:#847266;margin:0 0 12px;">只需 15 秒填几个大概数字，就能算出今天躺平能躺多久，之后随时可微调。</p>
      <form id="wForm1" class="form-grid">
        <div class="form-field full"><label>给小家起个可爱的名字</label><input name="household_name" required value="${escapeHtml(d.household_name)}"/></div>
        <div class="form-field"><label>目前年龄（岁）</label><input name="current_age" type="number" min="18" max="75" value="${d.current_age}"/></div>
        <div class="form-field"><label>理想退休年龄（岁）</label><input name="retire_age" type="number" min="25" max="80" value="${d.retire_age}"/></div>
        <div class="form-field full form-actions">
          <button type="button" class="btn" id="wSkip">先随便看看</button>
          <button type="submit" class="btn btn-matcha">下一步 →</button>
        </div>
      </form>`
    );
    $("wSkip").onclick = closeModal;
    $("wForm1").onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      d.household_name = fd.get("household_name").trim() || "我的小家";
      d.current_age = Number(fd.get("current_age") || 32);
      d.retire_age = Number(fd.get("retire_age") || 55);
      openWizardModal(2, d);
    };
  } else if (step === 2) {
    openModal(
      "✨ 新手引导 (2/3) · 盘点金融存款与收支",
      `${dots}
      <p style="font-size:12px;color:#847266;margin:0 0 10px;">仅统计真实可支配的存款与投资（不含自住房与车产残值），算出来更真实靠谱。</p>
      <form id="wForm2" class="form-grid">
        <div class="form-field"><label>存款 + 基金理财合计（万元）</label><input name="liquid_wan" type="number" step="5" min="0" value="${d.liquid_wan}"/></div>
        <div class="form-field"><label>房贷/车贷剩余本金（万元）</label><input name="mortgage_wan" type="number" step="5" min="0" value="${d.mortgage_wan}"/></div>
        <div class="form-field"><label>家庭税后月收入（元）</label><input name="monthly_income" type="number" step="1000" min="0" value="${d.monthly_income}"/></div>
        <div class="form-field"><label>每月日常开销（元，不含月供）</label><input name="monthly_expense" type="number" step="500" min="0" value="${d.monthly_expense}"/></div>
        <div class="form-field full form-actions">
          <button type="button" class="btn" id="wPrev">← 上一步</button>
          <button type="submit" class="btn btn-matcha">算出我的躺平报告 →</button>
        </div>
      </form>`
    );
    $("wPrev").onclick = () => openWizardModal(1, d);
    $("wForm2").onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      d.liquid_wan = Number(fd.get("liquid_wan") || 0);
      d.mortgage_wan = Number(fd.get("mortgage_wan") || 0);
      d.monthly_income = Number(fd.get("monthly_income") || 0);
      d.monthly_expense = Number(fd.get("monthly_expense") || 0);
      openWizardModal(3, d);
    };
  } else {
    const quickPayload = {
      household_name: d.household_name,
      current_age: d.current_age,
      retire_age: d.retire_age,
      liquid_assets: Math.round(d.liquid_wan * 10000),
      mortgage_balance: Math.round(d.mortgage_wan * 10000),
      monthly_income: Math.round(d.monthly_income),
      monthly_expense: Math.round(d.monthly_expense),
    };
    const previewState = buildLocalStateFromQuick(quickPayload);
    const previewProj = runHouseholdProjection(previewState, { years: 25 });
    const ps = previewProj.summary;

    openModal(
      "🎉 引导完成 (3/3) · 你的专属结果",
      `${dots}
      <div style="background:#fff4d1;border:2px solid #4a3b32;border-radius:16px;padding:16px;text-align:center;margin-bottom:14px;">
        <div style="font-size:13px;color:#847266;">${escapeHtml(d.household_name)} 今天立刻躺平能躺：</div>
        <div style="font-size:34px;font-weight:900;margin:4px 0;">${escapeHtml(ps.lieFlat.text)}</div>
        <div style="font-size:14px;font-weight:800;color:#4c9a6e;">${ps.rank.badge} ${ps.rank.title} · 净资产 ${fmtMoney(ps.initNetWorth)}</div>
      </div>
      <p style="font-size:12.5px;color:#847266;margin:0 0 12px;">${currentUser ? "点击下方按钮将把这套新数据写入你的云端账号。" : "你可以直接查看完整推演图，或顺手注册一个家庭账号永久保存在云端。"}</p>
      <div class="form-actions">
        <button class="btn" id="wApplyLocal">${currentUser ? "覆盖保存到我的云端" : "先直接看报告"}</button>
        ${!currentUser ? `<button class="btn btn-matcha" id="wGoReg">注册账号永久保存 →</button>` : ""}
      </div>`
    );

    $("wApplyLocal").onclick = async () => {
      if (currentUser) {
        try {
          const res = await apiFetch("/api/onboarding/apply", { method: "POST", body: JSON.stringify(quickPayload) });
          appState = res.data;
          closeModal();
          renderAll();
          showToast("🎉 已用向导数据更新你的云端小家！");
        } catch (err) {
          showToast(`❌ ${err.message}`);
        }
      } else {
        appState = previewState;
        closeModal();
        renderAll();
        showToast("✨ 已生成你的专属推演报告！");
      }
    };

    if ($("wGoReg")) {
      $("wGoReg").onclick = () => openAuthModal("register", quickPayload);
    }
  }
}

function buildLocalStateFromQuick(q) {
  const now = new Date().toISOString();
  const y = new Date().getFullYear();
  const cashPart = Math.round(q.liquid_assets * 0.4);
  const fundPart = Math.max(0, q.liquid_assets - cashPart);
  const assets = [
    { id: "la1", name: "活期与稳健存款", category: "cash", balance: cashPart, annual_return_rate: 2.2, monthly_delta: 3000, auto_accrue: 1, is_liquid: 1, note: "流动备用金" },
    { id: "la2", name: "指数基金与投资组合", category: "fund", balance: fundPart, annual_return_rate: 6.8, monthly_delta: 3000, auto_accrue: 1, is_liquid: 1, note: "长期复利" },
  ];
  const liabilities = q.mortgage_balance > 0
    ? [{ id: "ll1", name: "家庭房贷 (LPR)", category: "mortgage_commercial", balance: q.mortgage_balance, annual_rate: 3.25, remaining_months: 240, repayment_method: "equal_payment", auto_accrue: 1, note: "等额本息" }]
    : [];
  const cashflows = [
    { id: "lc1", name: "家庭税后月薪合计", direction: "income", category: "salary", amount: q.monthly_income, frequency: "monthly", start_year: y, end_year: y + Math.max(1, q.retire_age - q.current_age), growth_rate: 3.0, is_flexible: 0, note: "" },
    { id: "lc2", name: "日常吃穿住行开销", direction: "expense", category: "living", amount: q.monthly_expense, frequency: "monthly", start_year: y, end_year: y + 40, growth_rate: 2.0, is_flexible: 0, note: "" },
    { id: "lc3", name: "年度旅行与机动预算", direction: "expense", category: "flexible", amount: 20000, frequency: "yearly", start_year: y, end_year: y + 30, growth_rate: 2.0, is_flexible: 1, note: "灵活机动项" },
  ];
  return {
    household: { id: "local", name: q.household_name, current_age: q.current_age, retire_age: q.retire_age, target_age: 65, inflation_rate: 2.0, city_tier: "新一线", last_accrued_at: now },
    assets,
    liabilities,
    cashflows,
    logs: [],
  };
}

/* ---------------- 用户名注册 & 登录（不支持忘记密码） ---------------- */

function openAuthModal(defaultTab = "login", quickSetup = null) {
  if (currentUser && defaultTab === "login") {
    openModal(
      `🏡 ${escapeHtml(appState.household.name)}`,
      `
      <p style="font-size:13.5px;margin-top:0;">当前登录账号：<strong>${escapeHtml(currentUser.username)}</strong></p>
      <p style="font-size:12.5px;color:#847266;">你的家庭数据已按家庭独立隔离保存在云端数据库。如需配置豆包 / Gemini / MCP 远程改余额，可在页面「🤖 AI 助手」标签查看你的专属密钥。</p>
      <div class="form-actions">
        <button class="btn" id="btnCloseAcc">关闭</button>
        <button class="btn btn-peach" id="btnLogoutAcc">退出登录</button>
      </div>`
    );
    $("btnCloseAcc").onclick = closeModal;
    $("btnLogoutAcc").onclick = async () => {
      localStorage.removeItem(LS_SESSION);
      currentUser = null;
      closeModal();
      await loadInitialData();
      showToast("已退出登录");
    };
    return;
  }

  let mode = defaultTab;
  const renderForm = () => {
    openModal(
      "👤 小家账号（按家庭云端独立保存）",
      `
      <div class="auth-tabs">
        <button type="button" class="auth-tab ${mode === "login" ? "active" : ""}" id="tabLogin">登录我的小家</button>
        <button type="button" class="auth-tab ${mode === "register" ? "active" : ""}" id="tabReg">注册新小家</button>
      </div>
      <form id="userAuthForm" class="form-grid">
        <div class="form-field full"><label>用户名（2~24位中英文或数字）</label><input name="username" required autocomplete="username" placeholder="如：xiaoman_home"/></div>
        <div class="form-field full"><label>密码（至少 6 位）</label><input name="password" type="password" minlength="6" required autocomplete="${mode === "login" ? "current-password" : "new-password"}" placeholder="请输入密码"/></div>
        ${
          mode === "register"
            ? `<div class="form-field full"><label>小家名称（选填）</label><input name="household_name" value="${escapeHtml(quickSetup?.household_name || "")}" placeholder="如：小满一家"/></div>
               <div class="form-field full"><p class="form-hint">🔒 密码采用 PBKDF2 高强度加盐密文存储；本站仅支持注册与登录，不支持忘记密码找回，请妥善记住密码哦。</p></div>`
            : `<div class="form-field full"><p class="form-hint">🔒 仅支持注册与登录，不提供密码找回。</p></div>`
        }
        <div class="form-field full form-actions">
          <button type="button" class="btn" id="cancelAuth">取消</button>
          <button type="submit" class="btn btn-matcha">${mode === "login" ? "立即登录" : "创建我的小家"}</button>
        </div>
      </form>`
    );

    $("tabLogin").onclick = () => { mode = "login"; renderForm(); };
    $("tabReg").onclick = () => { mode = "register"; renderForm(); };
    $("cancelAuth").onclick = closeModal;
    $("userAuthForm").onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const endpoint = mode === "login" ? "/api/auth/login" : "/api/auth/register";
      const payload = {
        username: fd.get("username").trim(),
        password: fd.get("password"),
        ...(mode === "register" ? { household_name: fd.get("household_name")?.trim(), quick_setup: quickSetup } : {}),
      };
      try {
        const res = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
        const json = await res.json();
        if (!res.ok || json.code !== 0) throw new Error(json.error || "操作失败");
        localStorage.setItem(LS_SESSION, json.data.session_token);
        currentUser = json.data.user;
        activePlanId = null;
        localPlansStore = null;
        const fresh = await apiFetch("/api/state");
        appState = fresh.data;
        realityState = fresh.realityState || null;
        plans = fresh.plans || [];
        activePlanId = fresh.activePlanId;
        updateAuthUi();
        renderAll();
        closeModal();
        showToast(mode === "login" ? `🎉 欢迎回来，${currentUser.username}！` : `🎉 小家创建成功，数据已自动云端同步！`);
      } catch (err) {
        showToast(`❌ ${err.message}`);
      }
    };
  };
  renderForm();
}

/* ---------------- 家庭基础信息快改 & 高级规则弹窗 ---------------- */

function openHouseholdModal() {
  if (readOnlyShare) return;
  const hh = appState.household;
  openModal(
    "🏡 修改小家基础设定",
    `
    <form id="hhForm" class="form-grid">
      <div class="form-field full"><label>小家名称</label><input name="name" required value="${escapeHtml(hh.name)}"/></div>
      <div class="form-field"><label>当前年龄</label><input name="current_age" type="number" min="18" max="80" value="${hh.current_age}"/></div>
      <div class="form-field"><label>计划退休年龄</label><input name="retire_age" type="number" min="25" max="85" value="${hh.retire_age}"/></div>
      <div class="form-field full form-actions">
        <button type="button" class="btn" id="cHh">取消</button>
        <button type="submit" class="btn btn-matcha">保存</button>
      </div>
    </form>`
  );
  $("cHh").onclick = closeModal;
  $("hhForm").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const updated = { ...hh, name: fd.get("name").trim(), current_age: Number(fd.get("current_age")), retire_age: Number(fd.get("retire_age")) };
    appState.household = updated;
    if (currentUser) {
      try { await apiFetch(`/api/household${planQuery()}`, { method: "PUT", body: JSON.stringify({ ...updated, plan_id: activePlanId }) }); } catch (err) { showToast(`❌ ${err.message}`); return; }
    } else if (localPlansStore) {
      localPlansStore[activePlanId] = structuredClone(appState);
    }
    closeModal();
    renderAll();
    showToast("✅ 小家设定已更新");
  };
}

function openAssetModal(item = null) {
  const cats = Object.entries(ASSET_CATEGORIES).map(([k, v]) => `<option value="${k}" ${item?.category === k ? "selected" : ""}>${v.emoji} ${v.label}</option>`).join("");
  openModal(
    item ? "⚙️ 编辑资产规则" : "👛 记一笔资产",
    `<form id="assetForm" class="form-grid">
      <div class="form-field full"><label>名称</label><input name="name" required value="${escapeHtml(item?.name || "")}" placeholder="如：余额宝 / 宽基指数基金"/></div>
      <div class="form-field"><label>分类</label><select name="category">${cats}</select></div>
      <div class="form-field"><label>余额（元）</label><input name="balance" type="number" step="100" required value="${item?.balance ?? 100000}"/></div>
      <div class="form-field"><label>预期年化（%）</label><input name="annual_return_rate" type="number" step="0.1" value="${item?.annual_return_rate ?? 3.0}"/></div>
      <div class="form-field"><label>每月自动定投/增减（元）</label><input name="monthly_delta" type="number" step="100" value="${item?.monthly_delta ?? 0}"/></div>
      <div class="form-field"><label>参与自动演进</label><select name="auto_accrue"><option value="1" ${(item?.auto_accrue ?? 1) == 1 ? "selected" : ""}>是（按月复利/定投）</option><option value="0" ${item?.auto_accrue == 0 ? "selected" : ""}>否</option></select></div>
      <div class="form-field full"><label>备注</label><input name="note" value="${escapeHtml(item?.note || "")}"/></div>
      <div class="form-field full form-actions"><button type="button" class="btn" id="cancelM">取消</button><button type="submit" class="btn btn-matcha">保存</button></div>
    </form>`
  );
  $("cancelM").onclick = closeModal;
  $("assetForm").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await saveItem("assets", {
      id: item?.id, name: fd.get("name"), category: fd.get("category"), balance: Number(fd.get("balance")),
      annual_return_rate: Number(fd.get("annual_return_rate")), monthly_delta: Number(fd.get("monthly_delta")),
      auto_accrue: fd.get("auto_accrue") === "1", is_liquid: true, note: fd.get("note"),
    });
  };
}

function openLiabModal(item = null) {
  const cats = Object.entries(LIABILITY_CATEGORIES).map(([k, v]) => `<option value="${k}" ${item?.category === k ? "selected" : ""}>${v.emoji} ${v.label}</option>`).join("");
  openModal(
    item ? "⚙️ 编辑负债规则" : "🏠 记一笔负债",
    `<form id="liabForm" class="form-grid">
      <div class="form-field full"><label>名称</label><input name="name" required value="${escapeHtml(item?.name || "")}" placeholder="如：商业房贷 (LPR)"/></div>
      <div class="form-field"><label>分类</label><select name="category">${cats}</select></div>
      <div class="form-field"><label>剩余本金（元）</label><input name="balance" type="number" step="1000" required value="${item?.balance ?? 500000}"/></div>
      <div class="form-field"><label>年利率（%）</label><input name="annual_rate" type="number" step="0.05" value="${item?.annual_rate ?? 3.2}"/></div>
      <div class="form-field"><label>剩余期数（月）</label><input name="remaining_months" type="number" value="${item?.remaining_months ?? 240}"/></div>
      <div class="form-field"><label>还款方式</label><select name="repayment_method"><option value="equal_payment" ${item?.repayment_method !== "equal_principal" ? "selected" : ""}>等额本息</option><option value="equal_principal" ${item?.repayment_method === "equal_principal" ? "selected" : ""}>等额本金</option></select></div>
      <div class="form-field full"><label>备注</label><input name="note" value="${escapeHtml(item?.note || "")}"/></div>
      <div class="form-field full form-actions"><button type="button" class="btn" id="cancelM">取消</button><button type="submit" class="btn btn-peach">保存</button></div>
    </form>`
  );
  $("cancelM").onclick = closeModal;
  $("liabForm").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await saveItem("liabilities", {
      id: item?.id, name: fd.get("name"), category: fd.get("category"), balance: Number(fd.get("balance")),
      annual_rate: Number(fd.get("annual_rate")), remaining_months: Number(fd.get("remaining_months")),
      repayment_method: fd.get("repayment_method"), note: fd.get("note"),
    });
  };
}

function openCfModal(item = null) {
  openModal(
    item ? "⚙️ 编辑收支/事件" : "💸 加一条收支 / 一次性事件",
    `<form id="cfForm" class="form-grid">
      <div class="form-field full"><label>名称</label><input name="name" required value="${escapeHtml(item?.name || "")}" placeholder="如：换车 / 年度旅游 / 提前还商贷"/></div>
      <div class="form-field"><label>方向</label><select name="direction"><option value="expense" ${item?.direction !== "income" ? "selected" : ""}>支出</option><option value="income" ${item?.direction === "income" ? "selected" : ""}>收入</option></select></div>
      <div class="form-field"><label>频率</label><select name="frequency">
        <option value="once" ${(item?.frequency || "once") === "once" ? "selected" : ""}>一次性支付</option>
        <option value="monthly" ${item?.frequency === "monthly" ? "selected" : ""}>每月</option>
        <option value="quarterly" ${item?.frequency === "quarterly" ? "selected" : ""}>每季</option>
        <option value="yearly" ${item?.frequency === "yearly" ? "selected" : ""}>每年</option>
      </select></div>
      <div class="form-field"><label>金额（元）</label><input name="amount" type="number" step="500" required value="${item?.amount ?? 20000}"/></div>
      <div class="form-field"><label>类别</label><select name="category">
        <option value="flexible" ${(item?.category || "flexible") === "flexible" ? "selected" : ""}>灵活机动/大额消费</option>
        <option value="prepay_mortgage" ${item?.category === "prepay_mortgage" ? "selected" : ""}>🏦 提前还房贷（扣本金）</option>
        <option value="salary" ${item?.category === "salary" ? "selected" : ""}>工资薪金</option>
        <option value="bonus" ${item?.category === "bonus" ? "selected" : ""}>年终奖</option>
        <option value="living" ${item?.category === "living" ? "selected" : ""}>日常开销</option>
        <option value="child" ${item?.category === "child" ? "selected" : ""}>养娃教育</option>
        <option value="insurance" ${item?.category === "insurance" ? "selected" : ""}>保险/车险/物业</option>
      </select></div>
      <div class="form-field"><label>一次性触发年月（如 2028-06）</label><input name="trigger_ym" value="${escapeHtml(item?.trigger_ym || "")}"/></div>
      <div class="form-field"><label>开始年份</label><input name="start_year" type="number" value="${item?.start_year ?? new Date().getFullYear()}"/></div>
      <div class="form-field"><label>结束年份（留空=长期）</label><input name="end_year" type="number" value="${item?.end_year ?? ""}"/></div>
      <div class="form-field"><label>是否灵活机动项</label><select name="is_flexible"><option value="1" ${(item?.is_flexible ?? 1) == 1 ? "selected" : ""}>是</option><option value="0" ${item?.is_flexible == 0 ? "selected" : ""}>否</option></select></div>
      <div class="form-field full"><label>备注</label><input name="note" value="${escapeHtml(item?.note || "")}"/></div>
      <div class="form-field full form-actions"><button type="button" class="btn" id="cancelM">取消</button><button type="submit" class="btn btn-sky">保存</button></div>
    </form>`
  );
  $("cancelM").onclick = closeModal;
  $("cfForm").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await saveItem("cashflows", {
      id: item?.id, name: fd.get("name"), direction: fd.get("direction"), category: fd.get("category"),
      amount: Number(fd.get("amount")), frequency: fd.get("frequency"), trigger_ym: fd.get("trigger_ym") || null,
      start_year: Number(fd.get("start_year")), end_year: fd.get("end_year") ? Number(fd.get("end_year")) : null,
      growth_rate: 2.0, is_flexible: fd.get("is_flexible") === "1", note: fd.get("note"),
    });
  };
}

async function saveItem(kind, payload) {
  if (currentUser) {
    try {
      await apiFetch(`/api/${kind}${planQuery()}`, { method: "POST", body: JSON.stringify({ ...payload, plan_id: activePlanId }) });
      const fresh = await apiFetch(`/api/state${planQuery()}`);
      appState = fresh.data;
      realityState = fresh.realityState || null;
      closeModal();
      renderAll();
      showToast("✅ 已保存到云端");
    } catch (err) {
      showToast(`❌ ${err.message}`);
    }
  } else {
    const arr = appState[kind];
    if (payload.id) {
      const idx = arr.findIndex((x) => x.id === payload.id);
      if (idx >= 0) arr[idx] = { ...arr[idx], ...payload, auto_accrue: payload.auto_accrue ? 1 : 0, is_liquid: payload.is_liquid === false ? 0 : 1, is_flexible: payload.is_flexible ? 1 : 0 };
    } else {
      arr.push({ ...payload, id: `local_${Date.now()}`, auto_accrue: payload.auto_accrue === false ? 0 : 1, is_liquid: payload.is_liquid === false ? 0 : 1, is_flexible: payload.is_flexible ? 1 : 0 });
    }
    if (localPlansStore) localPlansStore[activePlanId] = structuredClone(appState);
    closeModal();
    renderAll();
    showToast("✨ 已更新（登录账号可永久云端保存）");
  }
}

async function deleteItem(kind, id) {
  if (!confirm("确定删除这一项吗？")) return;
  if (currentUser) {
    try {
      await apiFetch(`/api/${kind}/${encodeURIComponent(id)}${planQuery()}`, { method: "DELETE" });
      const fresh = await apiFetch(`/api/state${planQuery()}`);
      appState = fresh.data;
      realityState = fresh.realityState || null;
      renderAll();
      showToast("🗑 已删除");
    } catch (err) {
      showToast(`❌ ${err.message}`);
    }
  } else {
    appState[kind] = appState[kind].filter((x) => x.id !== id);
    if (localPlansStore) localPlansStore[activePlanId] = structuredClone(appState);
    renderAll();
  }
}

function openAccrueModal() {
  if (!currentUser) {
    showToast("请先登录你的小家账号再执行云端自动演进");
    openAuthModal("login");
    return;
  }
  openModal(
    "⚡ 按预设自动推进余额",
    `<p style="font-size:13px;color:#847266;margin-top:0;">按每项资产的收益率/月定投与房贷月供计划，自动推进更新云端绝对值余额。</p>
    <form id="accrueForm" class="form-grid">
      <div class="form-field full"><label>推进月数（留空=自动补齐至本月）</label><input name="months" type="number" min="1" max="60" placeholder="如填 1 推进 1 个月"/></div>
      <div class="form-field full form-actions"><button type="button" class="btn" id="cancelM">取消</button><button type="submit" class="btn btn-cream">立即演进</button></div>
    </form>`
  );
  $("cancelM").onclick = closeModal;
  $("accrueForm").onsubmit = async (e) => {
    e.preventDefault();
    const raw = new FormData(e.target).get("months");
    try {
      const res = await apiFetch("/api/accrue", { method: "POST", body: JSON.stringify({ months: raw ? Number(raw) : null }) });
      appState = (await apiFetch("/api/state")).data;
      renderAll();
      closeModal();
      showToast(res.data.monthsApplied > 0 ? `⚡ 已自动演进 ${res.data.monthsApplied} 个月！` : res.data.message);
    } catch (err) {
      showToast(`❌ ${err.message}`);
    }
  };
}

/* ---------------- 24小时只读分享链接 & 精美分享图 ---------------- */

async function renderPosterDataUrl(shareUrl = "") {
  const s = lastBaseProj.summary;
  const pts = lastBaseProj.timeline;
  const canvas = document.createElement("canvas");
  const W = 750, H = 1260;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = "#FDF8F0";
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = "#ECE0CE";
  for (let x = 20; x < W; x += 28) for (let y = 20; y < H; y += 28) { ctx.beginPath(); ctx.arc(x, y, 1.3, 0, Math.PI * 2); ctx.fill(); }

  const drawBox = (x, y, w, h, r, fill) => {
    ctx.fillStyle = "#E6DAC8";
    ctx.beginPath(); ctx.roundRect(x + 6, y + 6, w, h, r); ctx.fill();
    ctx.fillStyle = fill;
    ctx.beginPath(); ctx.roundRect(x, y, w, h, r); ctx.fill();
    ctx.strokeStyle = "#4A3B32"; ctx.lineWidth = 3; ctx.stroke();
  };

  ctx.fillStyle = "#4A3B32";
  ctx.font = "900 38px 'PingFang SC', sans-serif";
  ctx.fillText("🏡 小家躺多久 · 财富推演战报", 44, 78);
  ctx.fillStyle = "#847266";
  ctx.font = "600 21px 'PingFang SC', sans-serif";
  ctx.fillText(`${s.householdName} · ${s.currentAge}岁 → 未来${s.projectionYears}年推演`, 46, 114);

  drawBox(44, 138, 662, 340, 26, "#FFFDF9");
  try {
    const img = $("heroImg");
    if (img?.complete && img.naturalWidth > 0) {
      ctx.save(); ctx.beginPath(); ctx.roundRect(47, 141, 656, 334, 23); ctx.clip();
      ctx.drawImage(img, 47, 141, 656, 334); ctx.restore();
    }
  } catch {}

  drawBox(44, 504, 662, 188, 24, "#FFF4D1");
  ctx.fillStyle = "#7D685A"; ctx.font = "700 22px 'PingFang SC', sans-serif";
  ctx.fillText("如果今天立刻停止打工，小家还能惬意躺平：", 74, 550);
  ctx.fillStyle = "#4A3B32"; ctx.font = "900 54px 'PingFang SC', sans-serif";
  ctx.fillText(s.lieFlat.text, 74, 622);
  ctx.fillStyle = "#4C9A6E"; ctx.font = "800 24px 'PingFang SC', sans-serif";
  ctx.fillText(`${s.rank.badge} 段位：${s.rank.title}`, 74, 666);

  const kpis = [
    { label: "总资产", val: fmtMoney(s.initTotalAssets), bg: "#FFFDF9" },
    { label: "总负债", val: fmtMoney(s.initLiabilities), bg: "#FFE7DF" },
    { label: "当前净资产", val: fmtMoney(s.initNetWorth), bg: "#E1F4E7" },
    { label: "自由躺平(FIRE)", val: s.fireYear ? `${s.fireYear}年(${s.fireAge}岁)` : `>${s.projectionYears}年`, bg: "#E3F2FC" },
  ];
  kpis.forEach((k, i) => {
    const kx = 44 + (i % 2) * 340, ky = 716 + Math.floor(i / 2) * 106;
    drawBox(kx, ky, 322, 88, 18, k.bg);
    ctx.fillStyle = "#847266"; ctx.font = "700 19px 'PingFang SC', sans-serif"; ctx.fillText(k.label, kx + 20, ky + 32);
    ctx.fillStyle = "#4A3B32"; ctx.font = "900 30px 'PingFang SC', sans-serif"; ctx.fillText(k.val, kx + 20, ky + 70);
  });

  drawBox(44, 944, 662, 206, 22, "#FFFDF9");
  ctx.fillStyle = "#4A3B32"; ctx.font = "800 22px 'PingFang SC', sans-serif";
  ctx.fillText(`📈 未来 ${s.projectionYears} 年净资产走势（期末 ${fmtMoney(s.endNetWorth)}）`, 70, 984);
  if (pts.length > 1) {
    const gx = 74, gy = 1004, gw = 600, gh = 114;
    const maxV = Math.max(100000, ...pts.map((p) => p.netWorth));
    const minV = Math.min(0, ...pts.map((p) => p.netWorth));
    ctx.beginPath();
    pts.forEach((p, i) => {
      const px = gx + (i / (pts.length - 1)) * gw;
      const py = gy + gh - ((p.netWorth - minV) / (maxV - minV || 1)) * gh;
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.strokeStyle = "#4C9A6E"; ctx.lineWidth = 5; ctx.lineCap = "round"; ctx.stroke();
    ctx.fillStyle = "#847266"; ctx.font = "600 17px 'PingFang SC', sans-serif";
    ctx.fillText(`${pts[0].year}年`, gx, gy + gh + 22);
    ctx.fillText(`${pts[pts.length - 1].year}年`, gx + gw - 58, gy + gh + 22);
  }

  ctx.fillStyle = "#847266"; ctx.font = "600 18px 'PingFang SC', sans-serif";
  ctx.fillText(shareUrl ? `🔗 24小时只读链接：${shareUrl}` : `✨ 小家躺多久 · wealth.superunderspin.com`, 44, 1202);
  ctx.font = "600 16px 'PingFang SC', sans-serif";
  ctx.fillText(`生成时间：${new Date().toLocaleString()} · 仅供家庭财务规划参考`, 44, 1232);
  return canvas.toDataURL("image/png");
}

async function openSharePosterModal() {
  let shareUrl = readOnlyShare ? location.href : "";
  if (!readOnlyShare && currentUser) {
    try {
      const res = await apiFetch(`/api/share${planQuery()}`, {
        method: "POST",
        body: JSON.stringify({
          plan_id: activePlanId,
          title: `${appState.household.name} · ${isOnReality() ? "现实账本" : appState.household.plan_label}`,
          scenario: { years: projectionYears },
        }),
      });
      shareUrl = res.data.share_url;
    } catch {}
  }

  const dataUrl = await renderPosterDataUrl(shareUrl);
  openModal(
    "📸 分享你的小家战报",
    `
    ${
      shareUrl
        ? `<div style="margin-bottom:10px;">
            <div style="font-size:12px;font-weight:700;color:#4c9a6e;margin-bottom:4px;">✅ 24小时（1天）有效只读链接（期间可重复查看）：</div>
            <div class="code-line">${escapeHtml(shareUrl)}</div>
            <button class="btn btn-sm btn-sky" id="btnCopyLink" style="margin-top:6px;">📋 复制分享链接</button>
          </div>`
        : `<p style="font-size:12px;color:#847266;margin:0 0 8px;">登录后还可同时生成 24 小时有效的云端只读链接发给伴侣看哦。</p>`
    }
    <img class="share-preview-img" src="${dataUrl}" alt="小家躺多久分享战报图" />
    <div class="form-actions"><a class="btn btn-peach" href="${dataUrl}" download="小家躺多久-财富战报.png" style="text-decoration:none;">⬇️ 保存高清分享图 (PNG)</a></div>`
  );
  if ($("btnCopyLink")) {
    $("btnCopyLink").onclick = async () => { await navigator.clipboard.writeText(shareUrl); showToast("📋 已复制 24 小时分享链接"); };
  }
}

function bindEvents() {
  $("modalClose").onclick = closeModal;
  $("modalBackdrop").onclick = (e) => { if (e.target === $("modalBackdrop")) closeModal(); };
  $("btnAuth").onclick = () => openAuthModal("login");
  $("btnWizard").onclick = () => openWizardModal(1);
  $("btnAccrue").onclick = openAccrueModal;
  $("btnShare").onclick = openSharePosterModal;
  $("agePill").onclick = openHouseholdModal;
  $("btnAddAsset").onclick = () => openAssetModal(null);
  $("btnAddLiab").onclick = () => openLiabModal(null);
  $("btnAddCf").onclick = () => openCfModal(null);

  $("yearsRange").oninput = (e) => { projectionYears = Number(e.target.value); $("yearsVal").textContent = projectionYears; renderAll(); };

  $("chartViewSwitch").querySelectorAll(".v-btn").forEach((btn) => {
    btn.onclick = () => {
      $("chartViewSwitch").querySelectorAll(".v-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      activeChartView = btn.dataset.view;
      renderAll();
    };
  });

  $("scenarioBar").querySelectorAll(".chip").forEach((btn) => {
    btn.onclick = () => {
      $("scenarioBar").querySelectorAll(".chip").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      activeScenario = btn.dataset.sc;
      renderAll();
    };
  });

  $("mainTabs").querySelectorAll(".tab").forEach((tab) => {
    tab.onclick = () => {
      $("mainTabs").querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
      $(`panel-${tab.dataset.tab}`).classList.remove("hidden");
    };
  });
}

bindEvents();
loadInitialData().catch((err) => showToast(`加载失败：${err.message}`));
