CREATE TABLE stories (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('photo', 'video', 'text')),
  body TEXT,
  caption TEXT,
  media_key TEXT UNIQUE,
  content_type TEXT,
  background_color TEXT,
  pattern TEXT,
  font TEXT,
  duration_seconds INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CHECK (
    (type = 'text' AND body IS NOT NULL AND media_key IS NULL AND content_type IS NULL)
    OR (type IN ('photo', 'video') AND body IS NULL AND media_key IS NOT NULL AND content_type IS NOT NULL)
  ),
  CHECK (body IS NULL OR length(body) BETWEEN 1 AND 700),
  CHECK (caption IS NULL OR length(caption) <= 300),
  CHECK (type != 'video' OR (duration_seconds IS NOT NULL AND duration_seconds BETWEEN 1 AND 30))
);

CREATE INDEX idx_stories_active_feed ON stories (expires_at, created_at DESC, user_id);
CREATE INDEX idx_stories_user_active ON stories (user_id, expires_at, created_at DESC);

CREATE TABLE story_views (
  story_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  viewed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (story_id, user_id),
  FOREIGN KEY (story_id) REFERENCES stories (id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX idx_story_views_user ON story_views (user_id, story_id);

CREATE TABLE story_privacy (
  user_id TEXT PRIMARY KEY NOT NULL,
  mode TEXT NOT NULL DEFAULT 'contacts' CHECK (mode IN ('contacts', 'except', 'selected')),
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE TABLE story_privacy_members (
  user_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  PRIMARY KEY (user_id, member_id),
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  FOREIGN KEY (member_id) REFERENCES users (id) ON DELETE CASCADE,
  CHECK (user_id != member_id)
);

CREATE TABLE story_uploads (
  story_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  media_key TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL,
  caption TEXT,
  duration_seconds INTEGER,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX idx_story_uploads_expiry ON story_uploads (expires_at);

CREATE TABLE story_rate_limits (
  user_id TEXT PRIMARY KEY NOT NULL,
  window_started_at INTEGER NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
