ALTER TABLE release_play_snapshots ADD COLUMN sample_type TEXT NOT NULL DEFAULT 'daily'
  CHECK (sample_type IN ('daily', 'historical'));

CREATE UNIQUE INDEX release_play_snapshots_historical_month_idx
  ON release_play_snapshots (release_id, substr(snapshot_day, 1, 7))
  WHERE sample_type = 'historical';
