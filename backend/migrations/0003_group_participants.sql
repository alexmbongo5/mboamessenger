CREATE INDEX idx_participants_conversation_role
  ON participants (conversation_id, role, user_id);
