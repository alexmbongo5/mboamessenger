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
END;
