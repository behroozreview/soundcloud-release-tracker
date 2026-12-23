ALTER TABLE releases ADD COLUMN collection_type TEXT;

CREATE TABLE release_tracks (
  release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
  track_id TEXT NOT NULL,
  title TEXT NOT NULL,
  permalink_url TEXT NOT NULL,
  playback_count INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL,
  PRIMARY KEY (release_id, track_id)
);

CREATE INDEX release_tracks_release_position_idx ON release_tracks(release_id, position);
