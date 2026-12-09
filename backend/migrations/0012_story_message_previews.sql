ALTER TABLE messages ADD COLUMN story_id TEXT REFERENCES stories (id) ON DELETE SET NULL;

CREATE INDEX idx_messages_story_id ON messages (story_id);
