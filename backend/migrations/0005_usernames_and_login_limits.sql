ALTER TABLE users ADD COLUMN username TEXT;

UPDATE users
SET username = 'mboa_' || substr(replace(lower(id), '-', ''), 1, 12)
WHERE username IS NULL;

CREATE UNIQUE INDEX idx_users_username
  ON users (username COLLATE NOCASE);

CREATE TABLE auth_login_attempts (
  bucket_key TEXT PRIMARY KEY NOT NULL,
  window_started_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL CHECK (attempts > 0)
);

CREATE INDEX idx_auth_login_attempts_window
  ON auth_login_attempts (window_started_at);
