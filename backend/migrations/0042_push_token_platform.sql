ALTER TABLE push_tokens ADD COLUMN platform TEXT NOT NULL DEFAULT 'unknown'
  CHECK (platform IN ('android', 'ios', 'unknown'));
