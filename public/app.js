import {
  ASSET_CATEGORIES,
  LIABILITY_CATEGORIES,
  CASHFLOW_FREQUENCIES,
  calcMonthlyLoanStep,
  runHouseholdProjection,
} from "./projection.mjs";

const LS_KEY = "xiaojia_api_key";

const SCENARIOS = {
  base: { label: "基准路线", params: {} },
  prepay30: { label: "立刻提前还贷 30 万", params: { extraPrepay: 300000 } },
  salary80: { label: "模拟降薪 20%", params: { salaryMultiplier: 0.8 } },
  noFlex: { label: "砍掉所有灵活机动支出", params: { includeFlexible: false } },
  rateDown: { label: "房贷利率降 0.5%", params: { loanRateDeltaPct: -0.5 } },
  bear: { label: "投资收益整体 -2%", params: { returnDeltaPct: -2 } },
};

let appState = null;
let unlocked = false;
let readOnlyShare = null; // { token, title, expires_at }
let projectionYears = 25;
let activeScenario = "base";
let lastBaseProj = null;
let lastCompareProj = null;

const $ = (id) => document.getElementById(id);

function getApiKey() {
  return localStorage.getItem(LS_KEY) || "";
}

function authHeaders() {
  const k = getApiKey();
  return k ? { Authorization: `Bearer ${k}`, "Content-Type": "application/json" } : { "Content-Type": "application/json" };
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
  showToast._t = setTimeout(() => el.classList.add("hidden"), 2600);
}

function openModal(title, html) {
  $("modalTitle").textContent = title;
  $("modalBody").innerHTML = html;
  $("modalBackdrop").classList.remove("hidden");
}

function closeModal() {
  $("modalBackdrop").classList.add("hidden");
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
      if (!res.ok || json.code !== 0) {
        throw new Error(json.error || "分享链接不存在或已过期");
      }
      readOnlyShare = {
        token: json.data.token,
        title: json.data.title,
        expires_at: json.data.expires_at,
      };
      const snap = json.data.snapshot;
      appState = {
        household: snap.household,
        assets: snap.assets || [],
        liabilities: snap.liabilities || [],
        cashflows: snap.cashflows || [],
        logs: [],
      };
      applyReadOnlyUi();
      renderAll();
      return;
    } catch (err) {
      $("shareBanner").classList.remove("hidden");
      $("shareBanner").innerHTML = `<span>⚠️ ${err.message}</span><a class="btn btn-sm btn-cream" href="/">返回首页体验</a>`;
    }
  }

  const res = await apiFetch("/api/state");
  appState = res.data;
  unlocked = Boolean(res.unlocked);
  updateAuthUi();
  renderAll();
}

function applyReadOnlyUi() {
  const badge = $("modeBadge");
  badge.textContent = "24h 只读分享";
  badge.className = "beta-pill readonly";
  $("btnAccrue").classList.add("hidden");
  $("btnAuth").classList.add("hidden");
  document.querySelectorAll(".edit-only").forEach((el) => el.classList.add("hidden"));

  const exp = new Date(readOnlyShare.expires_at);
  const remainH = Math.max(0, Math.round((exp.getTime() - Date.now()) / 3600000));
  $("shareBanner").classList.remove("hidden");
  $("shareBanner").innerHTML = `
    <span>💌 只读战报：<strong>${escapeHtml(readOnlyShare.title)}</strong>（剩余有效约 ${remainH} 小时，到期时间 ${exp.toLocaleString()}）</span>
    <div style="display:flex;gap:8px;">
      <button class="btn btn-sm btn-peach" id="btnBannerPoster">📸 保存分享图</button>
      <a class="btn btn-sm btn-cream" href="/" style="text-decoration:none;">我也要算一算 →</a>
    </div>
  `;
  $("btnBannerPoster").onclick = () => openSharePosterModal();
}

function updateAuthUi() {
  const badge = $("modeBadge");
  if (unlocked) {
    badge.textContent = "已连接 D1 云端";
    badge.className = "beta-pill unlocked";
    $("btnAuth").textContent = "🔓 已同步 D1";
  } else {
    badge.textContent = "体验沙盒";
    badge.className = "beta-pill";
    $("btnAuth").textContent = "🔑 连接 D1";
  }
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderAll() {
  if (!appState) return;
  const baseProj = runHouseholdProjection(appState, { years: projectionYears });
  const compareProj =
    activeScenario === "base"
      ? null
      : runHouseholdProjection(appState, { years: projectionYears, ...SCENARIOS[activeScenario].params });

  lastBaseProj = baseProj;
  lastCompareProj = compareProj;

  const s = baseProj.summary;
  $("householdMeta").textContent = `${s.householdName} · 上次演进：${String(appState.household.last_accrued_at || "").slice(0, 10)}`;
  $("illusSticker").textContent = `🏡 ${s.householdName}`;
  $("rankBadge").textContent = `${s.rank.badge} ${s.rank.title}`;
  $("agePill").textContent = `${s.currentAge} 岁 → 计划 ${s.retireAge} 岁退休`;
  $("lieFlatText").textContent = s.lieFlat.text;
  $("rankTagline").textContent = s.rank.tagline;

  $("kpiAssets").textContent = fmtMoney(s.initTotalAssets);
  $("kpiLiquid").textContent = `流动资产 ${fmtMoney(s.initLiquidAssets)}`;
  $("kpiLiab").textContent = fmtMoney(s.initLiabilities);
  $("kpiMonthlyDebt").textContent = `当前月供约 ${fmtMoney(s.initMonthlyDebt)}/月`;
  $("kpiNetWorth").textContent = fmtMoney(s.initNetWorth);
  $("kpiDebtFree").textContent = s.debtFreeYear ? `预计 ${s.debtFreeYear} 年无债` : `${projectionYears} 年内仍有贷款`;
  $("kpiFire").textContent = s.fireYear ? `${s.fireYear} 年 (${s.fireAge}岁)` : `>${projectionYears} 年`;
  $("kpiEndNet").textContent = `${projectionYears}年后净资产 ${fmtMoney(s.endNetWorth)}`;

  // 对比说明
  const diffEl = $("scenarioDiff");
  if (compareProj) {
    const cs = compareProj.summary;
    const netDiff = cs.endNetWorth - s.endNetWorth;
    const sign = netDiff >= 0 ? "+" : "";
    diffEl.classList.remove("hidden");
    diffEl.innerHTML = `🧪 <strong>${SCENARIOS[activeScenario].label}</strong> 对比基准：${projectionYears} 年后期末净资产 <strong>${fmtMoney(cs.endNetWorth)}</strong>（${sign}${fmtMoney(netDiff)}），自由躺平年份：<strong>${cs.fireYear ? `${cs.fireYear} 年` : `>${projectionYears} 年`}</strong>`;
    $("legendCompare").classList.remove("hidden");
  } else {
    diffEl.classList.add("hidden");
    $("legendCompare").classList.add("hidden");
  }

  renderChart(baseProj, compareProj);
  renderMilestones(baseProj);
  renderAssets();
  renderLiabilities();
  renderCashflows();
  renderLogs();
}

function renderChart(baseProj, compareProj) {
  const svg = $("projectionSvg");
  const W = 920;
  const H = 340;
  const pad = { top: 24, right: 26, bottom: 38, left: 74 };
  const innerW = W - pad.left - pad.right;
  const innerH = H - pad.top - pad.bottom;

  const pts = baseProj.timeline;
  const cPts = compareProj ? compareProj.timeline : [];
  if (!pts.length) {
    svg.innerHTML = "";
    return;
  }

  const allVals = [
    0,
    ...pts.flatMap((p) => [p.totalAssets, p.netWorth, p.totalLiabilities]),
    ...cPts.map((p) => p.netWorth),
  ];
  const minVal = Math.min(0, ...allVals);
  const maxVal = Math.max(100000, ...allVals) * 1.08;

  const xOf = (i) => pad.left + (pts.length === 1 ? innerW / 2 : (i / (pts.length - 1)) * innerW);
  const yOf = (v) => pad.top + innerH - ((v - minVal) / (maxVal - minVal || 1)) * innerH;

  const toPath = (arr, getter) =>
    arr.map((p, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yOf(getter(p)).toFixed(1)}`).join(" ");

  const netAreaPath =
    `${toPath(pts, (p) => p.netWorth)} L${xOf(pts.length - 1).toFixed(1)},${yOf(0).toFixed(1)} L${xOf(0).toFixed(1)},${yOf(0).toFixed(1)} Z`;

  // Y轴网格线（5档）
  let gridHtml = "";
  for (let i = 0; i <= 4; i++) {
    const v = minVal + ((maxVal - minVal) * i) / 4;
    const y = yOf(v);
    gridHtml += `<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="#eadfce" stroke-dasharray="4 4" stroke-width="1.2"/>`;
    gridHtml += `<text x="${pad.left - 10}" y="${y + 4}" text-anchor="end" font-size="11.5" fill="#847266" font-weight="700">${fmtMoney(v)}</text>`;
  }

  // X轴标签
  let xLabelsHtml = "";
  const step = Math.max(1, Math.ceil(pts.length / 8));
  pts.forEach((p, i) => {
    if (i % step === 0 || i === pts.length - 1) {
      xLabelsHtml += `<text x="${xOf(i)}" y="${H - 12}" text-anchor="middle" font-size="11.5" fill="#847266" font-weight="700">${p.year}(${p.age}岁)</text>`;
    }
  });

  // 事件圆点标记
  let eventDots = "";
  pts.forEach((p, i) => {
    if (p.events && p.events.length) {
      eventDots += `<circle cx="${xOf(i)}" cy="${yOf(p.netWorth)}" r="5.5" fill="#eadcf8" stroke="#4a3b32" stroke-width="2"/>`;
    }
  });

  svg.innerHTML = `
    <defs>
      <linearGradient id="netGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#95d5b2" stop-opacity="0.45"/>
        <stop offset="100%" stop-color="#95d5b2" stop-opacity="0.02"/>
      </linearGradient>
    </defs>
    ${gridHtml}
    <path d="${netAreaPath}" fill="url(#netGrad)"/>
    <path d="${toPath(pts, (p) => p.totalAssets)}" fill="none" stroke="#f4b942" stroke-width="2.6" stroke-linecap="round"/>
    <path d="${toPath(pts, (p) => p.totalLiabilities)}" fill="none" stroke="#e76f51" stroke-width="2.4" stroke-linecap="round"/>
    <path d="${toPath(pts, (p) => p.netWorth)}" fill="none" stroke="#4c9a6e" stroke-width="3.4" stroke-linecap="round"/>
    ${compareProj ? `<path d="${toPath(cPts, (p) => p.netWorth)}" fill="none" stroke="#6b7fd7" stroke-width="3" stroke-dasharray="7 5" stroke-linecap="round"/>` : ""}
    ${eventDots}
    <line id="hoverGuide" x1="0" y1="${pad.top}" x2="0" y2="${H - pad.bottom}" stroke="#4a3b32" stroke-width="1.3" stroke-dasharray="3 3" opacity="0"/>
    ${xLabelsHtml}
  `;

  // 交互悬浮提示
  const tooltip = $("chartTooltip");
  const guide = svg.querySelector("#hoverGuide");

  svg.onmousemove = (e) => {
    const rect = svg.getBoundingClientRect();
    const relX = ((e.clientX - rect.left) / rect.width) * W;
    const ratio = Math.max(0, Math.min(1, (relX - pad.left) / innerW));
    const idx = Math.round(ratio * (pts.length - 1));
    const p = pts[idx];
    const cp = cPts[idx];
    if (!p) return;

    const gx = xOf(idx);
    guide.setAttribute("x1", gx);
    guide.setAttribute("x2", gx);
    guide.setAttribute("opacity", "0.65");

    const evText = p.events?.length
      ? `<div style="margin-top:4px;color:#ffe8a3;">📌 ${p.events.map((ev) => `${ev.name} ${ev.direction === "income" ? "+" : "-"}${fmtMoney(ev.amount)}`).join(" / ")}</div>`
      : "";

    tooltip.innerHTML = `
      <div style="font-weight:800;margin-bottom:4px;">${p.year} 年 · ${p.age} 岁</div>
      <div>🌿 净资产：<strong>${fmtMoney(p.netWorth)}</strong></div>
      <div>💰 总资产：${fmtMoney(p.totalAssets)}（流动 ${fmtMoney(p.liquidAssets)}）</div>
      <div>🏠 剩余负债：${fmtMoney(p.totalLiabilities)}</div>
      <div>✨ 年被动收益：${fmtMoney(p.yearPassiveIncome)}</div>
      ${cp ? `<div style="color:#b8c7ff;margin-top:3px;">🧪 对比净资产：<strong>${fmtMoney(cp.netWorth)}</strong></div>` : ""}
      ${evText}
    `;
    tooltip.classList.remove("hidden");
    const leftPct = (gx / W) * 100;
    tooltip.style.left = leftPct > 65 ? `${leftPct - 28}%` : `${leftPct + 3}%`;
    tooltip.style.top = "14px";
  };

  svg.onmouseleave = () => {
    guide.setAttribute("opacity", "0");
    tooltip.classList.add("hidden");
  };
}

function renderMilestones(proj) {
  const wrap = $("milestonesWrap");
  const tags = [];
  for (const m of proj.milestones || []) {
    tags.push(`<span class="milestone-tag ${m.type}">${m.emoji} ${m.year}年(${m.age}岁)：${escapeHtml(m.label)}</span>`);
  }
  // 补充一次性大事件卡片
  for (const cf of appState.cashflows || []) {
    if (cf.frequency === "once") {
      tags.push(
        `<span class="milestone-tag event">🎯 ${escapeHtml(cf.trigger_ym || cf.start_year)}：${escapeHtml(cf.name)} (${cf.direction === "income" ? "+" : "-"}${fmtMoney(cf.amount)})</span>`
      );
    }
  }
  wrap.innerHTML = tags.length ? tags.join("") : `<span class="milestone-tag">🌱 稳步增长中，可点击上方压力测试看看不同选择的效果</span>`;
}

function renderAssets() {
  const list = appState.assets || [];
  $("cntAssets").textContent = list.length;
  $("assetsList").innerHTML = list
    .map((a) => {
      const meta = ASSET_CATEGORIES[a.category] || ASSET_CATEGORIES.other;
      return `
      <div class="item-card">
        <div class="item-top">
          <div class="item-name">${meta.emoji} ${escapeHtml(a.name)}</div>
          <span class="mini-tag">${meta.label}</span>
        </div>
        <div class="item-amount">${fmtMoney(a.balance)}</div>
        <div class="tag-row">
          <span class="mini-tag auto">年化 ${a.annual_return_rate}%</span>
          <span class="mini-tag">${Number(a.monthly_delta) >= 0 ? "+" : ""}${fmtMoney(a.monthly_delta)}/月</span>
          <span class="mini-tag">${Number(a.auto_accrue) === 1 ? "🔄 自动演进" : "⏸ 手动"}</span>
          ${Number(a.is_liquid) === 0 ? `<span class="mini-tag">不动产</span>` : ""}
        </div>
        ${a.note ? `<div class="item-note">${escapeHtml(a.note)}</div>` : ""}
        ${
          !readOnlyShare
            ? `<div class="item-actions">
                <button class="btn btn-sm btn-cream" data-edit-asset="${a.id}">✏️ 改绝对值/规则</button>
                <button class="btn btn-sm" data-del-asset="${a.id}">🗑</button>
              </div>`
            : ""
        }
      </div>`;
    })
    .join("");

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
      return `
      <div class="item-card">
        <div class="item-top">
          <div class="item-name">${meta.emoji} ${escapeHtml(l.name)}</div>
          <span class="mini-tag debt">${meta.label}</span>
        </div>
        <div class="item-amount expense">-${fmtMoney(l.balance)}</div>
        <div class="tag-row">
          <span class="mini-tag">利率 ${l.annual_rate}%</span>
          <span class="mini-tag">剩余 ${l.remaining_months} 期</span>
          <span class="mini-tag debt">月供约 ${fmtMoney(step.payment)}</span>
          <span class="mini-tag">${l.repayment_method === "equal_principal" ? "等额本金" : "等额本息"}</span>
        </div>
        ${l.note ? `<div class="item-note">${escapeHtml(l.note)}</div>` : ""}
        ${
          !readOnlyShare
            ? `<div class="item-actions">
                <button class="btn btn-sm btn-peach" data-edit-liab="${l.id}">✏️ 改本金/利率</button>
                <button class="btn btn-sm" data-del-liab="${l.id}">🗑</button>
              </div>`
            : ""
        }
      </div>`;
    })
    .join("");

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
      const timeRange = c.frequency === "once" ? `触发：${c.trigger_ym || c.start_year}` : `${c.start_year} ~ ${c.end_year || "长期"}`;
      return `
      <div class="item-card">
        <div class="item-top">
          <div class="item-name">${c.direction === "income" ? "💰" : c.category === "prepay_mortgage" ? "🏦" : "🛍️"} ${escapeHtml(c.name)}</div>
          <span class="mini-tag ${c.frequency === "once" ? "once" : ""}">${freqLabel}</span>
        </div>
        <div class="item-amount ${c.direction}">${c.direction === "income" ? "+" : "-"}${fmtMoney(c.amount)}</div>
        <div class="tag-row">
          <span class="mini-tag">${timeRange}</span>
          ${Number(c.growth_rate) ? `<span class="mini-tag">年增 ${c.growth_rate}%</span>` : ""}
          ${Number(c.is_flexible) === 1 ? `<span class="mini-tag flex">🎈 灵活机动项</span>` : ""}
          ${c.category === "prepay_mortgage" ? `<span class="mini-tag auto">直扣房贷本金</span>` : ""}
        </div>
        ${c.note ? `<div class="item-note">${escapeHtml(c.note)}</div>` : ""}
        ${
          !readOnlyShare
            ? `<div class="item-actions">
                <button class="btn btn-sm btn-sky" data-edit-cf="${c.id}">✏️ 编辑</button>
                <button class="btn btn-sm" data-del-cf="${c.id}">🗑</button>
              </div>`
            : ""
        }
      </div>`;
    })
    .join("");

  $("cashflowsList").querySelectorAll("[data-edit-cf]").forEach((btn) => {
    btn.onclick = () => openCfModal(list.find((x) => x.id === btn.dataset.editCf));
  });
  $("cashflowsList").querySelectorAll("[data-del-cf]").forEach((btn) => {
    btn.onclick = () => deleteItem("cashflows", btn.dataset.delCf);
  });
}

function renderLogs() {
  const logs = appState.logs || [];
  if (!logs.length) {
    $("logsList").innerHTML = `<div class="log-row">暂无云端变更记录（通过 MCP / 豆包 / Gemini 或网页解锁 D1 修改后会记录在此）</div>`;
    return;
  }
  $("logsList").innerHTML = logs
    .map(
      (g) => `
    <div class="log-row">
      <div>
        <strong>${escapeHtml(g.target_name)}</strong>：${g.old_value !== null ? fmtMoney(g.old_value) : "-"} → <strong>${fmtMoney(g.new_value)}</strong>
        <span class="mini-tag">${escapeHtml(g.source)}</span>
        ${g.note ? `<span style="color:#847266;margin-left:6px;">${escapeHtml(g.note)}</span>` : ""}
      </div>
      <span style="color:#847266;font-size:11.5px;">${new Date(g.created_at).toLocaleString()}</span>
    </div>`
    )
    .join("");
}

/* ---------------- CRUD 弹窗 ---------------- */

function openAssetModal(item = null) {
  const cats = Object.entries(ASSET_CATEGORIES)
    .map(([k, v]) => `<option value="${k}" ${item?.category === k ? "selected" : ""}>${v.emoji} ${v.label}</option>`)
    .join("");

  openModal(
    item ? "编辑资产绝对值与演进规则" : "新增家庭资产项",
    `
    <form id="assetForm" class="form-grid">
      <div class="form-field full"><label>资产名称</label><input name="name" required value="${escapeHtml(item?.name || "")}" placeholder="如：活期与余额宝 / 宽基指数基金"/></div>
      <div class="form-field"><label>分类</label><select name="category">${cats}</select></div>
      <div class="form-field"><label>当前绝对值余额（元）</label><input name="balance" type="number" step="0.01" required value="${item?.balance ?? 100000}"/></div>
      <div class="form-field"><label>预期年化收益率（%）</label><input name="annual_return_rate" type="number" step="0.1" value="${item?.annual_return_rate ?? 3.0}"/></div>
      <div class="form-field"><label>每月预设增减/定投（元）</label><input name="monthly_delta" type="number" step="100" value="${item?.monthly_delta ?? 0}"/></div>
      <div class="form-field"><label>参与自动演进</label><select name="auto_accrue"><option value="1" ${(item?.auto_accrue ?? 1) == 1 ? "selected" : ""}>是（按月复利与增减）</option><option value="0" ${item?.auto_accrue == 0 ? "selected" : ""}>否</option></select></div>
      <div class="form-field"><label>是否流动资产（计入躺平池）</label><select name="is_liquid"><option value="1" ${(item?.is_liquid ?? 1) == 1 ? "selected" : ""}>是（可随时变现）</option><option value="0" ${item?.is_liquid == 0 ? "selected" : ""}>否（如自住房产）</option></select></div>
      <div class="form-field full"><label>备注</label><input name="note" value="${escapeHtml(item?.note || "")}"/></div>
      <div class="form-field full form-actions">
        <button type="button" class="btn" id="cancelM">取消</button>
        <button type="submit" class="btn btn-matcha">${unlocked ? "保存到 D1 云端" : "在沙盒中应用"}</button>
      </div>
    </form>
  `
  );

  $("cancelM").onclick = closeModal;
  $("assetForm").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = {
      id: item?.id,
      name: fd.get("name"),
      category: fd.get("category"),
      balance: Number(fd.get("balance")),
      annual_return_rate: Number(fd.get("annual_return_rate")),
      monthly_delta: Number(fd.get("monthly_delta")),
      auto_accrue: fd.get("auto_accrue") === "1",
      is_liquid: fd.get("is_liquid") === "1",
      note: fd.get("note"),
    };
    await saveItem("assets", payload);
  };
}

function openLiabModal(item = null) {
  const cats = Object.entries(LIABILITY_CATEGORIES)
    .map(([k, v]) => `<option value="${k}" ${item?.category === k ? "selected" : ""}>${v.emoji} ${v.label}</option>`)
    .join("");

  openModal(
    item ? "编辑负债本金与利率" : "新增房贷 / 车贷",
    `
    <form id="liabForm" class="form-grid">
      <div class="form-field full"><label>负债名称</label><input name="name" required value="${escapeHtml(item?.name || "")}" placeholder="如：商业房贷 (LPR)"/></div>
      <div class="form-field"><label>分类</label><select name="category">${cats}</select></div>
      <div class="form-field"><label>当前剩余本金绝对值（元）</label><input name="balance" type="number" step="0.01" required value="${item?.balance ?? 500000}"/></div>
      <div class="form-field"><label>年利率（%）</label><input name="annual_rate" type="number" step="0.05" value="${item?.annual_rate ?? 3.2}"/></div>
      <div class="form-field"><label>剩余还款月数（期）</label><input name="remaining_months" type="number" value="${item?.remaining_months ?? 240}"/></div>
      <div class="form-field"><label>还款方式</label><select name="repayment_method"><option value="equal_payment" ${item?.repayment_method !== "equal_principal" ? "selected" : ""}>等额本息</option><option value="equal_principal" ${item?.repayment_method === "equal_principal" ? "selected" : ""}>等额本金</option></select></div>
      <div class="form-field full"><label>备注</label><input name="note" value="${escapeHtml(item?.note || "")}"/></div>
      <div class="form-field full form-actions">
        <button type="button" class="btn" id="cancelM">取消</button>
        <button type="submit" class="btn btn-peach">${unlocked ? "保存到 D1 云端" : "在沙盒中应用"}</button>
      </div>
    </form>
  `
  );

  $("cancelM").onclick = closeModal;
  $("liabForm").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = {
      id: item?.id,
      name: fd.get("name"),
      category: fd.get("category"),
      balance: Number(fd.get("balance")),
      annual_rate: Number(fd.get("annual_rate")),
      remaining_months: Number(fd.get("remaining_months")),
      repayment_method: fd.get("repayment_method"),
      note: fd.get("note"),
    };
    await saveItem("liabilities", payload);
  };
}

function openCfModal(item = null) {
  openModal(
    item ? "编辑收支 / 一次性事件" : "新增收支 / 灵活机动 / 一次性支付",
    `
    <form id="cfForm" class="form-grid">
      <div class="form-field full"><label>项目名称</label><input name="name" required value="${escapeHtml(item?.name || "")}" placeholder="如：计划换新能源车 / 年度旅行 / 提前还商贷"/></div>
      <div class="form-field"><label>方向</label><select name="direction"><option value="expense" ${item?.direction !== "income" ? "selected" : ""}>支出</option><option value="income" ${item?.direction === "income" ? "selected" : ""}>收入</option></select></div>
      <div class="form-field"><label>类别</label><select name="category">
        <option value="salary" ${item?.category === "salary" ? "selected" : ""}>工资薪金</option>
        <option value="bonus" ${item?.category === "bonus" ? "selected" : ""}>年终奖/奖金</option>
        <option value="rent" ${item?.category === "rent" ? "selected" : ""}>房租/被动收入</option>
        <option value="living" ${item?.category === "living" ? "selected" : ""}>日常开销</option>
        <option value="child" ${item?.category === "child" ? "selected" : ""}>养娃教育</option>
        <option value="insurance" ${item?.category === "insurance" ? "selected" : ""}>保险/物业/车险</option>
        <option value="flexible" ${(item?.category || "flexible") === "flexible" ? "selected" : ""}>灵活机动/大额消费</option>
        <option value="prepay_mortgage" ${item?.category === "prepay_mortgage" ? "selected" : ""}>🏦 提前还房贷（直扣本金）</option>
      </select></div>
      <div class="form-field"><label>金额（元）</label><input name="amount" type="number" step="100" required value="${item?.amount ?? 20000}"/></div>
      <div class="form-field"><label>频率</label><select name="frequency">
        <option value="once" ${(item?.frequency || "once") === "once" ? "selected" : ""}>一次性支付</option>
        <option value="monthly" ${item?.frequency === "monthly" ? "selected" : ""}>每月</option>
        <option value="quarterly" ${item?.frequency === "quarterly" ? "selected" : ""}>每季</option>
        <option value="yearly" ${item?.frequency === "yearly" ? "selected" : ""}>每年</option>
      </select></div>
      <div class="form-field"><label>一次性触发年月（如 2028-06）</label><input name="trigger_ym" value="${escapeHtml(item?.trigger_ym || "")}" placeholder="仅一次性项填写"/></div>
      <div class="form-field"><label>开始年份</label><input name="start_year" type="number" value="${item?.start_year ?? new Date().getFullYear()}"/></div>
      <div class="form-field"><label>结束年份（留空=长期）</label><input name="end_year" type="number" value="${item?.end_year ?? ""}"/></div>
      <div class="form-field"><label>年增长/通胀率（%）</label><input name="growth_rate" type="number" step="0.1" value="${item?.growth_rate ?? 2.0}"/></div>
      <div class="form-field"><label>是否灵活机动项</label><select name="is_flexible"><option value="1" ${(item?.is_flexible ?? 1) == 1 ? "selected" : ""}>是（手紧可削减）</option><option value="0" ${item?.is_flexible == 0 ? "selected" : ""}>否（刚性项）</option></select></div>
      <div class="form-field full"><label>备注</label><input name="note" value="${escapeHtml(item?.note || "")}"/></div>
      <div class="form-field full form-actions">
        <button type="button" class="btn" id="cancelM">取消</button>
        <button type="submit" class="btn btn-sky">${unlocked ? "保存到 D1 云端" : "在沙盒中应用"}</button>
      </div>
    </form>
  `
  );

  $("cancelM").onclick = closeModal;
  $("cfForm").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = {
      id: item?.id,
      name: fd.get("name"),
      direction: fd.get("direction"),
      category: fd.get("category"),
      amount: Number(fd.get("amount")),
      frequency: fd.get("frequency"),
      trigger_ym: fd.get("trigger_ym") || null,
      start_year: Number(fd.get("start_year")),
      end_year: fd.get("end_year") ? Number(fd.get("end_year")) : null,
      growth_rate: Number(fd.get("growth_rate")),
      is_flexible: fd.get("is_flexible") === "1",
      note: fd.get("note"),
    };
    await saveItem("cashflows", payload);
  };
}

async function saveItem(kind, payload) {
  if (unlocked) {
    try {
      await apiFetch(`/api/${kind}`, { method: "POST", body: JSON.stringify(payload) });
      const fresh = await apiFetch("/api/state");
      appState = fresh.data;
      closeModal();
      renderAll();
      showToast("✅ 已写入 Cloudflare D1 数据库");
    } catch (err) {
      showToast(`❌ ${err.message}`);
    }
  } else {
    // 浏览器沙盒体验模式，不污染真实 D1
    const arr = appState[kind];
    if (payload.id) {
      const idx = arr.findIndex((x) => x.id === payload.id);
      if (idx >= 0) arr[idx] = { ...arr[idx], ...payload, auto_accrue: payload.auto_accrue ? 1 : 0, is_liquid: payload.is_liquid === false ? 0 : 1, is_flexible: payload.is_flexible ? 1 : 0 };
    } else {
      arr.push({
        ...payload,
        id: `local_${Date.now()}`,
        auto_accrue: payload.auto_accrue === false ? 0 : 1,
        is_liquid: payload.is_liquid === false ? 0 : 1,
        is_flexible: payload.is_flexible ? 1 : 0,
      });
    }
    closeModal();
    renderAll();
    showToast("✨ 已在体验沙盒更新（点击右上角「连接 D1」可持久化保存）");
  }
}

async function deleteItem(kind, id) {
  if (!confirm("确定删除这一项吗？")) return;
  if (unlocked) {
    try {
      await apiFetch(`/api/${kind}/${encodeURIComponent(id)}`, { method: "DELETE" });
      const fresh = await apiFetch("/api/state");
      appState = fresh.data;
      renderAll();
      showToast("🗑 已从 D1 删除");
    } catch (err) {
      showToast(`❌ ${err.message}`);
    }
  } else {
    appState[kind] = appState[kind].filter((x) => x.id !== id);
    renderAll();
    showToast("🗑 已在沙盒中移除");
  }
}

/* ---------------- 鉴权弹窗 & 自动演进 ---------------- */

function openAuthModal() {
  openModal(
    "🔑 连接 Cloudflare D1 强鉴权密钥",
    `
    <p style="font-size:13px;color:#847266;margin-top:0;">输入你的专属 <code>AI_API_KEY</code>（与豆包 / Gemini / MCP 共用同一把强鉴权密钥），即可在网页端直接修改 D1 绝对值、执行自动演进并生成 24 小时云端分享链接。</p>
    <form id="authForm" class="form-grid">
      <div class="form-field full">
        <label>强鉴权密钥 (AI_API_KEY)</label>
        <input name="key" type="password" required value="${escapeHtml(getApiKey())}" placeholder="粘贴你的 Bearer 密钥"/>
      </div>
      <div class="form-field full form-actions">
        ${unlocked ? `<button type="button" class="btn btn-peach" id="btnLogout">退出同步</button>` : ""}
        <button type="submit" class="btn btn-matcha">验证并解锁 D1</button>
      </div>
    </form>
  `
  );
  if ($("btnLogout")) {
    $("btnLogout").onclick = () => {
      localStorage.removeItem(LS_KEY);
      unlocked = false;
      updateAuthUi();
      closeModal();
      showToast("已切换回体验沙盒模式");
    };
  }
  $("authForm").onsubmit = async (e) => {
    e.preventDefault();
    const key = new FormData(e.target).get("key").trim();
    localStorage.setItem(LS_KEY, key);
    try {
      await apiFetch("/api/verify", { method: "POST" });
      unlocked = true;
      const fresh = await apiFetch("/api/state");
      appState = fresh.data;
      updateAuthUi();
      renderAll();
      closeModal();
      showToast("🎉 D1 云端已解锁，所有修改将实时落库！");
    } catch (err) {
      localStorage.removeItem(LS_KEY);
      unlocked = false;
      updateAuthUi();
      showToast(`❌ ${err.message}`);
    }
  };
}

function openAccrueModal() {
  if (!unlocked) {
    showToast("请先点击右上角「🔑 连接 D1」解锁后再执行云端自动演进");
    openAuthModal();
    return;
  }
  openModal(
    "⚡ 按预设自动演进 D1 余额",
    `
    <p style="font-size:13px;color:#847266;margin-top:0;">按每项资产的预期年化收益、每月定投增减额，以及房贷/车贷还款计划，自动推进并更新 D1 数据库中的绝对值余额。</p>
    <form id="accrueForm" class="form-grid">
      <div class="form-field full">
        <label>推进月数（留空=按上次演进时间自动补齐至本月）</label>
        <input name="months" type="number" min="1" max="60" placeholder="例如填 1 推进 1 个月，或留空自动补齐"/>
      </div>
      <div class="form-field full form-actions">
        <button type="button" class="btn" id="cancelM">取消</button>
        <button type="submit" class="btn btn-cream">立即演进并写入 D1</button>
      </div>
    </form>
  `
  );
  $("cancelM").onclick = closeModal;
  $("accrueForm").onsubmit = async (e) => {
    e.preventDefault();
    const raw = new FormData(e.target).get("months");
    const months = raw ? Number(raw) : null;
    try {
      const res = await apiFetch("/api/accrue", { method: "POST", body: JSON.stringify({ months }) });
      const fresh = await apiFetch("/api/state");
      appState = fresh.data;
      renderAll();
      closeModal();
      showToast(res.data.monthsApplied > 0 ? `⚡ 已自动演进 ${res.data.monthsApplied} 个月并落库！` : res.data.message);
    } catch (err) {
      showToast(`❌ ${err.message}`);
    }
  };
}

/* ---------------- 24小时只读分享链接 & 精美卡通分享图 (PNG) ---------------- */

async function renderPosterDataUrl(shareUrl = "") {
  const s = lastBaseProj.summary;
  const pts = lastBaseProj.timeline;
  const canvas = document.createElement("canvas");
  const W = 750;
  const H = 1260;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  // 暖奶油纸背景
  ctx.fillStyle = "#FDF8F0";
  ctx.fillRect(0, 0, W, H);

  // 细微点阵
  ctx.fillStyle = "#ECE0CE";
  for (let x = 20; x < W; x += 28) {
    for (let y = 20; y < H; y += 28) {
      ctx.beginPath();
      ctx.arc(x, y, 1.3, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const drawRoundRect = (x, y, w, h, r, fill, stroke = "#4A3B32", lw = 3, shadow = true) => {
    if (shadow) {
      ctx.fillStyle = "#E6DAC8";
      ctx.beginPath();
      ctx.roundRect(x + 6, y + 6, w, h, r);
      ctx.fill();
    }
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fill();
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lw;
      ctx.stroke();
    }
  };

  // 顶部标题
  ctx.fillStyle = "#4A3B32";
  ctx.font = "900 38px 'PingFang SC', sans-serif";
  ctx.fillText("🏡 小家躺多久 · 财富推演战报", 44, 78);
  ctx.fillStyle = "#847266";
  ctx.font = "600 21px 'PingFang SC', sans-serif";
  ctx.fillText(`${s.householdName} · ${s.currentAge}岁 → 未来${s.projectionYears}年推演`, 46, 114);

  // 嵌入卡通主视觉插画
  drawRoundRect(44, 138, 662, 340, 26, "#FFFDF9");
  try {
    const img = $("heroImg");
    if (img && img.complete && img.naturalWidth > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(47, 141, 656, 334, 23);
      ctx.clip();
      ctx.drawImage(img, 47, 141, 656, 334);
      ctx.restore();
    }
  } catch {}

  // 核心“躺平年限”大卡
  drawRoundRect(44, 504, 662, 188, 24, "#FFF4D1");
  ctx.fillStyle = "#7D685A";
  ctx.font = "700 22px 'PingFang SC', sans-serif";
  ctx.fillText("如果今天立刻停止打工，小家还能惬意躺平：", 74, 550);
  ctx.fillStyle = "#4A3B32";
  ctx.font = "900 54px 'PingFang SC', sans-serif";
  ctx.fillText(s.lieFlat.text, 74, 622);
  ctx.fillStyle = "#4C9A6E";
  ctx.font = "800 24px 'PingFang SC', sans-serif";
  ctx.fillText(`${s.rank.badge} 段位：${s.rank.title}`, 74, 666);

  // 4格 KPI
  const kpis = [
    { label: "总资产", val: fmtMoney(s.initTotalAssets), bg: "#FFFDF9" },
    { label: "总负债", val: fmtMoney(s.initLiabilities), bg: "#FFE7DF" },
    { label: "当前净资产", val: fmtMoney(s.initNetWorth), bg: "#E1F4E7" },
    { label: "自由躺平(FIRE)", val: s.fireYear ? `${s.fireYear}年(${s.fireAge}岁)` : `>${s.projectionYears}年`, bg: "#E3F2FC" },
  ];
  kpis.forEach((k, i) => {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const kx = 44 + col * 340;
    const ky = 716 + row * 106;
    drawRoundRect(kx, ky, 322, 88, 18, k.bg, "#4A3B32", 2.5, true);
    ctx.fillStyle = "#847266";
    ctx.font = "700 19px 'PingFang SC', sans-serif";
    ctx.fillText(k.label, kx + 20, ky + 32);
    ctx.fillStyle = "#4A3B32";
    ctx.font = "900 30px 'PingFang SC', sans-serif";
    ctx.fillText(k.val, kx + 20, ky + 70);
  });

  // 迷你净资产走势图
  drawRoundRect(44, 944, 662, 206, 22, "#FFFDF9");
  ctx.fillStyle = "#4A3B32";
  ctx.font = "800 22px 'PingFang SC', sans-serif";
  ctx.fillText(`📈 未来 ${s.projectionYears} 年净资产走势（期末 ${fmtMoney(s.endNetWorth)}）`, 70, 984);

  if (pts.length > 1) {
    const gx = 74, gy = 1004, gw = 600, gh = 114;
    const maxV = Math.max(100000, ...pts.map((p) => p.netWorth));
    const minV = Math.min(0, ...pts.map((p) => p.netWorth));
    ctx.beginPath();
    pts.forEach((p, i) => {
      const px = gx + (i / (pts.length - 1)) * gw;
      const py = gy + gh - ((p.netWorth - minV) / (maxV - minV || 1)) * gh;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.strokeStyle = "#4C9A6E";
    ctx.lineWidth = 5;
    ctx.lineCap = "round";
    ctx.stroke();

    ctx.fillStyle = "#847266";
    ctx.font = "600 17px 'PingFang SC', sans-serif";
    ctx.fillText(`${pts[0].year}年`, gx, gy + gh + 22);
    ctx.fillText(`${pts[pts.length - 1].year}年`, gx + gw - 58, gy + gh + 22);
  }

  // 底部落款与24h只读链接提示
  ctx.fillStyle = "#847266";
  ctx.font = "600 18px 'PingFang SC', sans-serif";
  ctx.fillText(
    shareUrl ? `🔗 24小时有效只读链接：${shareUrl}` : `✨ 由「小家躺多久」wealth.superunderspin.com 生成`,
    44,
    1202
  );
  ctx.font = "600 16px 'PingFang SC', sans-serif";
  ctx.fillText(`生成时间：${new Date().toLocaleString()} · 仅供家庭财务规划参考`, 44, 1232);

  return canvas.toDataURL("image/png");
}

async function openSharePosterModal() {
  let shareUrl = readOnlyShare ? location.href : "";
  if (!readOnlyShare && unlocked) {
    try {
      const res = await apiFetch("/api/share", {
        method: "POST",
        body: JSON.stringify({ title: `${appState.household.name} · 资产推演战报`, scenario: { years: projectionYears } }),
      });
      shareUrl = res.data.share_url;
    } catch (err) {
      showToast(`生成云端链接失败，已为你生成本地分享图：${err.message}`);
    }
  }

  const dataUrl = await renderPosterDataUrl(shareUrl);
  openModal(
    "📸 24小时只读分享与精美战报图",
    `
    ${
      shareUrl
        ? `<div style="margin-bottom:10px;">
            <div style="font-size:12.5px;font-weight:700;color:#4c9a6e;margin-bottom:4px;">✅ 1天（24小时）有效只读分享链接（期间可重复打开）：</div>
            <div class="code-line" id="shareLinkBox">${escapeHtml(shareUrl)}</div>
            <button class="btn btn-sm btn-sky" id="btnCopyLink" style="margin-top:6px;">📋 复制分享链接</button>
          </div>`
        : `<p style="font-size:12.5px;color:#847266;margin:0 0 8px;">当前为体验沙盒，已直接生成本地战报图；点击右上角「🔑 连接 D1」后还可同时生成 24 小时有效的云端只读链接。</p>`
    }
    <img class="share-preview-img" src="${dataUrl}" alt="小家躺多久分享战报图" />
    <div class="form-actions">
      <a class="btn btn-peach" href="${dataUrl}" download="小家躺多久-财富战报.png" style="text-decoration:none;">⬇️ 保存高清分享图 (PNG)</a>
    </div>
  `
  );

  if ($("btnCopyLink")) {
    $("btnCopyLink").onclick = async () => {
      await navigator.clipboard.writeText(shareUrl);
      showToast("📋 已复制 24 小时只读分享链接");
    };
  }
}

/* ---------------- 事件绑定 ---------------- */

function bindEvents() {
  $("modalClose").onclick = closeModal;
  $("modalBackdrop").onclick = (e) => {
    if (e.target === $("modalBackdrop")) closeModal();
  };

  $("btnAuth").onclick = openAuthModal;
  $("btnAccrue").onclick = openAccrueModal;
  $("btnShare").onclick = openSharePosterModal;
  $("btnAddAsset").onclick = () => openAssetModal(null);
  $("btnAddLiab").onclick = () => openLiabModal(null);
  $("btnAddCf").onclick = () => openCfModal(null);

  $("yearsRange").oninput = (e) => {
    projectionYears = Number(e.target.value);
    $("yearsVal").textContent = projectionYears;
    renderAll();
  };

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
loadInitialData().catch((err) => {
  showToast(`加载失败：${err.message}`);
});
