ALTER TABLE participants ADD COLUMN hidden_at TEXT;

DROP TRIGGER sync_participant_update;

CREATE TRIGGER sync_participant_update
AFTER UPDATE OF archived_at, pinned_at, muted_at, last_read_at, hidden_at ON participants
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  VALUES (
    NEW.user_id,
    'conversation',
    NEW.conversation_id,
    NEW.conversation_id,
    CASE WHEN NEW.archived_at IS NOT NULL OR NEW.hidden_at IS NOT NULL
      THEN 'delete' ELSE 'upsert' END
  );
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT message.sender_id, 'message', message.id, message.conversation_id, 'upsert'
  FROM messages AS message
  WHERE NEW.last_read_at IS NOT OLD.last_read_at
    AND message.conversation_id = NEW.conversation_id
    AND message.sender_id != NEW.user_id;
END;

CREATE TRIGGER unhide_conversation_on_new_message
AFTER INSERT ON messages
BEGIN
  UPDATE participants
  SET hidden_at = NULL
  WHERE conversation_id = NEW.conversation_id AND hidden_at IS NOT NULL;
END;

DROP TRIGGER sync_message_suppression_insert;

CREATE TRIGGER sync_message_suppression_insert
AFTER INSERT ON message_suppressions
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT NEW.user_id, 'message', NEW.message_id, messages.conversation_id, 'delete'
  FROM messages WHERE messages.id = NEW.message_id;

  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT NEW.user_id, 'conversation', messages.conversation_id, messages.conversation_id, 'upsert'
  FROM messages WHERE messages.id = NEW.message_id;
END;
