ALTER TABLE conversations ADD COLUMN direct_key TEXT;

CREATE UNIQUE INDEX idx_conversations_direct_key
  ON conversations (direct_key);
