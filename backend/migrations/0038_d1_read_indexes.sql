DROP INDEX idx_messages_conversation_created_at;

CREATE INDEX idx_messages_conversation_created_at_id_state
  ON messages (
    conversation_id,
    created_at DESC,
    id DESC,
    seq,
    sender_id,
    deleted_for_all
  );

CREATE INDEX idx_websocket_tickets_used_at
  ON websocket_tickets (used_at)
  WHERE used_at IS NOT NULL;
