ALTER TABLE users ADD COLUMN language TEXT NOT NULL DEFAULT 'fr'
  CHECK (language IN ('fr', 'en'));

CREATE TABLE language_update_rate_limits (
  user_id TEXT PRIMARY KEY NOT NULL,
  window_started_at INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

DROP TRIGGER sync_user_update;

CREATE TRIGGER sync_user_update
AFTER UPDATE OF username, display_name, avatar_url, keep_archived, language ON users
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT user_id, 'user', NEW.id, conversation_id, 'upsert'
  FROM participants
  WHERE user_id = NEW.id;
END;
