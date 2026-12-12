ALTER TABLE posts ADD COLUMN original_post_id TEXT;
ALTER TABLE posts ADD COLUMN share_count INTEGER NOT NULL DEFAULT 0 CHECK (share_count >= 0);

CREATE INDEX idx_posts_original_post ON posts (original_post_id, created_at DESC);
CREATE INDEX idx_posts_share_count ON posts (share_count DESC);

CREATE TABLE post_repost_shares (
  id TEXT PRIMARY KEY NOT NULL,
  original_post_id TEXT NOT NULL,
  repost_post_id TEXT NOT NULL,
  shared_by TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (original_post_id) REFERENCES posts (id) ON DELETE CASCADE,
  FOREIGN KEY (repost_post_id) REFERENCES posts (id) ON DELETE CASCADE,
  FOREIGN KEY (shared_by) REFERENCES users (id) ON DELETE CASCADE,
  UNIQUE (shared_by, idempotency_key)
);

CREATE UNIQUE INDEX idx_post_repost_share_unique
  ON post_repost_shares (original_post_id, repost_post_id);
CREATE INDEX idx_post_repost_shares_original
  ON post_repost_shares (original_post_id, created_at DESC);

CREATE TABLE post_story_shares (
  id TEXT PRIMARY KEY NOT NULL,
  original_post_id TEXT NOT NULL,
  story_id TEXT NOT NULL,
  shared_by TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (original_post_id) REFERENCES posts (id) ON DELETE CASCADE,
  FOREIGN KEY (story_id) REFERENCES stories (id) ON DELETE CASCADE,
  FOREIGN KEY (shared_by) REFERENCES users (id) ON DELETE CASCADE,
  UNIQUE (shared_by, idempotency_key),
  UNIQUE (shared_by, original_post_id)
);

CREATE INDEX idx_post_story_shares_original
  ON post_story_shares (original_post_id, created_at DESC);

CREATE TABLE post_share_rate_limits (
  user_id TEXT PRIMARY KEY NOT NULL,
  window_started_at INTEGER NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

ALTER TABLE stories ADD COLUMN shared_post_id TEXT;
CREATE INDEX idx_stories_shared_post ON stories (shared_post_id);

DROP INDEX IF EXISTS idx_post_notifications_recipient;
ALTER TABLE post_notifications RENAME TO post_notifications_legacy;
CREATE TABLE post_notifications (
  id TEXT PRIMARY KEY NOT NULL,
  recipient_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  notification_type TEXT NOT NULL
    CHECK (notification_type IN ('like', 'comment', 'share', 'story_share')),
  created_at TEXT NOT NULL,
  read_at TEXT,
  FOREIGN KEY (recipient_id) REFERENCES users (id) ON DELETE CASCADE,
  FOREIGN KEY (actor_id) REFERENCES users (id) ON DELETE CASCADE,
  FOREIGN KEY (post_id) REFERENCES posts (id) ON DELETE CASCADE
);
INSERT INTO post_notifications (id, recipient_id, actor_id, post_id, notification_type, created_at, read_at)
SELECT id, recipient_id, actor_id, post_id, notification_type, created_at, read_at
FROM post_notifications_legacy;
DROP TABLE post_notifications_legacy;
CREATE INDEX idx_post_notifications_recipient
  ON post_notifications (recipient_id, created_at DESC);
