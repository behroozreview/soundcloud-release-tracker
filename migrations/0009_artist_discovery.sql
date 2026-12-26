CREATE TABLE discovery_candidates (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  permalink_url TEXT NOT NULL,
  avatar_url TEXT,
  followers_count INTEGER,
  description TEXT,
  sample_title TEXT,
  sample_url TEXT,
  sample_genre TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'dismissed', 'added')),
  ai_assessment TEXT,
  ai_reason TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE discovery_sources (
  candidate_id TEXT NOT NULL REFERENCES discovery_candidates(id) ON DELETE CASCADE,
  artist_id TEXT NOT NULL,
  artist_name TEXT NOT NULL,
  PRIMARY KEY (candidate_id, artist_id)
);

CREATE TABLE discovery_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX discovery_candidates_status_idx ON discovery_candidates(status, last_seen_at);
