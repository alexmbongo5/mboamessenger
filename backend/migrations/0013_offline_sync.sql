CREATE TABLE sync_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('conversation', 'message', 'user')),
  entity_id TEXT NOT NULL,
  conversation_id TEXT,
  operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete'))
);

CREATE INDEX idx_sync_events_user_cursor
  ON sync_events (user_id, id);

CREATE TRIGGER sync_message_insert
AFTER INSERT ON messages
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT user_id, 'message', NEW.id, NEW.conversation_id, 'upsert'
  FROM participants WHERE conversation_id = NEW.conversation_id;
END;

CREATE TRIGGER sync_message_delete
BEFORE DELETE ON messages
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT user_id, 'message', OLD.id, OLD.conversation_id, 'delete'
  FROM participants WHERE conversation_id = OLD.conversation_id;
END;

CREATE TRIGGER sync_message_delivery_update
AFTER UPDATE OF delivered_at ON messages
WHEN OLD.delivered_at IS NOT NEW.delivered_at
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT NEW.sender_id, 'message', NEW.id, NEW.conversation_id, 'upsert'
  WHERE NEW.delivered_at IS NOT NULL;
END;

CREATE TRIGGER sync_conversation_update
AFTER UPDATE ON conversations
WHEN OLD.updated_at != NEW.updated_at OR OLD.title != NEW.title
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT user_id, 'conversation', NEW.id, NEW.id, 'upsert'
  FROM participants WHERE conversation_id = NEW.id;
END;

CREATE TRIGGER sync_conversation_delete
BEFORE DELETE ON conversations
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT user_id, 'conversation', OLD.id, OLD.id, 'delete'
  FROM participants WHERE conversation_id = OLD.id;
END;

CREATE TRIGGER sync_participant_insert
AFTER INSERT ON participants
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  VALUES (NEW.user_id, 'conversation', NEW.conversation_id, NEW.conversation_id, 'upsert');
END;

CREATE TRIGGER sync_participant_update
AFTER UPDATE OF archived_at, pinned_at, muted_at, last_read_at ON participants
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  VALUES (
    NEW.user_id,
    'conversation',
    NEW.conversation_id,
    NEW.conversation_id,
    CASE WHEN NEW.archived_at IS NULL THEN 'upsert' ELSE 'delete' END
  );
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT message.sender_id, 'message', message.id, message.conversation_id, 'upsert'
  FROM messages AS message
  WHERE NEW.last_read_at IS NOT OLD.last_read_at
    AND message.conversation_id = NEW.conversation_id
    AND message.sender_id != NEW.user_id;
END;

CREATE TRIGGER sync_participant_delete
BEFORE DELETE ON participants
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  VALUES (OLD.user_id, 'conversation', OLD.conversation_id, OLD.conversation_id, 'delete');
END;

CREATE TRIGGER sync_user_update
AFTER UPDATE OF username, display_name, avatar_url ON users
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT user_id, 'user', NEW.id, conversation_id, 'upsert'
  FROM participants WHERE user_id = NEW.id;
END;

INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
SELECT p.user_id, 'conversation', p.conversation_id, p.conversation_id, 'upsert'
FROM participants AS p;

INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
SELECT p.user_id, 'message', m.id, m.conversation_id, 'upsert'
FROM messages AS m
JOIN participants AS p ON p.conversation_id = m.conversation_id;
