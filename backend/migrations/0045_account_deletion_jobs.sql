CREATE TABLE account_deletion_jobs (
  user_id TEXT PRIMARY KEY NOT NULL,
  avatar_key TEXT,
  created_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  completed_at TEXT
);

CREATE INDEX idx_account_deletion_jobs_pending
  ON account_deletion_jobs (next_attempt_at, created_at)
  WHERE completed_at IS NULL;
