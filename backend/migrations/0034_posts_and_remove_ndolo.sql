CREATE TABLE post_media_uploads (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL,
  media_key TEXT NOT NULL UNIQUE,
  thumbnail_key TEXT,
  media_type TEXT NOT NULL CHECK (media_type IN ('image', 'video')),
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  width INTEGER NOT NULL CHECK (width > 0),
  height INTEGER NOT NULL CHECK (height > 0),
  duration_seconds INTEGER,
  thumbnail_size INTEGER,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  uploaded_at TEXT,
  FOREIGN KEY (owner_id) REFERENCES users (id) ON DELETE CASCADE,
  CHECK (media_type != 'video' OR duration_seconds BETWEEN 1 AND 180)
);

CREATE INDEX idx_post_media_uploads_owner_expiry
  ON post_media_uploads (owner_id, expires_at);

CREATE TABLE posts (
  id TEXT PRIMARY KEY NOT NULL,
  author_id TEXT NOT NULL,
  body TEXT CHECK (body IS NULL OR length(trim(body)) <= 5000),
  caption TEXT CHECK (caption IS NULL OR length(trim(caption)) <= 300),
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  FOREIGN KEY (author_id) REFERENCES users (id) ON DELETE CASCADE,
  UNIQUE (author_id, idempotency_key)
);

CREATE INDEX idx_posts_feed ON posts (created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX idx_posts_author ON posts (author_id, created_at DESC, id DESC);

CREATE TABLE post_media (
  id TEXT PRIMARY KEY NOT NULL,
  post_id TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('image', 'video')),
  media_key TEXT NOT NULL UNIQUE,
  thumbnail_key TEXT,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  width INTEGER NOT NULL CHECK (width > 0),
  height INTEGER NOT NULL CHECK (height > 0),
  duration_seconds INTEGER,
  created_at TEXT NOT NULL,
  FOREIGN KEY (post_id) REFERENCES posts (id) ON DELETE CASCADE,
  CHECK (media_type != 'video' OR duration_seconds BETWEEN 1 AND 180)
);

CREATE INDEX idx_post_media_post ON post_media (post_id);

CREATE TABLE post_likes (
  post_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (post_id, user_id),
  FOREIGN KEY (post_id) REFERENCES posts (id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX idx_post_likes_user ON post_likes (user_id, post_id);

CREATE TABLE post_comments (
  id TEXT PRIMARY KEY NOT NULL,
  post_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  body TEXT NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 2000),
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (post_id) REFERENCES posts (id) ON DELETE CASCADE,
  FOREIGN KEY (author_id) REFERENCES users (id) ON DELETE CASCADE,
  UNIQUE (author_id, idempotency_key)
);

CREATE INDEX idx_post_comments_post ON post_comments (post_id, created_at ASC, id ASC);
CREATE INDEX idx_post_comments_author ON post_comments (author_id, post_id);

CREATE TABLE post_shares (
  id TEXT PRIMARY KEY NOT NULL,
  post_id TEXT NOT NULL,
  shared_by TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (post_id) REFERENCES posts (id) ON DELETE CASCADE,
  FOREIGN KEY (shared_by) REFERENCES users (id) ON DELETE CASCADE,
  FOREIGN KEY (conversation_id) REFERENCES conversations (id) ON DELETE CASCADE,
  UNIQUE (shared_by, idempotency_key)
);

CREATE INDEX idx_post_shares_post ON post_shares (post_id, created_at DESC);
CREATE INDEX idx_post_shares_conversation ON post_shares (conversation_id, created_at DESC);

CREATE TABLE post_reports (
  id TEXT PRIMARY KEY NOT NULL,
  post_id TEXT NOT NULL,
  reporter_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 500),
  created_at TEXT NOT NULL,
  FOREIGN KEY (post_id) REFERENCES posts (id) ON DELETE CASCADE,
  FOREIGN KEY (reporter_id) REFERENCES users (id) ON DELETE CASCADE,
  UNIQUE (post_id, reporter_id)
);

CREATE INDEX idx_post_reports_post ON post_reports (post_id, created_at);

CREATE TABLE post_notifications (
  id TEXT PRIMARY KEY NOT NULL,
  recipient_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  notification_type TEXT NOT NULL CHECK (notification_type IN ('like', 'comment')),
  created_at TEXT NOT NULL,
  read_at TEXT,
  FOREIGN KEY (recipient_id) REFERENCES users (id) ON DELETE CASCADE,
  FOREIGN KEY (actor_id) REFERENCES users (id) ON DELETE CASCADE,
  FOREIGN KEY (post_id) REFERENCES posts (id) ON DELETE CASCADE
);

CREATE INDEX idx_post_notifications_recipient ON post_notifications (recipient_id, created_at DESC);

ALTER TABLE messages ADD COLUMN shared_post_id TEXT;
CREATE INDEX idx_messages_shared_post ON messages (shared_post_id);

DROP TABLE ndolo_reports;
DROP TABLE ndolo_rate_limits;
DROP TABLE ndolo_preferences;
DROP TABLE ndolo_posts;