ALTER TABLE release_notifications ADD COLUMN release_date TEXT;

CREATE INDEX release_notifications_pending_release_date_idx
  ON release_notifications(sent_at, release_date, created_at);
