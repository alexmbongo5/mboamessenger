CREATE TABLE push_tokens (
  token TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  show_preview INTEGER NOT NULL DEFAULT 1 CHECK (show_preview IN (0, 1)),
  sound INTEGER NOT NULL DEFAULT 1 CHECK (sound IN (0, 1)),
  vibration INTEGER NOT NULL DEFAULT 1 CHECK (vibration IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX idx_push_tokens_user_id ON push_tokens (user_id);

CREATE TABLE mutes (
  conversation_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  muted_until INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (conversation_id, user_id),
  FOREIGN KEY (conversation_id) REFERENCES conversations (id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX idx_mutes_user_expiry ON mutes (user_id, muted_until);
