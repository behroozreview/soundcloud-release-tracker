CREATE TABLE artists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  username TEXT NOT NULL,
  permalink_url TEXT NOT NULL,
  avatar_url TEXT,
  added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE releases (
  id TEXT PRIMARY KEY,
  artist_id TEXT NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  release_type TEXT NOT NULL CHECK (release_type IN ('single', 'album')),
  title TEXT NOT NULL,
  permalink_url TEXT NOT NULL,
  artwork_url TEXT,
  release_date TEXT NOT NULL,
  playback_count INTEGER NOT NULL DEFAULT 0,
  track_count INTEGER NOT NULL DEFAULT 1,
  last_synced_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX releases_release_date_idx ON releases(release_date);
CREATE INDEX releases_artist_date_idx ON releases(artist_id, release_date);
