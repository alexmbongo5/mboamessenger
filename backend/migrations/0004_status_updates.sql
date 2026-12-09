CREATE TABLE status_updates (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  body TEXT,
  media_type TEXT CHECK (media_type IN ('image', 'video')),
  media_key TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CHECK (body IS NOT NULL OR media_key IS NOT NULL),
  CHECK (
    (media_key IS NULL AND media_type IS NULL)
    OR (media_key IS NOT NULL AND media_type IS NOT NULL)
  ),
  CHECK (body IS NULL OR length(body) BETWEEN 1 AND 700)
);

CREATE INDEX idx_status_updates_active
  ON status_updates (expires_at, created_at DESC);

CREATE INDEX idx_status_updates_user_active
  ON status_updates (user_id, expires_at, created_at DESC);
