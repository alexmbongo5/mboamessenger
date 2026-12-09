ALTER TABLE password_resets ADD COLUMN code_salt TEXT NOT NULL DEFAULT '';
ALTER TABLE password_resets ADD COLUMN expires_at INTEGER;
ALTER TABLE password_resets ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0
  CHECK (attempts BETWEEN 0 AND 5);
ALTER TABLE password_resets ADD COLUMN used_at TEXT;
ALTER TABLE password_resets ADD COLUMN created_at TEXT;
ALTER TABLE password_resets ADD COLUMN reset_token_hash TEXT;
ALTER TABLE password_resets ADD COLUMN reset_token_expires_at INTEGER;

UPDATE password_resets
SET expires_at = expire_le,
    attempts = tentatives,
    used_at = CASE WHEN "utilisé" = 1 THEN "créé_le" ELSE NULL END,
    created_at = "créé_le";

CREATE INDEX idx_password_resets_reset_token_hash
  ON password_resets (reset_token_hash)
  WHERE reset_token_hash IS NOT NULL;

CREATE INDEX idx_password_resets_user_created
  ON password_resets (user_id, created_at DESC);
