CREATE TABLE story_sync_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  story_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_story_sync_events_story ON story_sync_events (story_id, id);

CREATE TRIGGER story_sync_insert
AFTER INSERT ON stories
BEGIN
  INSERT INTO story_sync_events (story_id, author_id, operation)
  VALUES (NEW.id, NEW.user_id, 'upsert');
END;

CREATE TRIGGER story_sync_delete
BEFORE DELETE ON stories
BEGIN
  INSERT INTO story_sync_events (story_id, author_id, operation)
  VALUES (OLD.id, OLD.user_id, 'delete');
END;

CREATE TRIGGER story_sync_view
AFTER INSERT ON story_views
BEGIN
  INSERT INTO story_sync_events (story_id, author_id, operation)
  SELECT NEW.story_id, stories.user_id, 'upsert'
  FROM stories WHERE stories.id = NEW.story_id;
END;
