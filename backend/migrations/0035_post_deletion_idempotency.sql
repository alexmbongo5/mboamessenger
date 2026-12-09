CREATE TABLE post_deletion_requests (
  idempotency_key TEXT PRIMARY KEY NOT NULL,
  post_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_post_deletion_requests_created_at
  ON post_deletion_requests (created_at);