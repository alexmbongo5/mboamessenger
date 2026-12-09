ALTER TABLE users ADD COLUMN about TEXT;

CREATE TABLE profile_avatar_uploads (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  avatar_key TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX idx_profile_avatar_uploads_expiry
  ON profile_avatar_uploads (expires_at);
