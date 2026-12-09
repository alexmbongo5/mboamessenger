ALTER TABLE participants ADD COLUMN last_delivered_seq INTEGER NOT NULL DEFAULT 0
  CHECK (last_delivered_seq >= 0);
ALTER TABLE participants ADD COLUMN last_read_seq INTEGER NOT NULL DEFAULT 0
  CHECK (last_read_seq >= 0);

UPDATE participants
SET last_read_seq = COALESCE((
  SELECT MAX(message.seq)
  FROM messages AS message
  WHERE message.conversation_id = participants.conversation_id
    AND message.sender_id != participants.user_id
    AND message.created_at <= COALESCE(participants.last_read_at, participants.joined_at)
), 0);

UPDATE participants
SET last_delivered_seq = COALESCE((
  SELECT MAX(message.seq)
  FROM messages AS message
  JOIN conversations AS conversation
    ON conversation.id = message.conversation_id
  WHERE message.conversation_id = participants.conversation_id
    AND conversation.type = 'direct'
    AND message.sender_id != participants.user_id
    AND message.delivered_at IS NOT NULL
), 0);

DROP TRIGGER sync_participant_update;

CREATE TRIGGER sync_participant_update
AFTER UPDATE OF archived_at, pinned_at, muted_at, last_read_at,
                last_delivered_seq, last_read_seq ON participants
WHEN OLD.archived_at IS NOT NEW.archived_at
  OR OLD.pinned_at IS NOT NEW.pinned_at
  OR OLD.muted_at IS NOT NEW.muted_at
  OR OLD.last_read_at IS NOT NEW.last_read_at
  OR OLD.last_delivered_seq IS NOT NEW.last_delivered_seq
  OR OLD.last_read_seq IS NOT NEW.last_read_seq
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
  SELECT DISTINCT message.sender_id, 'conversation', NEW.conversation_id,
         NEW.conversation_id, 'upsert'
  FROM messages AS message
  WHERE message.conversation_id = NEW.conversation_id
    AND message.sender_id != NEW.user_id
    AND (
      (
        NEW.last_delivered_seq > OLD.last_delivered_seq
        AND message.seq > OLD.last_delivered_seq
        AND message.seq <= NEW.last_delivered_seq
      )
      OR (
        NEW.last_read_seq > OLD.last_read_seq
        AND message.seq > OLD.last_read_seq
        AND message.seq <= NEW.last_read_seq
      )
    );
END;
