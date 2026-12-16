/**
 * 《小家躺多久》核心中国家庭资产推演引擎（前后端同构 ESM）
 *
 * 支持特性：
 * 1. 按月精细推演（支持 1~40 年），包含：
 *    - 资产自增/自减：月度复利收益 + 每月定投/增减（auto_accrue）
 *    - 负债自减：等额本息 / 等额本金月供拆分本金与利息，还清自动停止
 *    - 收支规则：monthly / quarterly / yearly / once（一次性大额支付与灵活机动项）
 *    - 特殊事件：category === 'prepay_mortgage' 会直接抵扣利率最高的房贷本金
 * 2. 核心趣味指标：
 *    - “今天立刻躺平能躺多久？”（lieFlatYears / lieFlatMonths）
 *    - “距离自由躺平（FIRE）还有几年？”（fireYear / fireAge）
 *    - 财富段位称号与压力测试 A/B 对比
 * 3. 自动演进（accrueToNow）：
 *    - 根据 households.last_accrued_at 与当前月份差，自动计算预设的自增/自减结果并落库
 */

export const ASSET_CATEGORIES = {
  cash: { label: "活期/余额宝", emoji: "👛", color: "#F6C96E" },
  deposit: { label: "定存/固收", emoji: "🏦", color: "#8ECAE6" },
  fund: { label: "基金/定投", emoji: "📈", color: "#95D5B2" },
  stock: { label: "股票/期权", emoji: "🚀", color: "#74C69D" },
  gold: { label: "黄金/避险", emoji: "🪙", color: "#F4A261" },
  provident: { label: "公积金账户", emoji: "🏠", color: "#A8DADC" },
  other: { label: "其他金融存款", emoji: "🎁", color: "#CDB4DB" },
};

/** 判断是否为可计入总资产的金融存款/投资（严格剔除房产与车产残值） */
export function isFinancialAsset(asset) {
  if (!asset) return false;
  if (asset.category === "property" || asset.category === "vehicle") return false;
  return Number(asset.is_liquid ?? 1) === 1;
}

export const LIABILITY_CATEGORIES = {
  mortgage_commercial: { label: "商业房贷", emoji: "🏢", color: "#E76F51" },
  mortgage_provident: { label: "公积金房贷", emoji: "🏘️", color: "#F4A261" },
  car_loan: { label: "车贷", emoji: "🚗", color: "#E9C46A" },
  consumer_loan: { label: "消费贷/分期", emoji: "💳", color: "#F28482" },
  other: { label: "其他负债", emoji: "📝", color: "#B5838D" },
};

export const CASHFLOW_FREQUENCIES = {
  monthly: "每月",
  quarterly: "每季",
  yearly: "每年",
  once: "一次性",
};

/** 计算等额本息 / 等额本金的当月本金与利息 */
export function calcMonthlyLoanStep(balance, annualRatePct, remainingMonths, method = "equal_payment") {
  if (balance <= 0.01 || remainingMonths <= 0) {
    return { payment: 0, principal: 0, interest: 0, nextBalance: 0, nextMonths: 0 };
  }
  const r = Math.max(0, Number(annualRatePct || 0)) / 100 / 12;
  const interest = balance * r;
  let principal = 0;
  let payment = 0;

  if (method === "equal_principal") {
    principal = balance / remainingMonths;
    payment = principal + interest;
  } else {
    if (r === 0) {
      payment = balance / remainingMonths;
      principal = payment;
    } else {
      const factor = Math.pow(1 + r, remainingMonths);
      payment = (balance * r * factor) / (factor - 1);
      principal = payment - interest;
    }
  }

  if (principal >= balance) {
    principal = balance;
    payment = principal + interest;
  }

  const nextBalance = Math.max(0, balance - principal);
  const nextMonths = nextBalance <= 0.01 ? 0 : Math.max(0, remainingMonths - 1);
  return { payment, principal, interest, nextBalance, nextMonths };
}

/** 趣味财富段位评级 */
export function getWealthRank(lieFlatMonths, fireYearsLeft, netWorth) {
  if (lieFlatMonths >= 300 || (fireYearsLeft !== null && fireYearsLeft <= 0)) {
    return {
      title: "海岛躺平大师",
      badge: "🏝️",
      tagline: "被动收益已接管账单，随时可以买张机票去晒太阳！",
      tone: "#52B788",
    };
  }
  if (lieFlatMonths >= 120 || netWorth >= 5000000) {
    return {
      title: "半躺自由选手",
      badge: "🛋️",
      tagline: "十年内衣食无忧，工作已经变成可选题而非必答题。",
      tone: "#74C69D",
    };
  }
  if (lieFlatMonths >= 60) {
    return {
      title: "奶茶与房贷松绑期",
      badge: "🧋",
      tagline: "抗风险护城河已成型，哪怕裸辞休息几年也稳得住！",
      tone: "#F4A261",
    };
  }
  if (lieFlatMonths >= 24) {
    return {
      title: "稳健蓄力小家庭",
      badge: "🌱",
      tagline: "现金流健康运转中，再坚持定投几年就能迎来复利拐点。",
      tone: "#E9C46A",
    };
  }
  return {
    title: "新手村打怪攒钱中",
    badge: "🐾",
    tagline: "先攒够 24 个月家庭安全垫，把小家的防御力点满！",
    tone: "#E76F51",
  };
}

/** 计算“如果今天立刻停止工作收入，现有流动资产能撑多久” */
export function simulateImmediateLieFlat(assets, liabilities, cashflows, options = {}) {
  const startYear = options.startYear || new Date().getFullYear();
  const startMonth = options.startMonth || (new Date().getMonth() + 1);
  const maxMonths = 480; // 最多测算 40 年

  const liquidAssets = assets
    .filter((a) => Number(a.is_liquid ?? 1) === 1)
    .map((a) => ({
      balance: Math.max(0, Number(a.balance || 0)),
      monthlyRate: Math.max(-0.5, Number(a.annual_return_rate || 0)) / 100 / 12,
    }));

  const loans = liabilities.map((l) => ({
    balance: Math.max(0, Number(l.balance || 0)),
    rate: Number(l.annual_rate || 0),
    months: Math.max(0, Number(l.remaining_months || 0)),
    method: l.repayment_method || "equal_payment",
  }));

  let totalLiquid = liquidAssets.reduce((s, a) => s + a.balance, 0);
  if (totalLiquid <= 0) {
    return { months: 0, years: 0, remMonths: 0, text: "0 个月" };
  }

  let survived = 0;
  for (let m = 0; m < maxMonths; m++) {
    const absMonth = (startYear * 12 + (startMonth - 1)) + m;
    const year = Math.floor(absMonth / 12);
    const month = (absMonth % 12) + 1;
    const yearsElapsed = m / 12;

    // 流动资产月收益
    let investGain = 0;
    for (const a of liquidAssets) {
      if (a.balance > 0) {
        const g = a.balance * a.monthlyRate;
        a.balance += g;
        investGain += g;
      }
    }

    // 当月房贷/车贷月供
    let loanOut = 0;
    for (const l of loans) {
      const step = calcMonthlyLoanStep(l.balance, l.rate, l.months, l.method);
      loanOut += step.payment;
      l.balance = step.nextBalance;
      l.months = step.nextMonths;
    }

    // 当月刚性支出（不含工资收入，保留非工资类被动收入如房租，且排除灵活机动项可选）
    let netOutflow = loanOut;
    for (const cf of cashflows) {
      if (cf.direction === "income") {
        // 立刻躺平假设工资与奖金停止，保留房租等被动收入
        if (cf.category === "rent" || cf.category === "passive") {
          const hit = matchCashflowMonth(cf, year, month, yearsElapsed);
          netOutflow -= hit;
        }
        continue;
      }
      if (cf.category === "prepay_mortgage") continue;
      // 躺平模式下灵活机动项按 50% 压缩
      const factor = Number(cf.is_flexible) === 1 ? 0.5 : 1;
      netOutflow += matchCashflowMonth(cf, year, month, yearsElapsed) * factor;
    }

    // 从流动池按比例扣除净流出
    totalLiquid = liquidAssets.reduce((s, a) => s + a.balance, 0);
    if (totalLiquid < netOutflow) {
      break;
    }
    if (totalLiquid > 0 && netOutflow > 0) {
      const ratio = (totalLiquid - netOutflow) / totalLiquid;
      for (const a of liquidAssets) {
        a.balance *= ratio;
      }
    } else if (netOutflow < 0 && liquidAssets.length > 0) {
      liquidAssets[0].balance += -netOutflow;
    }
    survived++;
  }

  const years = Math.floor(survived / 12);
  const remMonths = survived % 12;
  const text = survived >= maxMonths ? "40 年以上（直接财务自由！）" : years > 0 ? `${years} 年 ${remMonths} 个月` : `${remMonths} 个月`;
  return { months: survived, years, remMonths, text };
}

function matchCashflowMonth(cf, year, month, yearsElapsed) {
  const baseAmt = Number(cf.amount || 0);
  if (baseAmt <= 0) return 0;
  const growth = Math.pow(1 + Number(cf.growth_rate || 0) / 100, yearsElapsed);

  if (cf.frequency === "once") {
    if (cf.trigger_ym) {
      const [ty, tm] = String(cf.trigger_ym).split("-").map(Number);
      return ty === year && (tm || 1) === month ? baseAmt : 0;
    }
    return Number(cf.start_year) === year && month === 6 ? baseAmt : 0;
  }

  const sy = Number(cf.start_year || 2026);
  const ey = cf.end_year ? Number(cf.end_year) : 2100;
  if (year < sy || year > ey) return 0;

  if (cf.frequency === "monthly") return baseAmt * growth;
  if (cf.frequency === "quarterly") return month % 3 === 1 ? baseAmt * growth : 0;
  if (cf.frequency === "yearly") return month === 12 ? baseAmt * growth : 0;
  return 0;
}

/**
 * 完整未来 N 年逐月推演
 * @param {object} state { household, assets, liabilities, cashflows }
 * @param {object} scenario 压力测试/对比覆写参数
 */
export function runHouseholdProjection(state, scenario = {}) {
  const hh = state.household || { current_age: 32, retire_age: 55, inflation_rate: 2.0 };
  const years = Math.min(40, Math.max(5, Number(scenario.years || 25)));
  const startYear = Number(scenario.startYear || new Date().getFullYear());
  const startMonth = Number(scenario.startMonth || (new Date().getMonth() + 1));

  const salaryMultiplier = Number(scenario.salaryMultiplier ?? 1);
  const returnDeltaPct = Number(scenario.returnDeltaPct ?? 0);
  const loanRateDeltaPct = Number(scenario.loanRateDeltaPct ?? 0);
  const expenseMultiplier = Number(scenario.expenseMultiplier ?? 1);
  const includeFlexible = scenario.includeFlexible ?? true;
  const extraPrepay = Number(scenario.extraPrepay ?? 0); // 模拟立即额外提前还贷

  const allRawAssets = (state.assets || []).map((a) => ({
    ...a,
    balance: Math.max(0, Number(a.balance || 0)),
    annual_return_rate: Number(a.annual_return_rate || 0),
    monthly_delta: Number(a.monthly_delta || 0),
    auto_accrue: Number(a.auto_accrue ?? 1),
    is_liquid: isFinancialAsset(a) ? 1 : 0,
  }));

  // 严格剔除房产/车产残值，仅以金融存款/理财/基金/黄金/公积金作为总资产维度
  const assets = allRawAssets.filter((a) => a.is_liquid === 1);
  const excludedFixedAssets = allRawAssets.filter((a) => a.is_liquid === 0).reduce((s, a) => s + a.balance, 0);

  const liabilities = (state.liabilities || []).map((l) => ({
    ...l,
    balance: Math.max(0, Number(l.balance || 0)),
    annual_rate: Math.max(0, Number(l.annual_rate || 0) + loanRateDeltaPct),
    remaining_months: Math.max(0, Number(l.remaining_months || 0)),
    repayment_method: l.repayment_method || "equal_payment",
    auto_accrue: Number(l.auto_accrue ?? 1),
  }));

  // 如果模拟立即提前还贷，从低收益存款池扣并抵扣最高利率负债
  if (extraPrepay > 0) {
    let toPay = extraPrepay;
    const liquidList = [...assets].sort((a, b) => a.annual_return_rate - b.annual_return_rate);
    let actualPaid = 0;
    for (const a of liquidList) {
      const take = Math.min(a.balance, toPay);
      a.balance -= take;
      toPay -= take;
      actualPaid += take;
      if (toPay <= 0) break;
    }
    const sortedLoans = [...liabilities].sort((a, b) => b.annual_rate - a.annual_rate);
    let rem = actualPaid;
    for (const l of sortedLoans) {
      const cut = Math.min(l.balance, rem);
      l.balance -= cut;
      rem -= cut;
      if (rem <= 0) break;
    }
  }

  const cashflows = (state.cashflows || []).filter((cf) => includeFlexible || Number(cf.is_flexible) !== 1);

  // 当前快照指标（纯金融存款总资产维度，不含房/车残值）
  const initTotalAssets = assets.reduce((s, a) => s + a.balance, 0);
  const initLiquidAssets = initTotalAssets;
  const initLiabilities = liabilities.reduce((s, l) => s + l.balance, 0);
  const initNetWorth = initTotalAssets - initLiabilities;

  // 加权平均预期年化收益率
  const weightedReturnPct = initTotalAssets > 0
    ? Number((assets.reduce((s, a) => s + a.balance * a.annual_return_rate, 0) / initTotalAssets).toFixed(2))
    : 0;

  // 金融资产构成占比（供环形图使用）
  const assetBreakdown = [];
  const catMap = new Map();
  for (const a of assets) {
    const meta = ASSET_CATEGORIES[a.category] || ASSET_CATEGORIES.other;
    const prev = catMap.get(a.category) || { category: a.category, label: meta.label, emoji: meta.emoji, color: meta.color, amount: 0 };
    prev.amount += a.balance;
    catMap.set(a.category, prev);
  }
  for (const item of catMap.values()) {
    if (item.amount > 0) {
      assetBreakdown.push({
        ...item,
        amount: Math.round(item.amount),
        pct: initTotalAssets > 0 ? Number(((item.amount / initTotalAssets) * 100).toFixed(1)) : 0,
      });
    }
  }
  assetBreakdown.sort((a, b) => b.amount - a.amount);

  // 当前月均收入、月均非房贷支出、月供（供月度现金流拆解条使用）
  const initMonthlyDebt = liabilities.reduce(
    (s, l) => s + calcMonthlyLoanStep(l.balance, l.annual_rate, l.remaining_months, l.repayment_method).payment,
    0
  );
  let initMonthlyIncome = 0;
  let initMonthlyExpense = 0;
  for (const cf of cashflows) {
    if (cf.frequency === "once" || cf.category === "prepay_mortgage") continue;
    const sy = Number(cf.start_year || startYear);
    const ey = cf.end_year ? Number(cf.end_year) : 2100;
    if (startYear < sy || startYear > ey) continue;
    const perMonth = cf.frequency === "monthly" ? cf.amount : cf.frequency === "quarterly" ? cf.amount / 3 : cf.amount / 12;
    if (cf.direction === "income") initMonthlyIncome += perMonth;
    else initMonthlyExpense += perMonth;
  }

  // 立刻躺平测算
  const lieFlat = simulateImmediateLieFlat(assets, liabilities, cashflows, { startYear, startMonth });

  const timeline = [];
  const milestones = [];
  let fireYear = null;
  let fireAge = null;
  let deficitYear = null;
  let debtFreeYear = initLiabilities <= 0 ? startYear : null;
  let netPositiveYear = initNetWorth >= 0 ? startYear : null;

  const totalMonths = years * 12;
  let yearIncome = 0;
  let yearExpense = 0;
  let yearDebtPayment = 0;
  let yearPassiveIncome = 0;
  let yearEvents = [];

  for (let m = 0; m < totalMonths; m++) {
    const absMonth = (startYear * 12 + (startMonth - 1)) + m;
    const year = Math.floor(absMonth / 12);
    const month = (absMonth % 12) + 1;
    const yearsElapsed = m / 12;
    const age = Number(hh.current_age || 32) + Math.floor(yearsElapsed);

    // 1. 资产自动复利与预设月增减
    let monthlyPassive = 0;
    for (const a of assets) {
      if (a.auto_accrue !== 1) continue;
      const rate = (a.annual_return_rate + (a.is_liquid ? returnDeltaPct : 0)) / 100 / 12;
      const gain = a.balance * rate;
      a.balance = Math.max(0, a.balance + gain + a.monthly_delta);
      if (a.is_liquid === 1) monthlyPassive += gain;
    }

    // 2. 负债月供扣减
    let monthlyDebt = 0;
    for (const l of liabilities) {
      if (l.auto_accrue !== 1 || l.balance <= 0.01) continue;
      const step = calcMonthlyLoanStep(l.balance, l.annual_rate, l.remaining_months, l.repayment_method);
      monthlyDebt += step.payment;
      l.balance = step.nextBalance;
      l.months = step.nextMonths;
      l.remaining_months = step.nextMonths;
    }

    // 3. 现金流（工资、奖金、生活开销、养娃、一次性大额支出、提前还贷）
    let monthlyIncome = 0;
    let monthlyExpense = 0;
    for (const cf of cashflows) {
      const amt = matchCashflowMonth(cf, year, month, yearsElapsed);
      if (amt <= 0) continue;

      if (cf.frequency === "once") {
        yearEvents.push({ name: cf.name, direction: cf.direction, amount: Math.round(amt), ym: `${year}-${String(month).padStart(2, "0")}` });
      }

      if (cf.direction === "income") {
        const adj = (cf.category === "salary" || cf.category === "bonus") ? amt * salaryMultiplier : amt;
        monthlyIncome += adj;
        if (cf.category === "rent" || cf.category === "passive") monthlyPassive += adj;
      } else if (cf.category === "prepay_mortgage") {
        // 提前还房贷：扣减现金流并直接抵减最高利率房贷本金
        monthlyExpense += amt;
        const sortedLoans = [...liabilities].filter((l) => l.balance > 0).sort((a, b) => b.annual_rate - a.annual_rate);
        let rem = amt;
        for (const l of sortedLoans) {
          const cut = Math.min(l.balance, rem);
          l.balance -= cut;
          rem -= cut;
          if (rem <= 0) break;
        }
      } else {
        monthlyExpense += amt * expenseMultiplier;
      }
    }

    // 4. 月度结余流入/流出到活期现金池（或按优先级补缺口）
    const netCashflow = monthlyIncome - monthlyExpense - monthlyDebt;
    const cashAsset = assets.find((a) => a.category === "cash") || assets.find((a) => a.is_liquid === 1) || assets[0];
    if (cashAsset) {
      if (netCashflow >= 0) {
        cashAsset.balance += netCashflow;
      } else {
        let need = -netCashflow;
        const liquidOrdered = assets.filter((a) => a.is_liquid === 1).sort((a, b) => a.annual_return_rate - b.annual_return_rate);
        for (const a of liquidOrdered) {
          const take = Math.min(a.balance, need);
          a.balance -= take;
          need -= take;
          if (need <= 0) break;
        }
        if (need > 1 && deficitYear === null) {
          deficitYear = year;
          milestones.push({ year, age, type: "warning", emoji: "🚨", label: `现金流出现缺口（约缺 ¥${Math.round(need).toLocaleString()}）` });
        }
      }
    }

    yearIncome += monthlyIncome;
    yearExpense += monthlyExpense;
    yearDebtPayment += monthlyDebt;
    yearPassiveIncome += monthlyPassive;

    // 每年末（12月或最后一月）记录年度节点
    if (month === 12 || m === totalMonths - 1) {
      const totalAssets = assets.reduce((s, a) => s + a.balance, 0);
      const totalLiabilities = liabilities.reduce((s, l) => s + l.balance, 0);
      const netWorth = totalAssets - totalLiabilities;

      if (netPositiveYear === null && netWorth >= 0) {
        netPositiveYear = year;
        milestones.push({ year, age, type: "good", emoji: "💎", label: "金融存款首次覆盖全部剩余贷款，净资产转正！" });
      }
      if (debtFreeYear === null && totalLiabilities <= 100) {
        debtFreeYear = year;
        milestones.push({ year, age, type: "good", emoji: "🎉", label: "全部贷款清零，正式无债一身轻！" });
      }
      if (fireYear === null && yearPassiveIncome >= (yearExpense + yearDebtPayment) && totalAssets > 0) {
        fireYear = year;
        fireAge = age;
        milestones.push({ year, age, type: "fire", emoji: "🏝️", label: `被动收益覆盖全家开销，解锁自由躺平！` });
      }

      timeline.push({
        year,
        age,
        totalAssets: Math.round(totalAssets),
        liquidAssets: Math.round(totalAssets),
        totalLiabilities: Math.round(totalLiabilities),
        netWorth: Math.round(netWorth),
        yearIncome: Math.round(yearIncome),
        yearExpense: Math.round(yearExpense + yearDebtPayment),
        yearDebtPayment: Math.round(yearDebtPayment),
        yearSurplus: Math.round(yearIncome - (yearExpense + yearDebtPayment)),
        yearPassiveIncome: Math.round(yearPassiveIncome),
        events: yearEvents,
      });

      yearIncome = 0;
      yearExpense = 0;
      yearDebtPayment = 0;
      yearPassiveIncome = 0;
      yearEvents = [];
    }
  }

  const endPoint = timeline[timeline.length - 1] || { netWorth: initNetWorth, totalAssets: initTotalAssets, totalLiabilities: initLiabilities };
  const fireYearsLeft = fireYear !== null ? Math.max(0, fireYear - startYear) : null;
  const rank = getWealthRank(lieFlat.months, fireYearsLeft, initNetWorth);

  return {
    summary: {
      householdName: hh.name || "我的小家",
      currentAge: Number(hh.current_age || 32),
      retireAge: Number(hh.retire_age || 55),
      initTotalAssets: Math.round(initTotalAssets),
      initLiquidAssets: Math.round(initLiquidAssets),
      excludedFixedAssets: Math.round(excludedFixedAssets),
      initLiabilities: Math.round(initLiabilities),
      initNetWorth: Math.round(initNetWorth),
      initMonthlyDebt: Math.round(initMonthlyDebt),
      initMonthlyIncome: Math.round(initMonthlyIncome),
      initMonthlyExpense: Math.round(initMonthlyExpense),
      weightedReturnPct,
      assetBreakdown,
      lieFlat,
      fireYear,
      fireAge,
      fireYearsLeft,
      debtFreeYear,
      netPositiveYear,
      deficitYear,
      endNetWorth: endPoint.netWorth,
      endTotalAssets: endPoint.totalAssets,
      projectionYears: years,
      rank,
    },
    timeline,
    milestones,
  };
}
