ALTER TABLE media_cleanup ADD COLUMN media_id TEXT;

DROP TRIGGER IF EXISTS queue_deleted_message_media;

CREATE TRIGGER queue_deleted_message_media
BEFORE DELETE ON messages
BEGIN
  INSERT INTO media_cleanup (media_id, media_key, thumb_key)
  SELECT id, media_key, thumb_key FROM media WHERE message_id = OLD.id;
END;

CREATE TABLE reports (
  id TEXT PRIMARY KEY NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  merged_idempotency_keys TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(merged_idempotency_keys)),
  reporter_id TEXT NOT NULL,
  reporter_username TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('user', 'post', 'comment', 'story', 'message')),
  target_id TEXT NOT NULL,
  target_user_id TEXT,
  target_username TEXT NOT NULL,
  target_display_name TEXT NOT NULL,
  target_avatar_url TEXT,
  reason TEXT NOT NULL CHECK (reason IN (
    'spam',
    'harassment_threats',
    'inappropriate_sexual',
    'scam_fraud',
    'impersonation',
    'illegal_content',
    'other'
  )),
  comment TEXT CHECK (comment IS NULL OR length(comment) <= 500),
  conversation_id TEXT,
  block_after INTEGER NOT NULL DEFAULT 0 CHECK (block_after IN (0, 1)),
  app_version TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL CHECK (platform IN ('android', 'ios', 'web')),
  evidence_messages TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_messages)),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'in_progress', 'treated')),
  duplicate_count INTEGER NOT NULL DEFAULT 1 CHECK (duplicate_count >= 1),
  created_at TEXT NOT NULL,
  last_reported_at TEXT NOT NULL,
  email_attempts INTEGER NOT NULL DEFAULT 0,
  email_next_attempt_at INTEGER NOT NULL DEFAULT 0,
  email_sent_at TEXT
);

CREATE TABLE report_rate_limits (
  user_id TEXT PRIMARY KEY NOT NULL,
  window_started_at INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX idx_reports_status_created ON reports (status, created_at DESC, id);
CREATE INDEX idx_reports_reporter_created ON reports (reporter_id, created_at DESC);
CREATE INDEX idx_reports_target_recent ON reports (reporter_id, target_type, target_id, created_at DESC);
CREATE INDEX idx_reports_email_retry ON reports (email_next_attempt_at, created_at)
  WHERE email_sent_at IS NULL;

INSERT INTO reports (
  id, idempotency_key, reporter_id, reporter_username, target_type, target_id,
  target_user_id, target_username, target_display_name, target_avatar_url,
  reason, comment, platform, created_at, last_reported_at, email_sent_at
)
SELECT
  'legacy:' || r.id, 'legacy:' || r.id, r.reporter_id, reporter.username, 'post', r.post_id,
  post.author_id, target.username, target.display_name, target.avatar_url,
  'other', r.reason, 'web', r.created_at, r.created_at, r.created_at
FROM post_reports AS r
JOIN users AS reporter ON reporter.id = r.reporter_id
JOIN posts AS post ON post.id = r.post_id
JOIN users AS target ON target.id = post.author_id;
