ALTER TABLE participants ADD COLUMN pinned_at TEXT;
ALTER TABLE participants ADD COLUMN archived_at TEXT;
ALTER TABLE participants ADD COLUMN muted_at TEXT;
ALTER TABLE participants ADD COLUMN last_read_at TEXT;

CREATE INDEX idx_participants_user_pinned
  ON participants (user_id, pinned_at, conversation_id);
