-- 《小家躺多久》Cloudflare D1 (SQLite) 数据库表结构
-- 目标库：superunderspin (fd9c635e-81d7-4aa4-afd6-9b869218af00)

CREATE TABLE IF NOT EXISTS households (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  pin_hash TEXT,
  current_age INTEGER NOT NULL DEFAULT 32,
  retire_age INTEGER NOT NULL DEFAULT 55,
  target_age INTEGER NOT NULL DEFAULT 65,
  inflation_rate REAL NOT NULL DEFAULT 2.0,
  city_tier TEXT NOT NULL DEFAULT '新一线',
  last_accrued_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  household_id TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,           -- cash / deposit / fund / stock / gold / provident / property / other
  balance REAL NOT NULL DEFAULT 0,  -- 当前绝对值余额（元）
  annual_return_rate REAL NOT NULL DEFAULT 0, -- 预期年化收益率（%）
  monthly_delta REAL NOT NULL DEFAULT 0,      -- 每月预设自动增减额（如定投 +4000 / 公积金 +4800）
  auto_accrue INTEGER NOT NULL DEFAULT 1,     -- 是否参与自动演进（1=是, 0=否）
  is_liquid INTEGER NOT NULL DEFAULT 1,       -- 是否流动资产（房产=0，其余=1）
  note TEXT DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS liabilities (
  id TEXT PRIMARY KEY,
  household_id TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,           -- mortgage_commercial / mortgage_provident / car_loan / consumer_loan / other
  balance REAL NOT NULL DEFAULT 0,  -- 当前剩余本金绝对值（元）
  annual_rate REAL NOT NULL DEFAULT 3.2,      -- 年利率（%）
  remaining_months INTEGER NOT NULL DEFAULT 240,
  repayment_method TEXT NOT NULL DEFAULT 'equal_payment', -- equal_payment 等额本息 / equal_principal 等额本金
  auto_accrue INTEGER NOT NULL DEFAULT 1,
  note TEXT DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cashflows (
  id TEXT PRIMARY KEY,
  household_id TEXT NOT NULL,
  name TEXT NOT NULL,
  direction TEXT NOT NULL,          -- income / expense
  category TEXT NOT NULL,           -- salary / bonus / rent / living / child / elder / insurance / flexible / prepay_mortgage / other
  amount REAL NOT NULL DEFAULT 0,   -- 单次金额（元）
  frequency TEXT NOT NULL DEFAULT 'monthly',  -- monthly / quarterly / yearly / once
  start_year INTEGER NOT NULL DEFAULT 2026,
  end_year INTEGER,
  trigger_ym TEXT,                  -- frequency='once' 时的执行年月，如 '2030-06'
  growth_rate REAL NOT NULL DEFAULT 0,        -- 年增长/通胀率（%）
  is_flexible INTEGER NOT NULL DEFAULT 0,     -- 是否灵活机动项（1=是）
  note TEXT DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS balance_logs (
  id TEXT PRIMARY KEY,
  household_id TEXT NOT NULL,
  target_type TEXT NOT NULL,        -- asset / liability / cashflow
  target_id TEXT NOT NULL,
  target_name TEXT NOT NULL,
  old_value REAL,
  new_value REAL NOT NULL,
  source TEXT NOT NULL,             -- mcp / ai_api / auto_accrue / ui
  note TEXT DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS share_links (
  token TEXT PRIMARY KEY,
  household_id TEXT NOT NULL,
  title TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL          -- 24 小时（1 天）有效
);

CREATE INDEX IF NOT EXISTS idx_assets_hh ON assets(household_id);
CREATE INDEX IF NOT EXISTS idx_liabilities_hh ON liabilities(household_id);
CREATE INDEX IF NOT EXISTS idx_cashflows_hh ON cashflows(household_id);
CREATE INDEX IF NOT EXISTS idx_logs_hh ON balance_logs(household_id, created_at);
CREATE INDEX IF NOT EXISTS idx_share_exp ON share_links(expires_at);
