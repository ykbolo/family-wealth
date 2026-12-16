-- 支持「现实账本」+ 多个「推演 1 / 2 / 3」副本方案（推演由现实深拷贝而来）
ALTER TABLE households ADD COLUMN is_reality INTEGER NOT NULL DEFAULT 1;
ALTER TABLE households ADD COLUMN parent_household_id TEXT;
ALTER TABLE households ADD COLUMN plan_label TEXT NOT NULL DEFAULT '现实账本';

CREATE INDEX IF NOT EXISTS idx_households_parent ON households(parent_household_id);
