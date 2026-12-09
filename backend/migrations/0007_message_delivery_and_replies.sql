ALTER TABLE messages ADD COLUMN client_message_id TEXT;
ALTER TABLE messages ADD COLUMN delivered_at TEXT;
ALTER TABLE messages ADD COLUMN reply_to_id TEXT;

CREATE UNIQUE INDEX idx_messages_client_message_id
  ON messages (conversation_id, sender_id, client_message_id);
