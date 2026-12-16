import { calcMonthlyLoanStep, runHouseholdProjection } from "./shared/projection.mjs";

const SHARE_TTL_MS = 24 * 60 * 60 * 1000; // 24小时（1天）有效
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 登录态 30 天有效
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

function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function randomHex(byteLen = 16) {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function randomId(prefix) {
  return `${prefix}_${randomHex(9)}`;
}

async function sha256Bytes(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return new Uint8Array(buf);
}

async function sha256Hex(text) {
  return bytesToHex(await sha256Bytes(text));
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(a, b);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/* ---------------- PBKDF2-SHA256 密码密文存储与校验 ---------------- */

async function hashPassword(password) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, key, 256);
  return `pbkdf2$100000$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(bits))}`;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  const salt = hexToBytes(parts[2]);
  const expected = hexToBytes(parts[3]);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, 256);
  return constantTimeEqual(new Uint8Array(bits), expected);
}

/* ---------------- HMAC-SHA256 无状态 Session 签发与校验 ---------------- */

function base64UrlEncode(str) {
  return btoa(unescape(encodeURIComponent(str))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(b64) {
  const padded = b64.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64.length + 3) % 4);
  return decodeURIComponent(escape(atob(padded)));
}

async function signSessionToken(payload, secret) {
  const data = base64UrlEncode(JSON.stringify(payload));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return `sess_${data}.${bytesToHex(new Uint8Array(sig))}`;
}

async function verifySessionToken(token, secret) {
  if (!token || !token.startsWith("sess_") || !secret) return null;
  const raw = token.slice(5);
  const dot = raw.indexOf(".");
  if (dot < 1) return null;
  const data = raw.slice(0, dot);
  const sigHex = raw.slice(dot + 1);
  if (!/^[0-9a-f]{64}$/.test(sigHex)) return null;

  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expectedSig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  if (!constantTimeEqual(hexToBytes(sigHex), expectedSig)) return null;

  try {
    const payload = JSON.parse(base64UrlDecode(data));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function extractBearer(request) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  if (request.headers.get("X-API-Key")) return request.headers.get("X-API-Key").trim();
  const url = new URL(request.url);
  if (url.searchParams.get("api_key")) return url.searchParams.get("api_key").trim();
  return "";
}

/** 统一多租户鉴权：支持 1) 网页登录 Session 2) 家庭专属 AI Token 3) 全局 Master AI_API_KEY */
async function resolveAuth(request, env) {
  const token = extractBearer(request);
  if (!token) return { ok: false, reason: "请先登录账号，或通过 Authorization: Bearer 传入家庭专属 AI 密钥" };

  // 1. 网页 Session Token
  if (token.startsWith("sess_")) {
    const payload = await verifySessionToken(token, env.AI_API_KEY || "fallback-secret");
    if (!payload) return { ok: false, reason: "登录已过期，请重新登录" };
    return { ok: true, mode: "session", userId: payload.uid, username: payload.username, householdId: payload.hid };
  }

  // 2. 家庭专属 AI Token（存入 users.ai_token_hash）
  if (token.startsWith("xj_u_")) {
    const hash = await sha256Hex(token);
    const user = await env.DB.prepare("SELECT id, username, household_id FROM users WHERE ai_token_hash = ?").bind(hash).first();
    if (!user) return { ok: false, reason: "家庭 AI 密钥无效或已重置" };
    return { ok: true, mode: "ai_token", userId: user.id, username: user.username, householdId: user.household_id };
  }

  // 3. 全局 Master AI_API_KEY（兼容之前生成的密钥，操作 default 家庭）
  if (env.AI_API_KEY) {
    const [a, b] = await Promise.all([sha256Bytes(token), sha256Bytes(env.AI_API_KEY)]);
    if (constantTimeEqual(a, b)) {
      return { ok: true, mode: "master_key", userId: "master", username: "admin", householdId: DEFAULT_HH };
    }
  }

  return { ok: false, reason: "鉴权凭证无效" };
}

/* ---------------- 新家庭初始化（支持新手引导快速值） ---------------- */

async function seedNewHousehold(db, householdId, householdName, quick = null) {
  const now = new Date().toISOString();
  const currentAge = Number(quick?.current_age || 32);
  const retireAge = Number(quick?.retire_age || 55);
  const cityTier = quick?.city_tier || "新一线";

  await db
    .prepare(
      `INSERT INTO households (id, name, pin_hash, current_age, retire_age, target_age, inflation_rate, city_tier, last_accrued_at, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, 65, 2.0, ?, ?, ?, ?)`
    )
    .bind(householdId, householdName, currentAge, retireAge, cityTier, now, now, now)
    .run();

  const liquidTotal = quick?.liquid_assets !== undefined ? Number(quick.liquid_assets) : 500000;
  const cashPart = Math.round(liquidTotal * 0.4);
  const fundPart = Math.max(0, liquidTotal - cashPart);
  const propertyVal = quick?.property_value !== undefined ? Number(quick.property_value) : 2600000;
  const mortgageVal = quick?.mortgage_balance !== undefined ? Number(quick.mortgage_balance) : 1100000;
  const monthlyIncome = quick?.monthly_income !== undefined ? Number(quick.monthly_income) : 32000;
  const monthlyExpense = quick?.monthly_expense !== undefined ? Number(quick.monthly_expense) : 11000;

  const assetRows = [
    [randomId("a"), householdId, "活期与稳健存款", "cash", cashPart, 2.2, 3000, 1, 1, "流动备用金", now],
    [randomId("a"), householdId, "指数基金与投资组合", "fund", fundPart, 6.8, 3000, 1, 1, "长期复利配置", now],
    [randomId("a"), householdId, "公积金账户", "provident", 80000, 1.5, 4000, 1, 1, "双边缴存可抵月供", now],
  ];
  if (propertyVal > 0) {
    assetRows.push([randomId("a"), householdId, "自住房产估值", "property", propertyVal, 1.0, 0, 1, 0, "自住房", now]);
  }
  for (const r of assetRows) {
    await db
      .prepare(
        `INSERT INTO assets (id, household_id, name, category, balance, annual_return_rate, monthly_delta, auto_accrue, is_liquid, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(...r)
      .run();
  }

  if (mortgageVal > 0) {
    await db
      .prepare(
        `INSERT INTO liabilities (id, household_id, name, category, balance, annual_rate, remaining_months, repayment_method, auto_accrue, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(randomId("l"), householdId, "家庭房贷 (LPR)", "mortgage_commercial", mortgageVal, 3.25, 240, "equal_payment", 1, "等额本息", now)
      .run();
  }

  const endWorkYear = new Date().getFullYear() + Math.max(1, retireAge - currentAge);
  const cfRows = [
    [randomId("c"), householdId, "家庭税后月薪合计", "income", "salary", monthlyIncome, "monthly", new Date().getFullYear(), endWorkYear, null, 3.0, 0, "可拆分为夫妻两项", now],
    [randomId("c"), householdId, "日常吃穿住行开销", "expense", "living", monthlyExpense, "monthly", new Date().getFullYear(), 2065, null, 2.0, 0, "随通胀温和增长", now],
    [randomId("c"), householdId, "年度旅行与机动预算", "expense", "flexible", 20000, "yearly", new Date().getFullYear(), 2055, null, 2.0, 1, "灵活机动项，手紧可削减", now],
    [randomId("c"), householdId, "未来换车一次性预算", "expense", "flexible", 200000, "once", new Date().getFullYear() + 4, new Date().getFullYear() + 4, `${new Date().getFullYear() + 4}-06`, 0, 1, "一次性大额支出示例", now],
  ];
  for (const r of cfRows) {
    await db
      .prepare(
        `INSERT INTO cashflows (id, household_id, name, direction, category, amount, frequency, start_year, end_year, trigger_ym, growth_rate, is_flexible, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(...r)
      .run();
  }
}

async function listFamilyPlans(db, realityHid) {
  const res = await db
    .prepare(
      `SELECT id, name, plan_label, is_reality, updated_at, created_at
       FROM households
       WHERE id = ? OR parent_household_id = ?
       ORDER BY is_reality DESC, created_at ASC`
    )
    .bind(realityHid, realityHid)
    .all();
  return (res.results || []).map((r) => ({
    id: r.id,
    plan_label: r.is_reality ? "现实账本" : r.plan_label || "推演方案",
    is_reality: Number(r.is_reality) === 1,
    updated_at: r.updated_at,
  }));
}

async function resolveTargetPlanId(db, realityHid, requestedPlanId) {
  if (!requestedPlanId || requestedPlanId === realityHid) return realityHid;
  const plan = await db
    .prepare("SELECT id FROM households WHERE id = ? AND parent_household_id = ? AND is_reality = 0")
    .bind(requestedPlanId, realityHid)
    .first();
  if (!plan) throw new Error("无权访问该推演方案或方案不存在");
  return plan.id;
}

async function copyRowsFromReality(db, realityHid, targetPlanId) {
  const now = new Date().toISOString();
  const state = await loadHouseholdState(db, realityHid);
  if (!state) throw new Error("现实账本不存在");

  for (const a of state.assets) {
    await db
      .prepare(
        `INSERT INTO assets (id, household_id, name, category, balance, annual_return_rate, monthly_delta, auto_accrue, is_liquid, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(randomId("a"), targetPlanId, a.name, a.category, a.balance, a.annual_return_rate, a.monthly_delta, a.auto_accrue, a.is_liquid, a.note || "", now)
      .run();
  }
  for (const l of state.liabilities) {
    await db
      .prepare(
        `INSERT INTO liabilities (id, household_id, name, category, balance, annual_rate, remaining_months, repayment_method, auto_accrue, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(randomId("l"), targetPlanId, l.name, l.category, l.balance, l.annual_rate, l.remaining_months, l.repayment_method, l.auto_accrue, l.note || "", now)
      .run();
  }
  for (const c of state.cashflows) {
    await db
      .prepare(
        `INSERT INTO cashflows (id, household_id, name, direction, category, amount, frequency, start_year, end_year, trigger_ym, growth_rate, is_flexible, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(randomId("c"), targetPlanId, c.name, c.direction, c.category, c.amount, c.frequency, c.start_year, c.end_year, c.trigger_ym, c.growth_rate, c.is_flexible, c.note || "", now)
      .run();
  }
}

async function cloneRealityToPlan(db, realityHid, customLabel = "") {
  const reality = await db.prepare("SELECT * FROM households WHERE id = ?").bind(realityHid).first();
  if (!reality) throw new Error("现实账本不存在");
  const existing = await listFamilyPlans(db, realityHid);
  const simCount = existing.filter((p) => !p.is_reality).length;
  if (simCount >= 10) throw new Error("最多支持创建 10 个自定义推演方案");

  const planId = randomId("plan");
  const label = String(customLabel || "").trim() || `推演 ${simCount + 1}`;
  const now = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO households (id, name, pin_hash, current_age, retire_age, target_age, inflation_rate, city_tier, last_accrued_at, created_at, updated_at, is_reality, parent_household_id, plan_label)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    )
    .bind(planId, reality.name, reality.current_age, reality.retire_age, reality.target_age, reality.inflation_rate, reality.city_tier, now, now, now, realityHid, label)
    .run();

  await copyRowsFromReality(db, realityHid, planId);
  return { id: planId, plan_label: label, is_reality: false };
}

async function syncPlanFromReality(db, realityHid, planId) {
  const verifiedId = await resolveTargetPlanId(db, realityHid, planId);
  if (verifiedId === realityHid) throw new Error("现实账本无需同步自身");
  const reality = await db.prepare("SELECT * FROM households WHERE id = ?").bind(realityHid).first();
  const now = new Date().toISOString();

  await db.prepare("DELETE FROM assets WHERE household_id = ?").bind(verifiedId).run();
  await db.prepare("DELETE FROM liabilities WHERE household_id = ?").bind(verifiedId).run();
  await db.prepare("DELETE FROM cashflows WHERE household_id = ?").bind(verifiedId).run();
  await db
    .prepare("UPDATE households SET name=?, current_age=?, retire_age=?, target_age=?, inflation_rate=?, city_tier=?, updated_at=? WHERE id=?")
    .bind(reality.name, reality.current_age, reality.retire_age, reality.target_age, reality.inflation_rate, reality.city_tier, now, verifiedId)
    .run();
  await copyRowsFromReality(db, realityHid, verifiedId);
  return { synced: true, id: verifiedId };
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
      is_reality: Number(hh.is_reality ?? 1) === 1,
      plan_label: Number(hh.is_reality ?? 1) === 1 ? "现实账本" : hh.plan_label || "推演方案",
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
    .bind(randomId("log"), householdId, targetType, targetId, targetName, oldValue ?? null, Number(newValue), source, note || "", new Date().toISOString())
    .run();
}

async function applyAutoAccrue(db, householdId, monthsOverride = null, source = "auto_accrue") {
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
        note: `自动演进 ${monthsToRun} 个月`,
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
        note: `自动还款 ${monthsToRun} 期（剩 ${rem} 期）`,
      });
      changes.push({ type: "liability", name: loan.name, oldValue: oldVal, newValue: newVal, remainingMonths: rem });
    }
  }

  await db.prepare("UPDATE households SET last_accrued_at = ?, updated_at = ? WHERE id = ?").bind(nowIso, nowIso, householdId).run();
  return { monthsApplied: monthsToRun, changes };
}

async function setAssetBalance(db, householdId, params, source = "ui") {
  const nowIso = new Date().toISOString();
  const balance = Number(params.balance);
  if (!Number.isFinite(balance) || balance < 0) throw new Error("金额必须为非负数字");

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
    if (!params.name) throw new Error("新增资产必须提供名称");
    const id = params.id || randomId("a");
    const cat = params.category || "other";
    const isLiquid = params.is_liquid !== undefined ? (params.is_liquid ? 1 : 0) : cat === "property" ? 0 : 1;
    await db
      .prepare(
        `INSERT INTO assets (id, household_id, name, category, balance, annual_return_rate, monthly_delta, auto_accrue, is_liquid, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(id, householdId, params.name, cat, balance, Number(params.annual_return_rate ?? 2.5), Number(params.monthly_delta ?? 0), params.auto_accrue === false ? 0 : 1, isLiquid, params.note || "", nowIso)
      .run();

    await logBalanceChange(db, { householdId, targetType: "asset", targetId: id, targetName: params.name, oldValue: 0, newValue: balance, source, note: params.reason || "新增资产" });
    return { action: "created", id, name: params.name, oldBalance: 0, newBalance: balance };
  }
}

async function setLiabilityBalance(db, householdId, params, source = "ui") {
  const nowIso = new Date().toISOString();
  const balance = Number(params.balance);
  if (!Number.isFinite(balance) || balance < 0) throw new Error("金额必须为非负数字");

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
      note: params.reason || params.note || "更新剩余本金",
    });
    return { action: "updated", id: existing.id, name: newName, oldBalance: existing.balance, newBalance: balance };
  } else {
    if (!params.name) throw new Error("新增负债必须提供名称");
    const id = params.id || randomId("l");
    await db
      .prepare(
        `INSERT INTO liabilities (id, household_id, name, category, balance, annual_rate, remaining_months, repayment_method, auto_accrue, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(id, householdId, params.name, params.category || "other", balance, Number(params.annual_rate ?? 3.2), Number(params.remaining_months ?? 120), params.repayment_method || "equal_payment", params.auto_accrue === false ? 0 : 1, params.note || "", nowIso)
      .run();

    await logBalanceChange(db, { householdId, targetType: "liability", targetId: id, targetName: params.name, oldValue: 0, newValue: balance, source, note: params.reason || "新增负债" });
    return { action: "created", id, name: params.name, oldBalance: 0, newBalance: balance };
  }
}

async function upsertCashflowRule(db, householdId, params, source = "ui") {
  const nowIso = new Date().toISOString();
  const amount = Number(params.amount);
  if (!Number.isFinite(amount) || amount < 0) throw new Error("金额必须为非负数字");

  let existing = null;
  if (params.id) {
    existing = await db.prepare("SELECT * FROM cashflows WHERE id = ? AND household_id = ?").bind(params.id, householdId).first();
  }
  if (!existing && params.name) {
    existing = await db.prepare("SELECT * FROM cashflows WHERE household_id = ? AND name = ?").bind(householdId, params.name).first();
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

    await logBalanceChange(db, { householdId, targetType: "cashflow", targetId: existing.id, targetName: newName, oldValue: existing.amount, newValue: amount, source, note: params.reason || "更新收支规则" });
    return { action: "updated", id: existing.id, name: newName, amount, frequency };
  } else {
    if (!params.name) throw new Error("新增收支项必须提供名称");
    const id = params.id || randomId("c");
    await db
      .prepare(
        `INSERT INTO cashflows (id, household_id, name, direction, category, amount, frequency, start_year, end_year, trigger_ym, growth_rate, is_flexible, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(id, householdId, params.name, direction, category, amount, frequency, startYear, endYear, triggerYm, growthRate, isFlexible, note, nowIso)
      .run();

    await logBalanceChange(db, { householdId, targetType: "cashflow", targetId: id, targetName: params.name, oldValue: 0, newValue: amount, source, note: params.reason || "新增收支项" });
    return { action: "created", id, name: params.name, amount, frequency };
  }
}

async function createShareSnapshot(db, origin, householdId, title = null, scenario = {}) {
  const state = await loadHouseholdState(db, householdId);
  if (!state) throw new Error("家庭档案不存在");

  const projection = runHouseholdProjection(state, scenario);
  const token = randomId("s");
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + SHARE_TTL_MS).toISOString();
  const shareTitle = title || `${state.household.name} · 资产推演战报`;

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

  return { token, title: shareTitle, share_url: `${origin}/?share=${token}`, valid_hours: 24, expires_at: expiresAt, summary: projection.summary };
}

/* ---------------- MCP Tools & OpenAPI 3.1 ---------------- */

const MCP_TOOLS = [
  {
    name: "get_wealth_overview",
    description: "获取当前登录家庭在 D1 中的资产、负债、收支规则与未来推演结论（含今天立刻躺平年限、FIRE年份、段位与近期日志）。",
    inputSchema: { type: "object", properties: { years: { type: "number", description: "推演年数（默认25）" } } },
  },
  {
    name: "set_asset_balance",
    description: "直接修改或新增家庭某项资产的 D1 绝对值余额（元），支持按名称模糊匹配已有项。",
    inputSchema: {
      type: "object",
      required: ["name", "balance"],
      properties: {
        name: { type: "string" },
        balance: { type: "number" },
        category: { type: "string", enum: ["cash", "deposit", "fund", "stock", "gold", "provident", "property", "other"] },
        annual_return_rate: { type: "number" },
        monthly_delta: { type: "number" },
        auto_accrue: { type: "boolean" },
        reason: { type: "string" },
      },
    },
  },
  {
    name: "set_liability_balance",
    description: "直接修改或新增家庭房贷/车贷等负债的剩余本金绝对值（元）。",
    inputSchema: {
      type: "object",
      required: ["name", "balance"],
      properties: {
        name: { type: "string" },
        balance: { type: "number" },
        category: { type: "string", enum: ["mortgage_commercial", "mortgage_provident", "car_loan", "consumer_loan", "other"] },
        annual_rate: { type: "number" },
        remaining_months: { type: "number" },
        repayment_method: { type: "string", enum: ["equal_payment", "equal_principal"] },
        reason: { type: "string" },
      },
    },
  },
  {
    name: "upsert_cashflow_rule",
    description: "新增或修改收支项、一次性大额支付、灵活机动项或提前还房贷事件。",
    inputSchema: {
      type: "object",
      required: ["name", "amount", "direction", "frequency"],
      properties: {
        name: { type: "string" },
        direction: { type: "string", enum: ["income", "expense"] },
        category: { type: "string", enum: ["salary", "bonus", "rent", "living", "child", "elder", "insurance", "flexible", "prepay_mortgage", "other"] },
        amount: { type: "number" },
        frequency: { type: "string", enum: ["monthly", "quarterly", "yearly", "once"] },
        start_year: { type: "number" },
        end_year: { type: "number" },
        trigger_ym: { type: "string" },
        growth_rate: { type: "number" },
        is_flexible: { type: "boolean" },
        note: { type: "string" },
      },
    },
  },
  {
    name: "apply_auto_accrue",
    description: "按预设年化收益率、月定投和房贷还款计划，自动把家庭资产与负债绝对值推进结算到本月或指定月数。",
    inputSchema: { type: "object", properties: { months: { type: "number" } } },
  },
  {
    name: "run_scenario_projection",
    description: "在不改库的前提下做压力测试或 A/B 方案对比推演。",
    inputSchema: {
      type: "object",
      properties: {
        years: { type: "number" },
        salaryMultiplier: { type: "number" },
        returnDeltaPct: { type: "number" },
        loanRateDeltaPct: { type: "number" },
        extraPrepay: { type: "number" },
        includeFlexible: { type: "boolean" },
      },
    },
  },
  {
    name: "create_share_link",
    description: "生成 24 小时（1 天）有效只读分享链接，打开即可查看卡通看板并保存高清分享图。",
    inputSchema: { type: "object", properties: { title: { type: "string" }, years: { type: "number" } } },
  },
];

async function executeAiAction(toolName, args, env, origin, realityHouseholdId) {
  // 严格安全守卫：MCP 与 AI REST 接口仅允许读写「现实账本」，不允许修改任何推演副本
  if (args && args.plan_id && args.plan_id !== realityHouseholdId) {
    throw new Error("MCP 与 AI 接口仅支持读写「现实账本」，推演方案请在网页端自由维护");
  }
  const householdId = realityHouseholdId;
  switch (toolName) {
    case "get_wealth_overview": {
      const state = await loadHouseholdState(env.DB, householdId);
      const projection = runHouseholdProjection(state, { years: args?.years || 25 });
      return { summary: projection.summary, milestones: projection.milestones, assets: state.assets, liabilities: state.liabilities, cashflows: state.cashflows, recent_logs: state.logs.slice(0, 8) };
    }
    case "set_asset_balance": {
      const result = await setAssetBalance(env.DB, householdId, args || {}, "ai");
      const state = await loadHouseholdState(env.DB, householdId);
      return { result, updated_summary: runHouseholdProjection(state, { years: 25 }).summary };
    }
    case "set_liability_balance": {
      const result = await setLiabilityBalance(env.DB, householdId, args || {}, "ai");
      const state = await loadHouseholdState(env.DB, householdId);
      return { result, updated_summary: runHouseholdProjection(state, { years: 25 }).summary };
    }
    case "upsert_cashflow_rule": {
      const result = await upsertCashflowRule(env.DB, householdId, args || {}, "ai");
      const state = await loadHouseholdState(env.DB, householdId);
      return { result, updated_summary: runHouseholdProjection(state, { years: 25 }).summary };
    }
    case "apply_auto_accrue": {
      const result = await applyAutoAccrue(env.DB, householdId, args?.months ?? null, "ai");
      const state = await loadHouseholdState(env.DB, householdId);
      return { result, updated_summary: runHouseholdProjection(state, { years: 25 }).summary };
    }
    case "run_scenario_projection": {
      const state = await loadHouseholdState(env.DB, householdId);
      return {
        baseline_summary: runHouseholdProjection(state, { years: args?.years || 25 }).summary,
        scenario_summary: runHouseholdProjection(state, args || {}).summary,
      };
    }
    case "create_share_link": {
      return createShareSnapshot(env.DB, origin, householdId, args?.title || null, { years: args?.years || 25 });
    }
    default:
      throw new Error(`未知工具: ${toolName}`);
  }
}

async function handleMcpRequest(request, env) {
  const auth = await resolveAuth(request, env);
  if (!auth.ok) return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: auth.reason } }, 401, request);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }, 400, request);
  }

  const { id, method, params } = body;
  const origin = new URL(request.url).origin;

  if (method === "initialize") {
    return json({ jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "xiaojia-tangduojiu-mcp", version: "2.0.0" } } }, 200, request);
  }
  if (method === "notifications/initialized" || method === "ping") {
    return json({ jsonrpc: "2.0", id: id ?? null, result: {} }, 200, request);
  }
  if (method === "tools/list") {
    return json({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } }, 200, request);
  }
  if (method === "tools/call") {
    const toolName = params?.name;
    try {
      console.log(JSON.stringify({ message: "mcp tool call", tool: toolName, householdId: auth.householdId }));
      const output = await executeAiAction(toolName, params?.arguments || {}, env, origin, auth.householdId);
      return json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(output, null, 2) }] } }, 200, request);
    } catch (err) {
      return json({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: `执行失败：${err.message}` }] } }, 200, request);
    }
  }
  return json({ jsonrpc: "2.0", id: id ?? null, error: { code: -32601, message: `Method not found: ${method}` } }, 404, request);
}

function buildOpenApiSpec(origin) {
  return {
    openapi: "3.1.0",
    info: {
      title: "小家躺多久 · 多家庭资产推演 AI API",
      version: "2.0.0",
      description: "支持豆包（扣子插件）、Gemini 与任意 AI 客户端使用各家庭专属 Bearer Token 隔离读写 Cloudflare D1 家庭资产绝对值，运行未来推演并生成 24 小时有效只读分享链接。",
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
      "/api/ai/overview": { get: { operationId: "getWealthOverview", summary: "获取家庭资产负债总览与未来推演结论", parameters: [{ name: "years", in: "query", schema: { type: "integer", default: 25 } }], responses: { "200": { description: "OK" } } } },
      "/api/ai/asset": { post: { operationId: "setAssetBalance", summary: "修改或新增资产绝对值余额", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["name", "balance"], properties: { name: { type: "string" }, balance: { type: "number" }, category: { type: "string" }, annual_return_rate: { type: "number" }, monthly_delta: { type: "number" }, reason: { type: "string" } } } } } }, responses: { "200": { description: "OK" } } } },
      "/api/ai/liability": { post: { operationId: "setLiabilityBalance", summary: "修改或新增房贷/车贷剩余本金绝对值", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["name", "balance"], properties: { name: { type: "string" }, balance: { type: "number" }, annual_rate: { type: "number" }, remaining_months: { type: "integer" }, reason: { type: "string" } } } } } }, responses: { "200": { description: "OK" } } } },
      "/api/ai/cashflow": { post: { operationId: "upsertCashflowRule", summary: "新增或修改收支、一次性大额支出或灵活机动项", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["name", "amount", "direction", "frequency"], properties: { name: { type: "string" }, direction: { type: "string", enum: ["income", "expense"] }, category: { type: "string" }, amount: { type: "number" }, frequency: { type: "string", enum: ["monthly", "quarterly", "yearly", "once"] }, start_year: { type: "integer" }, end_year: { type: "integer" }, trigger_ym: { type: "string" }, is_flexible: { type: "boolean" }, note: { type: "string" } } } } } }, responses: { "200": { description: "OK" } } } },
      "/api/ai/accrue": { post: { operationId: "applyAutoAccrue", summary: "按预设收益率与月供自动结算D1余额", requestBody: { content: { "application/json": { schema: { type: "object", properties: { months: { type: "integer" } } } } } }, responses: { "200": { description: "OK" } } } },
      "/api/ai/project": { post: { operationId: "runScenarioProjection", summary: "运行压力测试或A/B推演对比", requestBody: { content: { "application/json": { schema: { type: "object", properties: { years: { type: "integer" }, salaryMultiplier: { type: "number" }, returnDeltaPct: { type: "number" }, loanRateDeltaPct: { type: "number" }, extraPrepay: { type: "number" }, includeFlexible: { type: "boolean" } } } } } }, responses: { "200": { description: "OK" } } } },
      "/api/ai/share": { post: { operationId: "createShareLink", summary: "生成24小时（1天）有效只读分享链接", requestBody: { content: { "application/json": { schema: { type: "object", properties: { title: { type: "string" }, years: { type: "integer" } } } } } }, responses: { "200": { description: "OK" } } } },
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

    if (pathname === "/openapi.json" && request.method === "GET") {
      return json(buildOpenApiSpec(url.origin), 200, request);
    }

    if (pathname === "/mcp") {
      if (request.method === "GET") return json({ ok: true, name: "xiaojia-tangduojiu-mcp", version: "2.0.0" }, 200, request);
      if (request.method === "POST") return handleMcpRequest(request, env);
    }

    /* -------- 用户注册 / 登录（按家庭隔离，PBKDF2-SHA256 密文密码） -------- */
    if (pathname === "/api/auth/register" && request.method === "POST") {
      try {
        const body = await request.json().catch(() => ({}));
        const username = String(body.username || "").trim();
        const password = String(body.password || "");
        const householdName = String(body.household_name || "").trim() || `${username}的小家`;

        if (!/^[\w\u4e00-\u9fa5-]{2,24}$/.test(username)) {
          return json({ code: 400, error: "用户名需为 2~24 位中英文、数字或下划线" }, 400, request);
        }
        if (password.length < 6) {
          return json({ code: 400, error: "密码长度至少 6 位" }, 400, request);
        }

        const dup = await env.DB.prepare("SELECT id FROM users WHERE username = ?").bind(username).first();
        if (dup) return json({ code: 409, error: "该用户名已被注册，请直接登录或换一个名字" }, 409, request);

        const userId = randomId("u");
        const householdId = randomId("hh");
        const passwordHash = await hashPassword(password);
        const aiToken = `xj_u_${randomHex(20)}`;
        const aiTokenHash = await sha256Hex(aiToken);
        const aiTokenPreview = `${aiToken.slice(0, 9)}...${aiToken.slice(-4)}`;
        const nowIso = new Date().toISOString();

        await seedNewHousehold(env.DB, householdId, householdName, body.quick_setup || null);
        await env.DB.prepare(
          `INSERT INTO users (id, username, password_hash, household_id, ai_token_hash, ai_token_preview, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(userId, username, passwordHash, householdId, aiTokenHash, aiTokenPreview, nowIso, nowIso)
          .run();

        const sessionToken = await signSessionToken(
          { uid: userId, username, hid: householdId, exp: Date.now() + SESSION_TTL_MS },
          env.AI_API_KEY || "fallback-secret"
        );

        console.log(JSON.stringify({ message: "user registered", username, householdId }));
        return json(
          {
            code: 0,
            data: {
              session_token: sessionToken,
              ai_token_once: aiToken,
              user: { id: userId, username, household_id: householdId, household_name: householdName, ai_token_preview: aiTokenPreview },
            },
          },
          201,
          request
        );
      } catch (err) {
        console.error(JSON.stringify({ message: "register error", error: err.message }));
        return json({ code: 500, error: `注册失败：${err.message}` }, 500, request);
      }
    }

    if (pathname === "/api/auth/login" && request.method === "POST") {
      try {
        const body = await request.json().catch(() => ({}));
        const username = String(body.username || "").trim();
        const password = String(body.password || "");
        if (!username || !password) return json({ code: 400, error: "请输入用户名和密码" }, 400, request);

        const user = await env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(username).first();
        if (!user) return json({ code: 401, error: "用户名或密码不正确" }, 401, request);

        const ok = await verifyPassword(password, user.password_hash);
        if (!ok) return json({ code: 401, error: "用户名或密码不正确" }, 401, request);

        const hh = await env.DB.prepare("SELECT name FROM households WHERE id = ?").bind(user.household_id).first();
        const sessionToken = await signSessionToken(
          { uid: user.id, username: user.username, hid: user.household_id, exp: Date.now() + SESSION_TTL_MS },
          env.AI_API_KEY || "fallback-secret"
        );

        return json(
          {
            code: 0,
            data: {
              session_token: sessionToken,
              user: {
                id: user.id,
                username: user.username,
                household_id: user.household_id,
                household_name: hh?.name || `${user.username}的小家`,
                ai_token_preview: user.ai_token_preview,
              },
            },
          },
          200,
          request
        );
      } catch (err) {
        return json({ code: 500, error: `登录失败：${err.message}` }, 500, request);
      }
    }

    if (pathname === "/api/auth/rotate-ai-token" && request.method === "POST") {
      const auth = await resolveAuth(request, env);
      if (!auth.ok || auth.mode !== "session") return json({ code: 401, error: "请先登录你的账号" }, 401, request);
      const aiToken = `xj_u_${randomHex(20)}`;
      const aiTokenHash = await sha256Hex(aiToken);
      const aiTokenPreview = `${aiToken.slice(0, 9)}...${aiToken.slice(-4)}`;
      await env.DB.prepare("UPDATE users SET ai_token_hash = ?, ai_token_preview = ?, updated_at = ? WHERE id = ?")
        .bind(aiTokenHash, aiTokenPreview, new Date().toISOString(), auth.userId)
        .run();
      return json({ code: 0, data: { ai_token_once: aiToken, ai_token_preview: aiTokenPreview } }, 200, request);
    }

    /* -------- AI 强鉴权 REST 端点（豆包 / 扣子 / Gemini） -------- */
    if (pathname.startsWith("/api/ai/")) {
      const auth = await resolveAuth(request, env);
      if (!auth.ok) return json({ code: 401, error: auth.reason }, 401, request);

      try {
        const body = request.method === "GET" ? {} : await request.json().catch(() => ({}));
        const map = {
          "/api/ai/overview": "get_wealth_overview",
          "/api/ai/asset": "set_asset_balance",
          "/api/ai/liability": "set_liability_balance",
          "/api/ai/cashflow": "upsert_cashflow_rule",
          "/api/ai/accrue": "apply_auto_accrue",
          "/api/ai/project": "run_scenario_projection",
          "/api/ai/share": "create_share_link",
        };
        const action = map[pathname];
        if (!action) return json({ code: 404, error: "AI 接口不存在" }, 404, request);
        const args = pathname === "/api/ai/overview" ? { years: url.searchParams.get("years") } : body;
        const data = await executeAiAction(action, args, env, url.origin, auth.householdId);
        return json({ code: 0, data }, 200, request);
      } catch (err) {
        return json({ code: 400, error: err.message }, 400, request);
      }
    }

    /* -------- 24小时只读分享读取 -------- */
    if (pathname.startsWith("/api/share/") && request.method === "GET") {
      const token = pathname.slice("/api/share/".length).trim();
      const row = await env.DB.prepare("SELECT * FROM share_links WHERE token = ?").bind(token).first();
      if (!row) return json({ code: 404, error: "分享链接不存在或已过期" }, 404, request);
      if (new Date(row.expires_at).getTime() < Date.now()) {
        await env.DB.prepare("DELETE FROM share_links WHERE token = ?").bind(token).run();
        return json({ code: 410, error: "该分享链接已超过 24 小时有效期" }, 410, request);
      }
      return json({ code: 0, data: { token: row.token, title: row.title, created_at: row.created_at, expires_at: row.expires_at, snapshot: JSON.parse(row.snapshot_json) } }, 200, request);
    }

    /* -------- Web 业务状态与读写 API（支持现实账本 + 推演 1/2/3） -------- */
    if (pathname === "/api/state" && request.method === "GET") {
      const auth = await resolveAuth(request, env);
      const realityHid = auth.ok ? auth.householdId : DEFAULT_HH;
      const requestedPlanId = url.searchParams.get("plan_id");
      let activeHid = realityHid;
      if (auth.ok && requestedPlanId && requestedPlanId !== realityHid) {
        try {
          activeHid = await resolveTargetPlanId(env.DB, realityHid, requestedPlanId);
        } catch {
          activeHid = realityHid;
        }
      }
      const [state, plans] = await Promise.all([
        loadHouseholdState(env.DB, activeHid),
        listFamilyPlans(env.DB, realityHid),
      ]);
      if (!state) return json({ code: 404, error: "未找到家庭档案" }, 404, request);
      const realityState = activeHid !== realityHid ? await loadHouseholdState(env.DB, realityHid) : null;
      let userMeta = null;
      if (auth.ok && auth.mode === "session") {
        const u = await env.DB.prepare("SELECT id, username, household_id, ai_token_preview FROM users WHERE id = ?").bind(auth.userId).first();
        if (u) userMeta = { ...u, household_name: (realityState || state).household.name };
      }
      return json(
        {
          code: 0,
          loggedIn: auth.ok,
          user: userMeta,
          plans,
          activePlanId: activeHid,
          realityState,
          data: state,
        },
        200,
        request
      );
    }

    if (pathname.startsWith("/api/")) {
      const auth = await resolveAuth(request, env);
      if (!auth.ok) return json({ code: 401, error: auth.reason }, 401, request);
      const realityHid = auth.householdId;

      try {
        const body = request.method === "DELETE" ? {} : await request.json().catch(() => ({}));

        /* --- 推演方案管理（由现实账本深拷贝而来） --- */
        if (pathname === "/api/plans" && request.method === "GET") {
          return json({ code: 0, data: await listFamilyPlans(env.DB, realityHid) }, 200, request);
        }
        if (pathname === "/api/plans" && request.method === "POST") {
          const created = await cloneRealityToPlan(env.DB, realityHid, body.plan_label);
          return json({ code: 0, data: created }, 201, request);
        }
        if (pathname.startsWith("/api/plans/") && pathname.endsWith("/sync") && request.method === "POST") {
          const planId = pathname.slice("/api/plans/".length, -"/sync".length);
          const res = await syncPlanFromReality(env.DB, realityHid, planId);
          return json({ code: 0, data: res }, 200, request);
        }
        if (pathname.startsWith("/api/plans/") && request.method === "PATCH") {
          const planId = pathname.slice("/api/plans/".length);
          const verifiedId = await resolveTargetPlanId(env.DB, realityHid, planId);
          if (verifiedId === realityHid) return json({ code: 400, error: "现实账本不可重命名" }, 400, request);
          const label = String(body.plan_label || "").trim();
          if (!label) return json({ code: 400, error: "方案名称不能为空" }, 400, request);
          await env.DB.prepare("UPDATE households SET plan_label = ?, updated_at = ? WHERE id = ?").bind(label, new Date().toISOString(), verifiedId).run();
          return json({ code: 0, data: { id: verifiedId, plan_label: label } }, 200, request);
        }
        if (pathname.startsWith("/api/plans/") && request.method === "DELETE") {
          const planId = pathname.slice("/api/plans/".length);
          const verifiedId = await resolveTargetPlanId(env.DB, realityHid, planId);
          if (verifiedId === realityHid) return json({ code: 400, error: "现实账本不可删除" }, 400, request);
          await env.DB.prepare("DELETE FROM assets WHERE household_id = ?").bind(verifiedId).run();
          await env.DB.prepare("DELETE FROM liabilities WHERE household_id = ?").bind(verifiedId).run();
          await env.DB.prepare("DELETE FROM cashflows WHERE household_id = ?").bind(verifiedId).run();
          await env.DB.prepare("DELETE FROM households WHERE id = ?").bind(verifiedId).run();
          return json({ code: 0, deleted: verifiedId }, 200, request);
        }

        const requestedPlan = url.searchParams.get("plan_id") || body.plan_id || realityHid;
        const hid = await resolveTargetPlanId(env.DB, realityHid, requestedPlan);

        if (pathname === "/api/household" && request.method === "PUT") {
          const nowIso = new Date().toISOString();
          await env.DB.prepare(
            `UPDATE households SET name=?, current_age=?, retire_age=?, target_age=?, inflation_rate=?, city_tier=?, updated_at=? WHERE id=?`
          )
            .bind(body.name || "我的小家", Number(body.current_age || 32), Number(body.retire_age || 55), Number(body.target_age || 65), Number(body.inflation_rate ?? 2.0), body.city_tier || "新一线", nowIso, hid)
            .run();
          return json({ code: 0, data: await loadHouseholdState(env.DB, hid) }, 200, request);
        }

        // 一键重新应用新手 3 步快速向导（仅作用于现实账本）
        if (pathname === "/api/onboarding/apply" && request.method === "POST") {
          await env.DB.prepare("DELETE FROM assets WHERE household_id = ?").bind(realityHid).run();
          await env.DB.prepare("DELETE FROM liabilities WHERE household_id = ?").bind(realityHid).run();
          await env.DB.prepare("DELETE FROM cashflows WHERE household_id = ?").bind(realityHid).run();
          await env.DB.prepare("DELETE FROM households WHERE id = ?").bind(realityHid).run();
          await seedNewHousehold(env.DB, realityHid, body.household_name || "我的小家", body);
          return json({ code: 0, data: await loadHouseholdState(env.DB, realityHid) }, 200, request);
        }

        if (pathname === "/api/assets" && request.method === "POST") {
          return json({ code: 0, data: await setAssetBalance(env.DB, hid, body, "ui") }, 200, request);
        }
        if (pathname.startsWith("/api/assets/") && request.method === "PATCH") {
          const id = pathname.slice("/api/assets/".length);
          return json({ code: 0, data: await setAssetBalance(env.DB, hid, { ...body, id }, "ui") }, 200, request);
        }
        if (pathname.startsWith("/api/assets/") && request.method === "DELETE") {
          const id = pathname.slice("/api/assets/".length);
          await env.DB.prepare("DELETE FROM assets WHERE id = ? AND household_id = ?").bind(id, hid).run();
          return json({ code: 0, deleted: id }, 200, request);
        }

        if (pathname === "/api/liabilities" && request.method === "POST") {
          return json({ code: 0, data: await setLiabilityBalance(env.DB, hid, body, "ui") }, 200, request);
        }
        if (pathname.startsWith("/api/liabilities/") && request.method === "PATCH") {
          const id = pathname.slice("/api/liabilities/".length);
          return json({ code: 0, data: await setLiabilityBalance(env.DB, hid, { ...body, id }, "ui") }, 200, request);
        }
        if (pathname.startsWith("/api/liabilities/") && request.method === "DELETE") {
          const id = pathname.slice("/api/liabilities/".length);
          await env.DB.prepare("DELETE FROM liabilities WHERE id = ? AND household_id = ?").bind(id, hid).run();
          return json({ code: 0, deleted: id }, 200, request);
        }

        if (pathname === "/api/cashflows" && request.method === "POST") {
          return json({ code: 0, data: await upsertCashflowRule(env.DB, hid, body, "ui") }, 200, request);
        }
        if (pathname.startsWith("/api/cashflows/") && request.method === "PATCH") {
          const id = pathname.slice("/api/cashflows/".length);
          return json({ code: 0, data: await upsertCashflowRule(env.DB, hid, { ...body, id }, "ui") }, 200, request);
        }
        if (pathname.startsWith("/api/cashflows/") && request.method === "DELETE") {
          const id = pathname.slice("/api/cashflows/".length);
          await env.DB.prepare("DELETE FROM cashflows WHERE id = ? AND household_id = ?").bind(id, hid).run();
          return json({ code: 0, deleted: id }, 200, request);
        }

        if (pathname === "/api/accrue" && request.method === "POST") {
          // 自动演进仅作用于现实账本
          return json({ code: 0, data: await applyAutoAccrue(env.DB, realityHid, body.months ?? null, "ui") }, 200, request);
        }

        if (pathname === "/api/share" && request.method === "POST") {
          return json({ code: 0, data: await createShareSnapshot(env.DB, url.origin, hid, body.title || null, body.scenario || {}) }, 200, request);
        }

        return json({ code: 404, error: "Not Found" }, 404, request);
      } catch (err) {
        return json({ code: 400, error: err.message }, 400, request);
      }
    }

    return env.ASSETS.fetch(request);
  },
};
