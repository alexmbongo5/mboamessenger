UPDATE participants
SET pinned = 0,
    pinned_at = NULL
WHERE archived = 1
   OR deleted_at IS NOT NULL;

CREATE INDEX idx_participants_user_active_pins
  ON participants (user_id, pinned, archived, deleted_at, pinned_at, conversation_id);
