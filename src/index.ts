import {
  fetchArtistReleases,
  getAccessToken,
  resolveArtist,
  SoundCloudError,
  type ReleaseRecord,
} from "./soundcloud";

interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  APP_PASSWORD?: string;
  SOUNDCLOUD_CLIENT_ID: string;
  SOUNDCLOUD_CLIENT_SECRET: string;
}

interface ArtistRow {
  id: string;
  name: string;
  username: string;
  permalink_url: string;
  avatar_url: string | null;
  added_at: string;
}

interface ReleaseRow extends ReleaseRecord {
  artist_name: string;
  artist_url: string;
}

const SORT_COLUMNS: Record<string, string> = {
  release_date: "r.release_date",
  artist: "a.name COLLATE NOCASE",
  title: "r.title COLLATE NOCASE",
  playback_count: "r.playback_count",
};

class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

function getWeekStart(value: string | null): string {
  const date = value ? new Date(`${value}T00:00:00.000Z`) : new Date();
  if (Number.isNaN(date.getTime())) throw new HttpError("Choose a valid week.", 400);
  const day = date.getUTCDay();
  date.setUTCDate(date.getUTCDate() - ((day + 6) % 7));
  return date.toISOString().slice(0, 10);
}

async function api(request: Request, env: Env): Promise<Response> {
  if (!env.APP_PASSWORD) {
    throw new HttpError("The app password is not configured on this deployment.", 503);
  }
  if (request.headers.get("Authorization") !== `Bearer ${env.APP_PASSWORD}`) {
    throw new HttpError("Enter the correct app password.", 401);
  }

  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/api/artists") {
    const result = await env.DB.prepare(
      "SELECT id, name, username, permalink_url, avatar_url, added_at FROM artists ORDER BY name COLLATE NOCASE",
    ).all<ArtistRow>();
    return json(result.results);
  }

  if (request.method === "POST" && url.pathname === "/api/artists") {
    let input: { profile?: unknown };
    try {
      input = (await request.json()) as { profile?: unknown };
    } catch {
      throw new HttpError("Request body must be valid JSON.", 400);
    }
    if (typeof input.profile !== "string" || input.profile.length > 2048) {
      throw new HttpError("Enter an artist ID or SoundCloud profile URL.", 400);
    }
    const token = await getAccessToken(env);
    const artist = await resolveArtist(input.profile, env, token);
    const releases = await fetchArtistReleases(artist, env, undefined, token);
    await saveArtistAndReleases(env.DB, artist, releases);
    return json({ artist, releases_added: releases.length }, 201);
  }

  const artistPath = url.pathname.match(/^\/api\/artists\/([^/]+)$/);
  if (request.method === "DELETE" && artistPath) {
    const result = await env.DB.prepare("DELETE FROM artists WHERE id = ?")
      .bind(decodeURIComponent(artistPath[1]))
      .run();
    if (!result.meta.changes) throw new HttpError("Artist not found.", 404);
    return json({ ok: true });
  }

  if (request.method === "GET" && url.pathname === "/api/releases") {
    const weekStart = getWeekStart(url.searchParams.get("week"));
    const weekEnd = new Date(`${weekStart}T00:00:00.000Z`);
    weekEnd.setUTCDate(weekEnd.getUTCDate() + 7);
    const sort = SORT_COLUMNS[url.searchParams.get("sort") ?? "release_date"];
    const direction = url.searchParams.get("order") === "asc" ? "ASC" : "DESC";
    const releases = await env.DB.prepare(
      `SELECT r.id, r.artist_id, r.release_type, r.title, r.permalink_url, r.artwork_url,
              r.release_date, r.playback_count, r.track_count, a.name AS artist_name,
              a.permalink_url AS artist_url
       FROM releases r JOIN artists a ON a.id = r.artist_id
       WHERE r.release_date >= ? AND r.release_date < ?
       ORDER BY ${sort} ${direction}, r.title COLLATE NOCASE ASC`,
    )
      .bind(weekStart, weekEnd.toISOString().slice(0, 10))
      .all<ReleaseRow>();
    return json({ week_start: weekStart, releases: releases.results });
  }

  throw new HttpError("API route not found.", 404);
}

async function saveArtistAndReleases(
  db: D1Database,
  artist: Awaited<ReturnType<typeof resolveArtist>>,
  releases: ReleaseRecord[],
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO artists (id, name, username, permalink_url, avatar_url)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, username = excluded.username,
         permalink_url = excluded.permalink_url, avatar_url = excluded.avatar_url`,
    )
    .bind(artist.id, artist.name, artist.username, artist.permalink_url, artist.avatar_url)
    .run();
  await saveReleases(db, releases);
}

async function saveReleases(db: D1Database, releases: ReleaseRecord[]): Promise<void> {
  const syncedAt = new Date().toISOString();
  for (let start = 0; start < releases.length; start += 100) {
    const statements = releases.slice(start, start + 100).map((release) =>
      db
        .prepare(
          `INSERT INTO releases
           (id, artist_id, release_type, title, permalink_url, artwork_url, release_date,
            playback_count, track_count, last_synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET artist_id = excluded.artist_id,
             release_type = excluded.release_type, title = excluded.title,
             permalink_url = excluded.permalink_url, artwork_url = excluded.artwork_url,
             release_date = excluded.release_date, playback_count = excluded.playback_count,
             track_count = excluded.track_count, last_synced_at = excluded.last_synced_at`,
        )
        .bind(
          release.id,
          release.artist_id,
          release.release_type,
          release.title,
          release.permalink_url,
          release.artwork_url,
          release.release_date,
          release.playback_count,
          release.track_count,
          syncedAt,
        ),
    );
    await db.batch(statements);
  }
}

async function scheduled(env: Env): Promise<void> {
  const artists = await env.DB.prepare(
    "SELECT id, name, username, permalink_url, avatar_url FROM artists",
  ).all<ArtistRow>();
  const cutoffDate = new Date();
  cutoffDate.setUTCFullYear(cutoffDate.getUTCFullYear() - 1);
  const cutoff = cutoffDate.toISOString().slice(0, 10);
  const token = artists.results.length > 0 ? await getAccessToken(env) : null;

  for (const artist of artists.results) {
    try {
      const releases = await fetchArtistReleases(artist, env, undefined, token ?? undefined);
      await saveReleases(env.DB, releases);
      await env.DB.prepare("DELETE FROM releases WHERE artist_id = ? AND release_date < ?")
        .bind(artist.id, cutoff)
        .run();
      console.log(`Synced ${artist.username}: ${releases.length} releases`);
    } catch (error) {
      console.error(`Failed to sync ${artist.username}:`, error);
    }
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        return await api(request, env);
      } catch (error) {
        if (error instanceof HttpError || error instanceof SoundCloudError) {
          return json({ error: error.message }, error.status);
        }
        console.error("Request failed:", error);
        return json({ error: "The request could not be completed. Check the Worker logs." }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await scheduled(env);
  },
};

export { getWeekStart };
