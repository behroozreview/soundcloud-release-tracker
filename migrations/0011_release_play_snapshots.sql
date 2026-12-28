CREATE TABLE release_play_snapshots (
  release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
  snapshot_day TEXT NOT NULL,
  playback_count INTEGER NOT NULL,
  collected_at TEXT NOT NULL,
  PRIMARY KEY (release_id, snapshot_day)
);
