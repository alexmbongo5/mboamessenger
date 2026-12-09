ALTER TABLE messages ADD COLUMN message_type TEXT NOT NULL DEFAULT 'text'
  CHECK (message_type IN ('text', 'audio', 'image', 'video', 'document', 'album'));

CREATE TABLE media (
  id TEXT PRIMARY KEY NOT NULL,
  message_id TEXT,
  owner_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('image', 'video', 'audio', 'document')),
  media_key TEXT NOT NULL UNIQUE,
  thumb_key TEXT,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  width INTEGER,
  height INTEGER,
  duration_seconds INTEGER,
  waveform TEXT,
  file_name TEXT,
  caption TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  upload_expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (message_id) REFERENCES messages (id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id) REFERENCES users (id) ON DELETE CASCADE,
  FOREIGN KEY (conversation_id) REFERENCES conversations (id) ON DELETE CASCADE
);

CREATE INDEX idx_media_message_order ON media (message_id, sort_order);
CREATE INDEX idx_media_owner_created ON media (owner_id, created_at);
CREATE INDEX idx_media_staged_expiry ON media (upload_expires_at) WHERE message_id IS NULL;

CREATE TABLE media_cleanup (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_key TEXT NOT NULL,
  thumb_key TEXT,
  queued_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TRIGGER queue_deleted_message_media
BEFORE DELETE ON messages
BEGIN
  INSERT INTO media_cleanup (media_key, thumb_key)
  SELECT media_key, thumb_key FROM media WHERE message_id = OLD.id;
END;

CREATE TABLE message_listens (
  message_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  listened_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (message_id, user_id),
  FOREIGN KEY (message_id) REFERENCES messages (id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE TABLE media_upload_rate_limits (
  user_id TEXT PRIMARY KEY NOT NULL,
  window_started_at INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE TRIGGER sync_message_listened
AFTER INSERT ON message_listens
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT participants.user_id, 'message', messages.id, messages.conversation_id, 'upsert'
  FROM messages
  JOIN participants ON participants.conversation_id = messages.conversation_id
  WHERE messages.id = NEW.message_id;
END;
