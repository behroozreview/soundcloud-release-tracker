CREATE TABLE play_activity_flags (
  release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
  snapshot_day TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('jump', 'decrease')),
  previous_day TEXT NOT NULL,
  previous_count INTEGER NOT NULL,
  current_count INTEGER NOT NULL,
  elapsed_hours REAL NOT NULL,
  baseline_daily REAL,
  baseline_intervals INTEGER NOT NULL DEFAULT 0,
  detected_at TEXT NOT NULL,
  dismissed_at TEXT,
  PRIMARY KEY (release_id, snapshot_day, kind)
);
CREATE INDEX play_activity_flags_pending_idx ON play_activity_flags (dismissed_at, snapshot_day DESC);

CREATE TABLE play_activity_state (
  release_id TEXT PRIMARY KEY REFERENCES releases(id) ON DELETE CASCADE,
  processed_through TEXT NOT NULL
);
