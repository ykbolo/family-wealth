import { calcMonthlyLoanStep, runHouseholdProjection } from "./shared/projection.mjs";

const SHARE_TTL_MS = 24 * 60 * 60 * 1000; // 1天（24小时）有效，可重复只读访问并生成分享图
const DEFAULT_HH = "default";

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "*";
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, Mcp-Session-Id",
    "Access-Control-Max-Age": "86400",
  };
}

function json(data, status = 200, request = null, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...(request ? corsHeaders(request) : {}),
      ...extra,
    },
  });
}

async function sha256Bytes(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return new Uint8Array(buf);
}

/** 常量时间密钥比对（防时序攻击） */
async function verifyApiKey(request, env) {
  const expected = env.AI_API_KEY;
  if (!expected) return { ok: false, reason: "服务端尚未配置 AI_API_KEY Secret" };

  const auth = request.headers.get("Authorization") || "";
  let provided = "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    provided = auth.slice(7).trim();
  } else if (request.headers.get("X-API-Key")) {
    provided = request.headers.get("X-API-Key").trim();
  } else {
    const url = new URL(request.url);
    if (url.searchParams.get("api_key")) {
      provided = url.searchParams.get("api_key").trim();
    }
  }

  if (!provided) return { ok: false, reason: "缺少鉴权密钥（请通过 Authorization: Bearer <KEY> 或 X-API-Key 传入）" };

  const [a, b] = await Promise.all([sha256Bytes(provided), sha256Bytes(expected)]);
  const equal = crypto.subtle.timingSafeEqual ? crypto.subtle.timingSafeEqual(a, b) : a.every((v, i) => v === b[i]);
  return equal ? { ok: true } : { ok: false, reason: "鉴权密钥无效" };
}

function randomId(prefix) {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${hex}`;
}

async function loadHouseholdState(db, householdId = DEFAULT_HH) {
  const hh = await db.prepare("SELECT * FROM households WHERE id = ?").bind(householdId).first();
  if (!hh) return null;
  const [assetsRes, liabRes, cfRes, logsRes] = await Promise.all([
    db.prepare("SELECT * FROM assets WHERE household_id = ? ORDER BY is_liquid DESC, balance DESC").bind(householdId).all(),
    db.prepare("SELECT * FROM liabilities WHERE household_id = ? ORDER BY annual_rate DESC, balance DESC").bind(householdId).all(),
    db.prepare("SELECT * FROM cashflows WHERE household_id = ? ORDER BY direction DESC, frequency ASC, amount DESC").bind(householdId).all(),
    db.prepare("SELECT * FROM balance_logs WHERE household_id = ? ORDER BY created_at DESC LIMIT 30").bind(householdId).all(),
  ]);
  return {
    household: {
      id: hh.id,
      name: hh.name,
      current_age: hh.current_age,
      retire_age: hh.retire_age,
      target_age: hh.target_age,
      inflation_rate: hh.inflation_rate,
      city_tier: hh.city_tier,
      last_accrued_at: hh.last_accrued_at,
      updated_at: hh.updated_at,
    },
    assets: assetsRes.results || [],
    liabilities: liabRes.results || [],
    cashflows: cfRes.results || [],
    logs: logsRes.results || [],
  };
}

async function logBalanceChange(db, { householdId, targetType, targetId, targetName, oldValue, newValue, source, note }) {
  await db
    .prepare(
      `INSERT INTO balance_logs (id, household_id, target_type, target_id, target_name, old_value, new_value, source, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      randomId("log"),
      householdId,
      targetType,
      targetId,
      targetName,
      oldValue ?? null,
      Number(newValue),
      source,
      note || "",
      new Date().toISOString()
    )
    .run();
}

/** 按预设自动自增/自减演进 N 个月并写回 D1 绝对值 */
async function applyAutoAccrue(db, householdId = DEFAULT_HH, monthsOverride = null, source = "auto_accrue") {
  const state = await loadHouseholdState(db, householdId);
  if (!state) throw new Error("家庭档案不存在");

  const now = new Date();
  let monthsToRun = 0;
  if (monthsOverride !== null && monthsOverride !== undefined) {
    monthsToRun = Math.min(60, Math.max(0, Math.floor(Number(monthsOverride))));
  } else {
    const last = new Date(state.household.last_accrued_at || now.toISOString());
    monthsToRun = Math.max(0, (now.getUTCFullYear() - last.getUTCFullYear()) * 12 + (now.getUTCMonth() - last.getUTCMonth()));
  }

  if (monthsToRun <= 0) {
    return { monthsApplied: 0, message: "当前已是最新月份，无需重复自动结算", changes: [] };
  }

  const nowIso = now.toISOString();
  const changes = [];

  for (const asset of state.assets) {
    if (Number(asset.auto_accrue) !== 1) continue;
    const oldVal = Number(asset.balance || 0);
    let cur = oldVal;
    const monthlyRate = Number(asset.annual_return_rate || 0) / 100 / 12;
    const monthlyDelta = Number(asset.monthly_delta || 0);
    for (let i = 0; i < monthsToRun; i++) {
      cur = Math.max(0, cur + cur * monthlyRate + monthlyDelta);
    }
    const newVal = Math.round(cur * 100) / 100;
    if (Math.abs(newVal - oldVal) >= 0.01) {
      await db.prepare("UPDATE assets SET balance = ?, updated_at = ? WHERE id = ? AND household_id = ?").bind(newVal, nowIso, asset.id, householdId).run();
      await logBalanceChange(db, {
        householdId,
        targetType: "asset",
        targetId: asset.id,
        targetName: asset.name,
        oldValue: oldVal,
        newValue: newVal,
        source,
        note: `自动演进 ${monthsToRun} 个月（年化 ${asset.annual_return_rate}%，月增减 ¥${monthlyDelta}）`,
      });
      changes.push({ type: "asset", name: asset.name, oldValue: oldVal, newValue: newVal });
    }
  }

  for (const loan of state.liabilities) {
    if (Number(loan.auto_accrue) !== 1 || Number(loan.balance) <= 0) continue;
    const oldVal = Number(loan.balance || 0);
    let cur = oldVal;
    let rem = Number(loan.remaining_months || 0);
    for (let i = 0; i < monthsToRun; i++) {
      const step = calcMonthlyLoanStep(cur, loan.annual_rate, rem, loan.repayment_method);
      cur = step.nextBalance;
      rem = step.nextMonths;
    }
    const newVal = Math.round(cur * 100) / 100;
    if (Math.abs(newVal - oldVal) >= 0.01) {
      await db
        .prepare("UPDATE liabilities SET balance = ?, remaining_months = ?, updated_at = ? WHERE id = ? AND household_id = ?")
        .bind(newVal, rem, nowIso, loan.id, householdId)
        .run();
      await logBalanceChange(db, {
        householdId,
        targetType: "liability",
        targetId: loan.id,
        targetName: loan.name,
        oldValue: oldVal,
        newValue: newVal,
        source,
        note: `自动还款扣减 ${monthsToRun} 期（剩余 ${rem} 期）`,
      });
      changes.push({ type: "liability", name: loan.name, oldValue: oldVal, newValue: newVal, remainingMonths: rem });
    }
  }

  await db.prepare("UPDATE households SET last_accrued_at = ?, updated_at = ? WHERE id = ?").bind(nowIso, nowIso, householdId).run();
  return { monthsApplied: monthsToRun, changes };
}

/** 统一业务动作（供前端 API、OpenAPI REST、MCP Tool 三端复用） */
async function setAssetBalance(db, params, source = "ai") {
  const householdId = params.household_id || DEFAULT_HH;
  const nowIso = new Date().toISOString();
  const balance = Number(params.balance);
  if (!Number.isFinite(balance) || balance < 0) throw new Error("balance 必须为非负数字（单位：元）");

  let existing = null;
  if (params.id) {
    existing = await db.prepare("SELECT * FROM assets WHERE id = ? AND household_id = ?").bind(params.id, householdId).first();
  }
  if (!existing && params.name) {
    existing = await db
      .prepare("SELECT * FROM assets WHERE household_id = ? AND (name = ? OR name LIKE ?)")
      .bind(householdId, params.name, `%${params.name}%`)
      .first();
  }

  if (existing) {
    const newName = params.name || existing.name;
    const newCat = params.category || existing.category;
    const newRate = params.annual_return_rate !== undefined ? Number(params.annual_return_rate) : existing.annual_return_rate;
    const newDelta = params.monthly_delta !== undefined ? Number(params.monthly_delta) : existing.monthly_delta;
    const newAuto = params.auto_accrue !== undefined ? (params.auto_accrue ? 1 : 0) : existing.auto_accrue;
    const newLiquid = params.is_liquid !== undefined ? (params.is_liquid ? 1 : 0) : existing.is_liquid;
    const newNote = params.note !== undefined ? String(params.note) : existing.note;

    await db
      .prepare(
        `UPDATE assets SET name=?, category=?, balance=?, annual_return_rate=?, monthly_delta=?, auto_accrue=?, is_liquid=?, note=?, updated_at=?
         WHERE id=? AND household_id=?`
      )
      .bind(newName, newCat, balance, newRate, newDelta, newAuto, newLiquid, newNote, nowIso, existing.id, householdId)
      .run();

    await logBalanceChange(db, {
      householdId,
      targetType: "asset",
      targetId: existing.id,
      targetName: newName,
      oldValue: existing.balance,
      newValue: balance,
      source,
      note: params.reason || params.note || "更新绝对值余额",
    });

    return { action: "updated", id: existing.id, name: newName, oldBalance: existing.balance, newBalance: balance };
  } else {
    if (!params.name) throw new Error("新增资产必须提供 name");
    const id = params.id || randomId("a");
    const cat = params.category || "other";
    const isLiquid = params.is_liquid !== undefined ? (params.is_liquid ? 1 : 0) : cat === "property" ? 0 : 1;
    await db
      .prepare(
        `INSERT INTO assets (id, household_id, name, category, balance, annual_return_rate, monthly_delta, auto_accrue, is_liquid, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        householdId,
        params.name,
        cat,
        balance,
        Number(params.annual_return_rate ?? 2.5),
        Number(params.monthly_delta ?? 0),
        params.auto_accrue === false ? 0 : 1,
        isLiquid,
        params.note || "",
        nowIso
      )
      .run();

    await logBalanceChange(db, {
      householdId,
      targetType: "asset",
      targetId: id,
      targetName: params.name,
      oldValue: 0,
      newValue: balance,
      source,
      note: params.reason || "新增资产项",
    });

    return { action: "created", id, name: params.name, oldBalance: 0, newBalance: balance };
  }
}

async function setLiabilityBalance(db, params, source = "ai") {
  const householdId = params.household_id || DEFAULT_HH;
  const nowIso = new Date().toISOString();
  const balance = Number(params.balance);
  if (!Number.isFinite(balance) || balance < 0) throw new Error("balance 必须为非负数字（单位：元）");

  let existing = null;
  if (params.id) {
    existing = await db.prepare("SELECT * FROM liabilities WHERE id = ? AND household_id = ?").bind(params.id, householdId).first();
  }
  if (!existing && params.name) {
    existing = await db
      .prepare("SELECT * FROM liabilities WHERE household_id = ? AND (name = ? OR name LIKE ?)")
      .bind(householdId, params.name, `%${params.name}%`)
      .first();
  }

  if (existing) {
    const newName = params.name || existing.name;
    const newCat = params.category || existing.category;
    const newRate = params.annual_rate !== undefined ? Number(params.annual_rate) : existing.annual_rate;
    const newMonths = params.remaining_months !== undefined ? Number(params.remaining_months) : existing.remaining_months;
    const newMethod = params.repayment_method || existing.repayment_method;
    const newAuto = params.auto_accrue !== undefined ? (params.auto_accrue ? 1 : 0) : existing.auto_accrue;
    const newNote = params.note !== undefined ? String(params.note) : existing.note;

    await db
      .prepare(
        `UPDATE liabilities SET name=?, category=?, balance=?, annual_rate=?, remaining_months=?, repayment_method=?, auto_accrue=?, note=?, updated_at=?
         WHERE id=? AND household_id=?`
      )
      .bind(newName, newCat, balance, newRate, newMonths, newMethod, newAuto, newNote, nowIso, existing.id, householdId)
      .run();

    await logBalanceChange(db, {
      householdId,
      targetType: "liability",
      targetId: existing.id,
      targetName: newName,
      oldValue: existing.balance,
      newValue: balance,
      source,
      note: params.reason || params.note || "更新负债剩余本金",
    });

    return { action: "updated", id: existing.id, name: newName, oldBalance: existing.balance, newBalance: balance };
  } else {
    if (!params.name) throw new Error("新增负债必须提供 name");
    const id = params.id || randomId("l");
    await db
      .prepare(
        `INSERT INTO liabilities (id, household_id, name, category, balance, annual_rate, remaining_months, repayment_method, auto_accrue, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        householdId,
        params.name,
        params.category || "other",
        balance,
        Number(params.annual_rate ?? 3.2),
        Number(params.remaining_months ?? 120),
        params.repayment_method || "equal_payment",
        params.auto_accrue === false ? 0 : 1,
        params.note || "",
        nowIso
      )
      .run();

    await logBalanceChange(db, {
      householdId,
      targetType: "liability",
      targetId: id,
      targetName: params.name,
      oldValue: 0,
      newValue: balance,
      source,
      note: params.reason || "新增负债项",
    });

    return { action: "created", id, name: params.name, oldBalance: 0, newBalance: balance };
  }
}

async function upsertCashflowRule(db, params, source = "ai") {
  const householdId = params.household_id || DEFAULT_HH;
  const nowIso = new Date().toISOString();
  const amount = Number(params.amount);
  if (!Number.isFinite(amount) || amount < 0) throw new Error("amount 必须为非负数字（单位：元）");

  let existing = null;
  if (params.id) {
    existing = await db.prepare("SELECT * FROM cashflows WHERE id = ? AND household_id = ?").bind(params.id, householdId).first();
  }
  if (!existing && params.name) {
    existing = await db
      .prepare("SELECT * FROM cashflows WHERE household_id = ? AND name = ?")
      .bind(householdId, params.name)
      .first();
  }

  const direction = params.direction || existing?.direction || "expense";
  const category = params.category || existing?.category || "flexible";
  const frequency = params.frequency || existing?.frequency || "once";
  const startYear = Number(params.start_year ?? existing?.start_year ?? new Date().getFullYear());
  const endYear = params.end_year !== undefined ? (params.end_year ? Number(params.end_year) : null) : existing?.end_year ?? null;
  const triggerYm = params.trigger_ym !== undefined ? params.trigger_ym : existing?.trigger_ym ?? null;
  const growthRate = Number(params.growth_rate ?? existing?.growth_rate ?? 0);
  const isFlexible = params.is_flexible !== undefined ? (params.is_flexible ? 1 : 0) : existing?.is_flexible ?? 1;
  const note = params.note !== undefined ? String(params.note) : existing?.note ?? "";

  if (existing) {
    const newName = params.name || existing.name;
    await db
      .prepare(
        `UPDATE cashflows SET name=?, direction=?, category=?, amount=?, frequency=?, start_year=?, end_year=?, trigger_ym=?, growth_rate=?, is_flexible=?, note=?, updated_at=?
         WHERE id=? AND household_id=?`
      )
      .bind(newName, direction, category, amount, frequency, startYear, endYear, triggerYm, growthRate, isFlexible, note, nowIso, existing.id, householdId)
      .run();

    await logBalanceChange(db, {
      householdId,
      targetType: "cashflow",
      targetId: existing.id,
      targetName: newName,
      oldValue: existing.amount,
      newValue: amount,
      source,
      note: params.reason || `更新${frequency}收支规则`,
    });
    return { action: "updated", id: existing.id, name: newName, amount, frequency };
  } else {
    if (!params.name) throw new Error("新增收支规则必须提供 name");
    const id = params.id || randomId("c");
    await db
      .prepare(
        `INSERT INTO cashflows (id, household_id, name, direction, category, amount, frequency, start_year, end_year, trigger_ym, growth_rate, is_flexible, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(id, householdId, params.name, direction, category, amount, frequency, startYear, endYear, triggerYm, growthRate, isFlexible, note, nowIso)
      .run();

    await logBalanceChange(db, {
      householdId,
      targetType: "cashflow",
      targetId: id,
      targetName: params.name,
      oldValue: 0,
      newValue: amount,
      source,
      note: params.reason || `新增${frequency}收支项`,
    });
    return { action: "created", id, name: params.name, amount, frequency };
  }
}

async function createShareSnapshot(db, origin, householdId = DEFAULT_HH, title = null, scenario = {}) {
  const state = await loadHouseholdState(db, householdId);
  if (!state) throw new Error("家庭档案不存在");

  const projection = runHouseholdProjection(state, scenario);
  const token = randomId("s");
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + SHARE_TTL_MS).toISOString();
  const shareTitle = title || `${state.household.name} · 资产推演战报`;

  // 清理已过期分享记录，保持数据库整洁
  await db.prepare("DELETE FROM share_links WHERE expires_at < ?").bind(createdAt).run();

  const snapshot = {
    household: state.household,
    assets: state.assets,
    liabilities: state.liabilities,
    cashflows: state.cashflows,
    projection,
  };

  await db
    .prepare(
      `INSERT INTO share_links (token, household_id, title, snapshot_json, summary_json, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(token, householdId, shareTitle, JSON.stringify(snapshot), JSON.stringify(projection.summary), createdAt, expiresAt)
    .run();

  return {
    token,
    title: shareTitle,
    share_url: `${origin}/?share=${token}`,
    valid_hours: 24,
    expires_at: expiresAt,
    summary: projection.summary,
  };
}

/* ---------------- MCP Server (Streamable HTTP JSON-RPC 2.0) ---------------- */

const MCP_TOOLS = [
  {
    name: "get_wealth_overview",
    description: "获取《小家躺多久》D1数据库中的当前家庭资产、负债、收支规则与未来25年推演结论（含立即躺平年限、FIRE年份、段位与近期变更日志）。",
    inputSchema: {
      type: "object",
      properties: {
        years: { type: "number", description: "推演年数（默认25，范围5-40）" },
      },
    },
  },
  {
    name: "set_asset_balance",
    description: "直接修改或新增某项家庭资产的D1绝对值余额（单位：元）。可按资产名称模糊匹配已有项（如“活期与余额宝”“宽基指数基金组合”），并自动写入修改审计日志。",
    inputSchema: {
      type: "object",
      required: ["name", "balance"],
      properties: {
        id: { type: "string", description: "可选，资产ID" },
        name: { type: "string", description: "资产名称，如 活期与余额宝 / 宽基指数基金组合 / 黄金" },
        balance: { type: "number", description: "最新绝对值余额（元），如 380000" },
        category: { type: "string", enum: ["cash", "deposit", "fund", "stock", "gold", "provident", "property", "other"] },
        annual_return_rate: { type: "number", description: "可选，预期年化收益率（%），如 6.5" },
        monthly_delta: { type: "number", description: "可选，每月预设自动增减额（元），如定投 +4000" },
        auto_accrue: { type: "boolean", description: "是否参与按月自动复利/增减演进" },
        reason: { type: "string", description: "本次修改说明（记录到审计日志）" },
      },
    },
  },
  {
    name: "set_liability_balance",
    description: "直接修改或新增某项家庭负债的D1绝对值剩余本金（单位：元），如提前还房贷后更新商业房贷余额。",
    inputSchema: {
      type: "object",
      required: ["name", "balance"],
      properties: {
        id: { type: "string", description: "可选，负债ID" },
        name: { type: "string", description: "负债名称，如 商业房贷 / 公积金房贷 / 新能源车贷" },
        balance: { type: "number", description: "最新剩余本金绝对值（元）" },
        category: { type: "string", enum: ["mortgage_commercial", "mortgage_provident", "car_loan", "consumer_loan", "other"] },
        annual_rate: { type: "number", description: "可选，年利率（%），如 3.1" },
        remaining_months: { type: "number", description: "可选，剩余还款月数" },
        repayment_method: { type: "string", enum: ["equal_payment", "equal_principal"] },
        reason: { type: "string", description: "本次修改说明" },
      },
    },
  },
  {
    name: "upsert_cashflow_rule",
    description: "新增或更新家庭收支/一次性大额支付/灵活机动项规则（支持每月、每季、每年、一次性支付及提前还房贷事件）。",
    inputSchema: {
      type: "object",
      required: ["name", "amount", "direction", "frequency"],
      properties: {
        name: { type: "string", description: "项目名称，如 买新能源车 / 年终奖 / 提前还商贷 / 孩子夏令营" },
        direction: { type: "string", enum: ["income", "expense"], description: "收入(income)或支出(expense)" },
        category: {
          type: "string",
          enum: ["salary", "bonus", "rent", "living", "child", "elder", "insurance", "flexible", "prepay_mortgage", "other"],
        },
        amount: { type: "number", description: "单次金额（元）" },
        frequency: { type: "string", enum: ["monthly", "quarterly", "yearly", "once"], description: "频率：monthly/quarterly/yearly/once(一次性)" },
        start_year: { type: "number", description: "开始年份，如 2026" },
        end_year: { type: "number", description: "结束年份（可选）" },
        trigger_ym: { type: "string", description: "当 frequency=once 时的触发年月，如 2028-06" },
        growth_rate: { type: "number", description: "年增长或通胀率（%）" },
        is_flexible: { type: "boolean", description: "是否为灵活机动项（手紧时可削减）" },
        note: { type: "string", description: "备注" },
      },
    },
  },
  {
    name: "apply_auto_accrue",
    description: "根据预设收益率、每月定投增减和房贷还款计划，自动把 D1 数据库中的资产和负债绝对值推进结算到当前月份（或指定推进月数）。",
    inputSchema: {
      type: "object",
      properties: {
        months: { type: "number", description: "可选，指定推进的月数；不传则按上次结算时间自动补齐到本月" },
      },
    },
  },
  {
    name: "run_scenario_projection",
    description: "在不改库的前提下进行压力测试或 A/B 方案对比推演（如降薪、利率变化、立即提前还贷、关闭灵活机动开销）。",
    inputSchema: {
      type: "object",
      properties: {
        years: { type: "number", description: "推演年数，默认25" },
        salaryMultiplier: { type: "number", description: "薪资系数，如 0.8 表示降薪20%" },
        returnDeltaPct: { type: "number", description: "投资年化收益率变化（百分点），如 -2 表示整体降2%" },
        loanRateDeltaPct: { type: "number", description: "贷款利率变化（百分点），如 -0.5" },
        extraPrepay: { type: "number", description: "模拟立即额外提前还贷金额（元），如 300000" },
        includeFlexible: { type: "boolean", description: "是否包含灵活机动项（false=削减所有机动支出）" },
      },
    },
  },
  {
    name: "create_share_link",
    description: "生成1天（24小时）有效的只读分享链接，用户点开即可浏览卡通家庭资产看板并一键保存精美分享长图（24小时内可重复查看）。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "可选，分享战报标题" },
        years: { type: "number", description: "可选，推演年数（默认25）" },
      },
    },
  },
];

async function executeAiAction(toolName, args, env, origin) {
  switch (toolName) {
    case "get_wealth_overview": {
      const state = await loadHouseholdState(env.DB, DEFAULT_HH);
      const projection = runHouseholdProjection(state, { years: args?.years || 25 });
      return {
        summary: projection.summary,
        milestones: projection.milestones,
        assets: state.assets,
        liabilities: state.liabilities,
        cashflows: state.cashflows,
        recent_logs: state.logs.slice(0, 8),
      };
    }
    case "set_asset_balance": {
      const result = await setAssetBalance(env.DB, args || {}, "mcp");
      const state = await loadHouseholdState(env.DB, DEFAULT_HH);
      const projection = runHouseholdProjection(state, { years: 25 });
      return { result, updated_summary: projection.summary };
    }
    case "set_liability_balance": {
      const result = await setLiabilityBalance(env.DB, args || {}, "mcp");
      const state = await loadHouseholdState(env.DB, DEFAULT_HH);
      const projection = runHouseholdProjection(state, { years: 25 });
      return { result, updated_summary: projection.summary };
    }
    case "upsert_cashflow_rule": {
      const result = await upsertCashflowRule(env.DB, args || {}, "mcp");
      const state = await loadHouseholdState(env.DB, DEFAULT_HH);
      const projection = runHouseholdProjection(state, { years: 25 });
      return { result, updated_summary: projection.summary };
    }
    case "apply_auto_accrue": {
      const result = await applyAutoAccrue(env.DB, DEFAULT_HH, args?.months ?? null, "mcp");
      const state = await loadHouseholdState(env.DB, DEFAULT_HH);
      const projection = runHouseholdProjection(state, { years: 25 });
      return { result, updated_summary: projection.summary };
    }
    case "run_scenario_projection": {
      const state = await loadHouseholdState(env.DB, DEFAULT_HH);
      const baseline = runHouseholdProjection(state, { years: args?.years || 25 });
      const simulated = runHouseholdProjection(state, args || {});
      return {
        baseline_summary: baseline.summary,
        scenario_summary: simulated.summary,
        scenario_milestones: simulated.milestones,
      };
    }
    case "create_share_link": {
      return createShareSnapshot(env.DB, origin, DEFAULT_HH, args?.title || null, { years: args?.years || 25 });
    }
    default:
      throw new Error(`未知工具: ${toolName}`);
  }
}

async function handleMcpRequest(request, env) {
  const auth = await verifyApiKey(request, env);
  if (!auth.ok) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: auth.reason } }, 401, request);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }, 400, request);
  }

  const { id, method, params } = body;
  const origin = new URL(request.url).origin;

  if (method === "initialize") {
    return json(
      {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "xiaojia-tangduojiu-mcp", version: "1.0.0" },
        },
      },
      200,
      request
    );
  }

  if (method === "notifications/initialized" || method === "ping") {
    return json({ jsonrpc: "2.0", id: id ?? null, result: {} }, 200, request);
  }

  if (method === "tools/list") {
    return json({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } }, 200, request);
  }

  if (method === "tools/call") {
    const toolName = params?.name;
    const toolArgs = params?.arguments || {};
    try {
      console.log(JSON.stringify({ message: "mcp tool call", tool: toolName }));
      const output = await executeAiAction(toolName, toolArgs, env, origin);
      return json(
        {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
          },
        },
        200,
        request
      );
    } catch (err) {
      console.error(JSON.stringify({ message: "mcp tool error", tool: toolName, error: err.message }));
      return json(
        {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: `执行失败：${err.message}` }],
          },
        },
        200,
        request
      );
    }
  }

  return json({ jsonrpc: "2.0", id: id ?? null, error: { code: -32601, message: `Method not found: ${method}` } }, 404, request);
}

/** OpenAPI 3.1.0 文档（豆包/扣子插件、Gemini Gems/Custom Actions 直接导入） */
function buildOpenApiSpec(origin) {
  return {
    openapi: "3.1.0",
    info: {
      title: "小家躺多久 · 中国家庭资产推演 AI API",
      version: "1.0.0",
      description: "支持豆包（扣子插件）、Gemini 与任意 AI 助手通过强鉴权读写 Cloudflare D1 家庭资产绝对值，运行未来推演并生成 24 小时有效只读分享链接与分享图页面。",
    },
    servers: [{ url: origin }],
    security: [{ BearerAuth: [] }, { ApiKeyHeader: [] }],
    components: {
      securitySchemes: {
        BearerAuth: { type: "http", scheme: "bearer" },
        ApiKeyHeader: { type: "apiKey", in: "header", name: "X-API-Key" },
      },
    },
    paths: {
      "/api/ai/overview": {
        get: {
          operationId: "getWealthOverview",
          summary: "获取家庭资产负债总览与未来推演结论",
          parameters: [{ name: "years", in: "query", schema: { type: "integer", default: 25 }, description: "推演年数" }],
          responses: { "200": { description: "成功返回家庭资产、负债、收支与推演结果" } },
        },
      },
      "/api/ai/asset": {
        post: {
          operationId: "setAssetBalance",
          summary: "修改或新增某项资产的D1绝对值余额",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["name", "balance"],
                  properties: {
                    name: { type: "string", description: "资产名称，如 活期与余额宝 / 宽基指数基金组合" },
                    balance: { type: "number", description: "最新绝对值余额（元）" },
                    category: { type: "string", enum: ["cash", "deposit", "fund", "stock", "gold", "provident", "property", "other"] },
                    annual_return_rate: { type: "number", description: "预期年化收益率（%）" },
                    monthly_delta: { type: "number", description: "每月预设增减额（元）" },
                    reason: { type: "string", description: "修改备注" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "更新成功并返回最新推演摘要" } },
        },
      },
      "/api/ai/liability": {
        post: {
          operationId: "setLiabilityBalance",
          summary: "修改或新增某项负债（房贷/车贷）的剩余本金绝对值",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["name", "balance"],
                  properties: {
                    name: { type: "string", description: "负债名称，如 商业房贷 / 公积金房贷 / 新能源车贷" },
                    balance: { type: "number", description: "最新剩余本金（元）" },
                    annual_rate: { type: "number", description: "年利率（%）" },
                    remaining_months: { type: "integer", description: "剩余月数" },
                    reason: { type: "string", description: "修改备注" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "更新成功并返回最新推演摘要" } },
        },
      },
      "/api/ai/cashflow": {
        post: {
          operationId: "upsertCashflowRule",
          summary: "新增或修改收支规则（支持一次性大额支出、年付项、灵活机动项、提前还房贷）",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["name", "amount", "direction", "frequency"],
                  properties: {
                    name: { type: "string" },
                    direction: { type: "string", enum: ["income", "expense"] },
                    category: { type: "string", enum: ["salary", "bonus", "rent", "living", "child", "elder", "insurance", "flexible", "prepay_mortgage", "other"] },
                    amount: { type: "number" },
                    frequency: { type: "string", enum: ["monthly", "quarterly", "yearly", "once"] },
                    start_year: { type: "integer" },
                    end_year: { type: "integer" },
                    trigger_ym: { type: "string", description: "一次性事件执行年月，如 2028-06" },
                    is_flexible: { type: "boolean" },
                    note: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "保存成功" } },
        },
      },
      "/api/ai/accrue": {
        post: {
          operationId: "applyAutoAccrue",
          summary: "按预设收益率与月供规则，自动将D1余额演进结算到当前月份",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { months: { type: "integer", description: "可选，指定推进月数" } },
                },
              },
            },
          },
          responses: { "200": { description: "自动结算完成" } },
        },
      },
      "/api/ai/project": {
        post: {
          operationId: "runScenarioProjection",
          summary: "运行压力测试或A/B方案推演对比",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    years: { type: "integer" },
                    salaryMultiplier: { type: "number" },
                    returnDeltaPct: { type: "number" },
                    loanRateDeltaPct: { type: "number" },
                    extraPrepay: { type: "number" },
                    includeFlexible: { type: "boolean" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "推演对比结果" } },
        },
      },
      "/api/ai/share": {
        post: {
          operationId: "createShareLink",
          summary: "生成1天（24小时）有效的只读分享链接（支持网页查看和保存精美分享图）",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    title: { type: "string" },
                    years: { type: "integer" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "返回24小时有效的 share_url 与摘要" } },
        },
      },
    },
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    // 1. OpenAPI 3.1 Schema（豆包/扣子/Gemini 直接导入）
    if (pathname === "/openapi.json" && request.method === "GET") {
      return json(buildOpenApiSpec(url.origin), 200, request);
    }

    // 2. Remote MCP Server 端点
    if (pathname === "/mcp") {
      if (request.method === "GET") {
        return json({ ok: true, name: "xiaojia-tangduojiu-mcp", protocol: "MCP Streamable HTTP (POST JSON-RPC 2.0)" }, 200, request);
      }
      if (request.method === "POST") {
        return handleMcpRequest(request, env);
      }
    }

    // 3. AI 专用强鉴权 REST 端点（豆包/扣子/Gemini Function Calling）
    if (pathname.startsWith("/api/ai/")) {
      const auth = await verifyApiKey(request, env);
      if (!auth.ok) return json({ code: 401, error: auth.reason }, 401, request);

      try {
        const body = request.method === "GET" ? {} : await request.json().catch(() => ({}));
        if (pathname === "/api/ai/overview" && request.method === "GET") {
          const data = await executeAiAction("get_wealth_overview", { years: url.searchParams.get("years") }, env, url.origin);
          return json({ code: 0, data }, 200, request);
        }
        if (pathname === "/api/ai/asset" && request.method === "POST") {
          const data = await executeAiAction("set_asset_balance", body, env, url.origin);
          return json({ code: 0, data }, 200, request);
        }
        if (pathname === "/api/ai/liability" && request.method === "POST") {
          const data = await executeAiAction("set_liability_balance", body, env, url.origin);
          return json({ code: 0, data }, 200, request);
        }
        if (pathname === "/api/ai/cashflow" && request.method === "POST") {
          const data = await executeAiAction("upsert_cashflow_rule", body, env, url.origin);
          return json({ code: 0, data }, 200, request);
        }
        if (pathname === "/api/ai/accrue" && request.method === "POST") {
          const data = await executeAiAction("apply_auto_accrue", body, env, url.origin);
          return json({ code: 0, data }, 200, request);
        }
        if (pathname === "/api/ai/project" && request.method === "POST") {
          const data = await executeAiAction("run_scenario_projection", body, env, url.origin);
          return json({ code: 0, data }, 200, request);
        }
        if (pathname === "/api/ai/share" && request.method === "POST") {
          const data = await executeAiAction("create_share_link", body, env, url.origin);
          return json({ code: 0, data }, 200, request);
        }
        return json({ code: 404, error: "AI 接口不存在" }, 404, request);
      } catch (err) {
        console.error(JSON.stringify({ message: "ai api error", path: pathname, error: err.message }));
        return json({ code: 400, error: err.message }, 400, request);
      }
    }

    // 4. 24小时有效只读分享链接读取（无需鉴权，但仅限未过期快照）
    if (pathname.startsWith("/api/share/") && request.method === "GET") {
      const token = pathname.slice("/api/share/".length).trim();
      if (!token) return json({ code: 400, error: "缺少分享口令" }, 400, request);
      const row = await env.DB.prepare("SELECT * FROM share_links WHERE token = ?").bind(token).first();
      if (!row) return json({ code: 404, error: "分享链接不存在或已过期" }, 404, request);
      if (new Date(row.expires_at).getTime() < Date.now()) {
        await env.DB.prepare("DELETE FROM share_links WHERE token = ?").bind(token).run();
        return json({ code: 410, error: "该分享链接已超过 24 小时有效期" }, 410, request);
      }
      return json(
        {
          code: 0,
          data: {
            token: row.token,
            title: row.title,
            created_at: row.created_at,
            expires_at: row.expires_at,
            snapshot: JSON.parse(row.snapshot_json),
          },
        },
        200,
        request
      );
    }

    // 5. Web 前端业务 API
    if (pathname === "/api/state" && request.method === "GET") {
      const auth = await verifyApiKey(request, env);
      const state = await loadHouseholdState(env.DB, DEFAULT_HH);
      if (!state) return json({ code: 404, error: "未找到家庭档案" }, 404, request);
      // 未鉴权访客默认返回可读体验状态（标注 unlocked: false，避免误改 D1；解锁后可实时写回 D1）
      return json({ code: 0, unlocked: auth.ok, data: state }, 200, request);
    }

    if (pathname === "/api/verify" && request.method === "POST") {
      const auth = await verifyApiKey(request, env);
      return json({ code: auth.ok ? 0 : 401, unlocked: auth.ok, error: auth.ok ? null : auth.reason }, auth.ok ? 200 : 401, request);
    }

    // 以下 Web 写入接口同样强制校验 AI_API_KEY
    if (pathname.startsWith("/api/")) {
      const auth = await verifyApiKey(request, env);
      if (!auth.ok) return json({ code: 401, error: auth.reason }, 401, request);

      try {
        const body = request.method === "DELETE" ? {} : await request.json().catch(() => ({}));

        if (pathname === "/api/household" && request.method === "PUT") {
          const nowIso = new Date().toISOString();
          await env.DB.prepare(
            `UPDATE households SET name=?, current_age=?, retire_age=?, target_age=?, inflation_rate=?, city_tier=?, updated_at=? WHERE id=?`
          )
            .bind(
              body.name || "小满一家",
              Number(body.current_age || 32),
              Number(body.retire_age || 55),
              Number(body.target_age || 65),
              Number(body.inflation_rate ?? 2.0),
              body.city_tier || "新一线",
              nowIso,
              DEFAULT_HH
            )
            .run();
          return json({ code: 0, data: await loadHouseholdState(env.DB, DEFAULT_HH) }, 200, request);
        }

        if (pathname === "/api/assets" && request.method === "POST") {
          const r = await setAssetBalance(env.DB, body, "ui");
          return json({ code: 0, data: r }, 200, request);
        }
        if (pathname.startsWith("/api/assets/") && request.method === "DELETE") {
          const id = pathname.slice("/api/assets/".length);
          await env.DB.prepare("DELETE FROM assets WHERE id = ? AND household_id = ?").bind(id, DEFAULT_HH).run();
          return json({ code: 0, deleted: id }, 200, request);
        }

        if (pathname === "/api/liabilities" && request.method === "POST") {
          const r = await setLiabilityBalance(env.DB, body, "ui");
          return json({ code: 0, data: r }, 200, request);
        }
        if (pathname.startsWith("/api/liabilities/") && request.method === "DELETE") {
          const id = pathname.slice("/api/liabilities/".length);
          await env.DB.prepare("DELETE FROM liabilities WHERE id = ? AND household_id = ?").bind(id, DEFAULT_HH).run();
          return json({ code: 0, deleted: id }, 200, request);
        }

        if (pathname === "/api/cashflows" && request.method === "POST") {
          const r = await upsertCashflowRule(env.DB, body, "ui");
          return json({ code: 0, data: r }, 200, request);
        }
        if (pathname.startsWith("/api/cashflows/") && request.method === "DELETE") {
          const id = pathname.slice("/api/cashflows/".length);
          await env.DB.prepare("DELETE FROM cashflows WHERE id = ? AND household_id = ?").bind(id, DEFAULT_HH).run();
          return json({ code: 0, deleted: id }, 200, request);
        }

        if (pathname === "/api/accrue" && request.method === "POST") {
          const r = await applyAutoAccrue(env.DB, DEFAULT_HH, body.months ?? null, "ui");
          return json({ code: 0, data: r }, 200, request);
        }

        if (pathname === "/api/share" && request.method === "POST") {
          const r = await createShareSnapshot(env.DB, url.origin, DEFAULT_HH, body.title || null, body.scenario || {});
          return json({ code: 0, data: r }, 200, request);
        }

        return json({ code: 404, error: "Not Found" }, 404, request);
      } catch (err) {
        console.error(JSON.stringify({ message: "api error", path: pathname, error: err.message }));
        return json({ code: 400, error: err.message }, 400, request);
      }
    }

    // 6. 静态前端资源
    return env.ASSETS.fetch(request);
  },
};
