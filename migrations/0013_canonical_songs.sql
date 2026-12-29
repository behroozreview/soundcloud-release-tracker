-- Materialize candidates so choosing a replacement never scans the full catalog.
CREATE TABLE song_candidates (
  track_id TEXT NOT NULL, release_id TEXT NOT NULL, source_kind TEXT NOT NULL,
  artist_id TEXT NOT NULL, title TEXT NOT NULL, permalink_url TEXT NOT NULL,
  artwork_url TEXT, release_date TEXT NOT NULL, playback_count INTEGER NOT NULL,
  date_known INTEGER NOT NULL,
  PRIMARY KEY (track_id, release_id, source_kind)
);
CREATE INDEX song_candidates_winner_idx ON song_candidates
  (track_id, date_known DESC, release_date ASC, (CASE WHEN release_id LIKE 'playlist:%' THEN 0 ELSE 1 END), release_id);
CREATE INDEX song_candidates_release_idx ON song_candidates (release_id);
CREATE TABLE canonical_songs (
  track_id TEXT PRIMARY KEY, release_id TEXT NOT NULL, source_kind TEXT NOT NULL,
  artist_id TEXT NOT NULL, title TEXT NOT NULL, permalink_url TEXT NOT NULL,
  artwork_url TEXT, release_date TEXT NOT NULL, playback_count INTEGER NOT NULL
);
CREATE INDEX canonical_songs_rank_idx ON canonical_songs (playback_count DESC, release_date DESC);
CREATE INDEX canonical_songs_year_rank_idx ON canonical_songs (SUBSTR(release_date, 1, 4), playback_count DESC, release_date DESC);

INSERT INTO song_candidates
SELECT SUBSTR(id, 7), id, 'single', artist_id, title, permalink_url, artwork_url, release_date, playback_count, 1
FROM releases WHERE release_type = 'single';
INSERT INTO song_candidates
SELECT rt.track_id, r.id, 'track', r.artist_id, rt.title, rt.permalink_url, r.artwork_url,
       COALESCE(rt.release_date, r.release_date), rt.playback_count, rt.release_date IS NOT NULL
FROM release_tracks rt JOIN releases r ON r.id = rt.release_id;
INSERT INTO canonical_songs
SELECT track_id, release_id, source_kind, artist_id, title, permalink_url, artwork_url, release_date, playback_count
FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY track_id ORDER BY date_known DESC, release_date ASC,
      CASE WHEN release_id LIKE 'playlist:%' THEN 0 ELSE 1 END, release_id) AS rank FROM song_candidates)
WHERE rank = 1;

CREATE TRIGGER song_candidates_insert AFTER INSERT ON song_candidates BEGIN
  DELETE FROM canonical_songs WHERE track_id = NEW.track_id;
  INSERT INTO canonical_songs (track_id, release_id, source_kind, artist_id, title, permalink_url, artwork_url, release_date, playback_count)
  SELECT track_id, release_id, source_kind, artist_id, title, permalink_url, artwork_url, release_date, playback_count FROM song_candidates WHERE track_id = NEW.track_id
  ORDER BY date_known DESC, release_date ASC,
    CASE WHEN release_id LIKE 'playlist:%' THEN 0 ELSE 1 END, release_id LIMIT 1;
END;
CREATE TRIGGER song_candidates_delete AFTER DELETE ON song_candidates BEGIN
  DELETE FROM canonical_songs WHERE track_id = OLD.track_id;
  INSERT INTO canonical_songs (track_id, release_id, source_kind, artist_id, title, permalink_url, artwork_url, release_date, playback_count)
  SELECT track_id, release_id, source_kind, artist_id, title, permalink_url, artwork_url, release_date, playback_count FROM song_candidates WHERE track_id = OLD.track_id
  ORDER BY date_known DESC, release_date ASC,
    CASE WHEN release_id LIKE 'playlist:%' THEN 0 ELSE 1 END, release_id LIMIT 1;
END;
CREATE TRIGGER song_candidates_update AFTER UPDATE ON song_candidates BEGIN
  DELETE FROM canonical_songs WHERE track_id = OLD.track_id;
  INSERT INTO canonical_songs (track_id, release_id, source_kind, artist_id, title, permalink_url, artwork_url, release_date, playback_count)
  SELECT track_id, release_id, source_kind, artist_id, title, permalink_url, artwork_url, release_date, playback_count FROM song_candidates WHERE track_id = OLD.track_id
  ORDER BY date_known DESC, release_date ASC,
    CASE WHEN release_id LIKE 'playlist:%' THEN 0 ELSE 1 END, release_id LIMIT 1;
END;

CREATE TRIGGER songs_release_insert AFTER INSERT ON releases WHEN NEW.release_type = 'single' BEGIN
  INSERT INTO song_candidates VALUES (SUBSTR(NEW.id, 7), NEW.id, 'single', NEW.artist_id, NEW.title,
    NEW.permalink_url, NEW.artwork_url, NEW.release_date, NEW.playback_count, 1);
END;
CREATE TRIGGER songs_release_update AFTER UPDATE ON releases BEGIN
  DELETE FROM song_candidates WHERE release_id = OLD.id AND source_kind = 'single' AND NEW.release_type <> 'single';
  INSERT INTO song_candidates SELECT SUBSTR(NEW.id, 7), NEW.id, 'single', NEW.artist_id, NEW.title,
    NEW.permalink_url, NEW.artwork_url, NEW.release_date, NEW.playback_count, 1
    WHERE NEW.release_type = 'single' AND OLD.release_type <> 'single';
  UPDATE song_candidates SET artist_id = NEW.artist_id, title = NEW.title, permalink_url = NEW.permalink_url,
    artwork_url = NEW.artwork_url, release_date = NEW.release_date, playback_count = NEW.playback_count
    WHERE release_id = NEW.id AND source_kind = 'single' AND NEW.release_type = 'single'
      AND (artist_id IS NOT NEW.artist_id OR title IS NOT NEW.title OR permalink_url IS NOT NEW.permalink_url
        OR artwork_url IS NOT NEW.artwork_url OR release_date IS NOT NEW.release_date OR playback_count IS NOT NEW.playback_count);
  UPDATE song_candidates SET artist_id = NEW.artist_id, artwork_url = NEW.artwork_url,
    release_date = COALESCE((SELECT release_date FROM release_tracks WHERE release_id = NEW.id AND track_id = song_candidates.track_id), NEW.release_date)
  WHERE release_id = NEW.id AND source_kind = 'track'
    AND (artist_id IS NOT NEW.artist_id OR artwork_url IS NOT NEW.artwork_url OR release_date IS NOT
      COALESCE((SELECT release_date FROM release_tracks WHERE release_id = NEW.id AND track_id = song_candidates.track_id), NEW.release_date));
END;
CREATE TRIGGER songs_release_delete AFTER DELETE ON releases BEGIN
  DELETE FROM song_candidates WHERE release_id = OLD.id;
END;
CREATE TRIGGER songs_track_insert AFTER INSERT ON release_tracks BEGIN
  INSERT INTO song_candidates
  SELECT NEW.track_id, r.id, 'track', r.artist_id, NEW.title, NEW.permalink_url, r.artwork_url,
    COALESCE(NEW.release_date, r.release_date), NEW.playback_count, NEW.release_date IS NOT NULL
  FROM releases r WHERE r.id = NEW.release_id;
END;
CREATE TRIGGER songs_track_delete AFTER DELETE ON release_tracks BEGIN
  DELETE FROM song_candidates WHERE track_id = OLD.track_id AND release_id = OLD.release_id AND source_kind = 'track';
END;
CREATE TRIGGER songs_track_update AFTER UPDATE ON release_tracks BEGIN
  DELETE FROM song_candidates WHERE track_id = OLD.track_id AND release_id = OLD.release_id AND source_kind = 'track';
  INSERT INTO song_candidates
  SELECT NEW.track_id, r.id, 'track', r.artist_id, NEW.title, NEW.permalink_url, r.artwork_url,
    COALESCE(NEW.release_date, r.release_date), NEW.playback_count, NEW.release_date IS NOT NULL
  FROM releases r WHERE r.id = NEW.release_id;
END;
