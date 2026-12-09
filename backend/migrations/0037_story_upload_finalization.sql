ALTER TABLE stories ADD COLUMN status TEXT NOT NULL DEFAULT 'ready'
  CHECK (status IN ('uploading', 'ready'));
ALTER TABLE stories ADD COLUMN published_at TEXT;
UPDATE stories SET status = 'ready', published_at = created_at;

ALTER TABLE story_uploads ADD COLUMN status TEXT NOT NULL DEFAULT 'uploading'
  CHECK (status IN ('uploading', 'uploaded'));
ALTER TABLE story_uploads ADD COLUMN uploaded_at INTEGER;

CREATE INDEX idx_story_uploads_status_expiry
  ON story_uploads (status, expires_at);
