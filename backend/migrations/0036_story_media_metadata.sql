ALTER TABLE stories ADD COLUMN media_size INTEGER CHECK (media_size IS NULL OR media_size > 0);
ALTER TABLE stories ADD COLUMN media_width INTEGER CHECK (media_width IS NULL OR media_width > 0);
ALTER TABLE stories ADD COLUMN media_height INTEGER CHECK (media_height IS NULL OR media_height > 0);
ALTER TABLE stories ADD COLUMN thumbnail_key TEXT;
ALTER TABLE stories ADD COLUMN thumbnail_size INTEGER CHECK (thumbnail_size IS NULL OR thumbnail_size > 0);

ALTER TABLE story_uploads ADD COLUMN media_size INTEGER CHECK (media_size IS NULL OR media_size > 0);
ALTER TABLE story_uploads ADD COLUMN media_width INTEGER CHECK (media_width IS NULL OR media_width > 0);
ALTER TABLE story_uploads ADD COLUMN media_height INTEGER CHECK (media_height IS NULL OR media_height > 0);
ALTER TABLE story_uploads ADD COLUMN thumbnail_key TEXT;
ALTER TABLE story_uploads ADD COLUMN thumbnail_size INTEGER CHECK (thumbnail_size IS NULL OR thumbnail_size > 0);