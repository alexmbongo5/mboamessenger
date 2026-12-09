ALTER TABLE users ADD COLUMN email TEXT
  CHECK (email IS NULL OR (email = lower(email) AND length(email) <= 254));

ALTER TABLE users ADD COLUMN email_verifie INTEGER NOT NULL DEFAULT 0
  CHECK (email_verifie IN (0, 1));

ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0
  CHECK (token_version >= 0);

ALTER TABLE websocket_tickets ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0
  CHECK (token_version >= 0);

CREATE UNIQUE INDEX idx_users_email_nocase
  ON users (email COLLATE NOCASE)
  WHERE email IS NOT NULL;

CREATE TABLE email_verifications (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  email_cible TEXT NOT NULL CHECK (email_cible = lower(email_cible)),
  code_hash TEXT NOT NULL,
  expire_le INTEGER NOT NULL,
  tentatives INTEGER NOT NULL DEFAULT 0 CHECK (tentatives BETWEEN 0 AND 5),
  "créé_le" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX idx_email_verifications_user_expiry
  ON email_verifications (user_id, expire_le);

CREATE INDEX idx_email_verifications_target_expiry
  ON email_verifications (email_cible, expire_le);

CREATE TABLE password_resets (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expire_le INTEGER NOT NULL,
  tentatives INTEGER NOT NULL DEFAULT 0 CHECK (tentatives BETWEEN 0 AND 5),
  "utilisé" INTEGER NOT NULL DEFAULT 0 CHECK ("utilisé" IN (0, 1)),
  "créé_le" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX idx_password_resets_user_expiry
  ON password_resets (user_id, expire_le);
