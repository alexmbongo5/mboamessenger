ALTER TABLE users ADD COLUMN keep_archived INTEGER NOT NULL DEFAULT 1
  CHECK (keep_archived IN (0, 1));

CREATE TABLE conversation_state_rate_limits (
  user_id TEXT PRIMARY KEY NOT NULL,
  window_started_at INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

DROP TRIGGER sync_user_update;

CREATE TRIGGER sync_user_update
AFTER UPDATE OF username, display_name, avatar_url, keep_archived ON users
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT user_id, 'user', NEW.id, conversation_id, 'upsert'
  FROM participants
  WHERE user_id = NEW.id;
END;

DROP TRIGGER sync_participant_update;

CREATE TRIGGER sync_participant_update
AFTER UPDATE OF
  archived_at, pinned_at, muted_at, last_read_at, hidden_at,
  archived, deleted_at, cleared_before_seq, pinned, muted_until
ON participants
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  VALUES (NEW.user_id, 'conversation', NEW.conversation_id, NEW.conversation_id, 'upsert');

  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT message.sender_id, 'message', message.id, message.conversation_id, 'upsert'
  FROM messages AS message
  WHERE NEW.last_read_at IS NOT OLD.last_read_at
    AND message.conversation_id = NEW.conversation_id
    AND message.sender_id != NEW.user_id;
END;

DROP TRIGGER unhide_conversation_on_new_message;

CREATE TRIGGER unhide_conversation_on_new_message
AFTER INSERT ON messages
BEGIN
  UPDATE participants
  SET hidden_at = NULL,
      deleted_at = CASE
        WHEN user_id != NEW.sender_id THEN NULL
        ELSE deleted_at
      END,
      archived = CASE
        WHEN user_id != NEW.sender_id
          AND archived = 1
          AND COALESCE((
            SELECT users.keep_archived
            FROM users
            WHERE users.id = participants.user_id
          ), 1) = 0
          THEN 0
        ELSE archived
      END,
      archived_at = CASE
        WHEN user_id != NEW.sender_id
          AND archived = 1
          AND COALESCE((
            SELECT users.keep_archived
            FROM users
            WHERE users.id = participants.user_id
          ), 1) = 0
          THEN NULL
        ELSE archived_at
      END
  WHERE conversation_id = NEW.conversation_id
    AND (
      user_id = NEW.sender_id
      OR NOT EXISTS (
        SELECT 1
        FROM conversations AS direct_conversation
        JOIN blocks ON (
          (blocks.blocker_id = participants.user_id AND blocks.blocked_id = NEW.sender_id)
          OR (blocks.blocked_id = participants.user_id AND blocks.blocker_id = NEW.sender_id)
        )
        WHERE direct_conversation.id = NEW.conversation_id
          AND direct_conversation.type = 'direct'
      )
    )
    AND (
      hidden_at IS NOT NULL
      OR (user_id != NEW.sender_id AND deleted_at IS NOT NULL)
      OR (
        user_id != NEW.sender_id
        AND archived = 1
        AND COALESCE((
          SELECT users.keep_archived
          FROM users
          WHERE users.id = participants.user_id
        ), 1) = 0
      )
    );
END;
