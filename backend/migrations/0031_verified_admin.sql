ALTER TABLE users ADD COLUMN is_verified INTEGER NOT NULL DEFAULT 0
  CHECK (is_verified IN (0, 1));
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'
  CHECK (role IN ('user', 'admin'));
ALTER TABLE users ADD COLUMN deleted_at TEXT;
ALTER TABLE users ADD COLUMN deletion_reason TEXT;

DROP TRIGGER sync_user_update;

CREATE TRIGGER sync_user_update
AFTER UPDATE OF username, display_name, avatar_url, keep_archived, language,
                is_verified, role, deleted_at
ON users
BEGIN
  INSERT INTO sync_events (user_id, entity_type, entity_id, conversation_id, operation)
  SELECT DISTINCT recipient.user_id, 'user', NEW.id, NULL, 'upsert'
  FROM participants AS owner
  JOIN participants AS recipient ON recipient.conversation_id = owner.conversation_id
  WHERE owner.user_id = NEW.id
  UNION
  SELECT NEW.id, 'user', NEW.id, NULL, 'upsert';
END;

CREATE TABLE admin_audit_log (
  id TEXT PRIMARY KEY NOT NULL,
  admin_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  motif TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (admin_id) REFERENCES users (id)
);

CREATE INDEX idx_admin_audit_log_created_at ON admin_audit_log (created_at DESC);

CREATE TABLE admin_rate_limits (
  admin_id TEXT NOT NULL,
  window_started_at INTEGER NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  PRIMARY KEY (admin_id)
);

CREATE TABLE auth_account_lockouts (
  username_key TEXT PRIMARY KEY NOT NULL,
  failed_attempts INTEGER NOT NULL CHECK (failed_attempts >= 0),
  locked_until INTEGER
);

CREATE TABLE admin_broadcast_limits (
  admin_id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (admin_id) REFERENCES users (id)
);
