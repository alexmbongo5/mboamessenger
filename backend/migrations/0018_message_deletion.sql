ALTER TABLE messages ADD COLUMN deleted_for_all INTEGER NOT NULL DEFAULT 0
  CHECK (deleted_for_all IN (0, 1));
ALTER TABLE messages ADD COLUMN deleted_at TEXT;

CREATE TABLE message_suppressions (
  message_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  deleted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (message_id, user_id),
  FOREIGN KEY (message_id) REFERENCES messages (id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX idx_message_suppressions_user
  ON message_suppressions (user_id, message_id);

CREATE TABLE message_delete_rate_limits (
  user_id TEXT PRIMARY KEY NOT NULL,
  window_started_at INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE TRIGGER sync_message_deleted_for_all
AFTER UPDATE OF deleted_for_all ON messages
WHEN OLD.deleted_for_all = 0 AND NEW.deleted_for_all = 1
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT user_id, 'message', NEW.id, NEW.conversation_id, 'upsert'
  FROM participants WHERE conversation_id = NEW.conversation_id;

  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT user_id, 'conversation', NEW.conversation_id, NEW.conversation_id, 'upsert'
  FROM participants WHERE conversation_id = NEW.conversation_id;
END;

CREATE TRIGGER sync_message_suppression_insert
AFTER INSERT ON message_suppressions
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT NEW.user_id, 'message', NEW.message_id, messages.conversation_id, 'delete'
  FROM messages WHERE messages.id = NEW.message_id AND messages.deleted_for_all = 0;

  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT NEW.user_id, 'conversation', messages.conversation_id, messages.conversation_id, 'upsert'
  FROM messages WHERE messages.id = NEW.message_id;
END;
