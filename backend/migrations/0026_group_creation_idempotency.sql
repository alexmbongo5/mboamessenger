ALTER TABLE conversations ADD COLUMN creation_client_id TEXT;
ALTER TABLE conversations ADD COLUMN creation_payload_hash TEXT;

CREATE UNIQUE INDEX idx_conversations_creation_client
  ON conversations (created_by, creation_client_id)
  WHERE creation_client_id IS NOT NULL;
