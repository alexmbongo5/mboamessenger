ALTER TABLE conversations ADD COLUMN avatar_key TEXT;
ALTER TABLE conversations ADD COLUMN avatar_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversations ADD COLUMN group_info_permission TEXT NOT NULL DEFAULT 'admins'
  CHECK (group_info_permission IN ('admins', 'members'));

UPDATE conversations
SET avatar_key = substr(avatar_url, length(avatar_url) - 35)
WHERE avatar_url LIKE '%/api/group-avatars/%'
  AND length(avatar_url) >= 36;

CREATE TABLE group_avatar_uploads (
  token_hash TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  avatar_key TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  expires_at INTEGER NOT NULL,
  uploaded_at INTEGER,
  FOREIGN KEY (conversation_id) REFERENCES conversations (id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX idx_group_avatar_uploads_expiry
  ON group_avatar_uploads (expires_at);

CREATE TABLE group_avatar_rate_limits (
  conversation_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  window_started_at INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, user_id),
  FOREIGN KEY (conversation_id) REFERENCES conversations (id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE TABLE group_avatar_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  actor_id TEXT,
  actor_name TEXT NOT NULL,
  avatar_version INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('changed', 'removed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (conversation_id) REFERENCES conversations (id) ON DELETE CASCADE,
  FOREIGN KEY (actor_id) REFERENCES users (id) ON DELETE SET NULL,
  UNIQUE (conversation_id, avatar_version)
);

CREATE INDEX idx_group_avatar_events_conversation_version
  ON group_avatar_events (conversation_id, avatar_version DESC);
