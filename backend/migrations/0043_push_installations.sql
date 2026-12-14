ALTER TABLE push_tokens ADD COLUMN installation_id TEXT;

CREATE UNIQUE INDEX idx_push_tokens_installation_id
  ON push_tokens (installation_id)
  WHERE installation_id IS NOT NULL;
