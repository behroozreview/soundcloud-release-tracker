ALTER TABLE releases ADD COLUMN description TEXT;

CREATE TABLE release_notifications (
  release_id TEXT PRIMARY KEY,
  message_text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  sent_at TEXT
);

CREATE INDEX release_notifications_pending_idx ON release_notifications(sent_at, created_at);
