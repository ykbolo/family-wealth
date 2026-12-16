-- 多家庭账号体系（用户名唯一 + PBKDF2-SHA256 密文密码 + 家庭专属 AI Token 哈希）
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  household_id TEXT NOT NULL,
  ai_token_hash TEXT,
  ai_token_preview TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_ai_hash ON users(ai_token_hash);
