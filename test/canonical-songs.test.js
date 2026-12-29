import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

const sql = (name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8");
const original = `WITH candidates AS (
  SELECT substr(r.id,7) track_id, r.artist_id, r.title, r.permalink_url, r.artwork_url,
    r.release_date, r.playback_count, r.id release_id, 1 date_known FROM releases r WHERE r.release_type='single'
  UNION ALL
  SELECT rt.track_id, r.artist_id, rt.title, rt.permalink_url, r.artwork_url,
    coalesce(rt.release_date,r.release_date), rt.playback_count, r.id, rt.release_date IS NOT NULL
  FROM release_tracks rt JOIN releases r ON r.id=rt.release_id
), songs AS (
  SELECT *, row_number() OVER (PARTITION BY track_id ORDER BY date_known DESC, release_date ASC,
    CASE WHEN release_id LIKE 'playlist:%' THEN 0 ELSE 1 END, release_id) rank FROM candidates
)
SELECT track_id, artist_id, title, permalink_url, artwork_url, release_date, playback_count
FROM songs WHERE rank=1 ORDER BY track_id`;
const canonical = `SELECT track_id, artist_id, title, permalink_url, artwork_url, release_date, playback_count
FROM canonical_songs ORDER BY track_id`;

describe("canonical song materialization", () => {
  it("matches the original selection across backfill, edits, duplicate removal and cascades", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys=ON");
    db.exec(sql("0001_init.sql"));
    db.exec(sql("0003_release_tracks.sql"));
    db.exec(sql("0006_track_release_dates.sql"));
    db.exec(`INSERT INTO artists (id,name,username,permalink_url) VALUES ('a','A','a','a'),('b','B','b','b');
      INSERT INTO releases (id,artist_id,release_type,title,permalink_url,release_date,playback_count)
      VALUES ('track:1','a','single','single','single','2022-01-01',100),
             ('playlist:1','a','album','album','album','2020-01-01',200),
             ('playlist:2','b','album','album 2','album 2','2021-01-01',300);
      INSERT INTO release_tracks VALUES ('playlist:1','1','undated','u',90,1,NULL),
        ('playlist:2','1','dated','d',80,1,'2021-01-01');`);
    db.exec(sql("0013_canonical_songs.sql"));
    const check = () => expect(db.prepare(canonical).all()).toEqual(db.prepare(original).all());
    check();
    db.exec("UPDATE release_tracks SET release_date='2019-01-01', playback_count=400 WHERE release_id='playlist:1'"); check();
    db.exec("UPDATE releases SET artwork_url='cover', release_date='2018-01-01' WHERE id='playlist:1'"); check();
    db.exec("UPDATE release_tracks SET release_date=NULL WHERE release_id='playlist:1'"); check();
    db.exec("UPDATE releases SET playback_count=500, title='changed' WHERE id='track:1'"); check();
    db.exec("DELETE FROM releases WHERE id='playlist:2'"); check();
    db.exec("DELETE FROM artists WHERE id='a'"); check();
    expect(db.prepare("SELECT count(*) AS n FROM canonical_songs").get().n).toBe(0);
    db.close();
  });
});
