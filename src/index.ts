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

interface ArtistSyncResult {
  artist_id: string;
  username: string;
  success: boolean;
  releases_found?: number;
  error?: string;
}

const SORT_COLUMNS: Record<string, string> = {
  release_date: "r.release_date",
  artist: "a.name COLLATE NOCASE",
  title: "r.title COLLATE NOCASE",
  playback_count: "r.playback_count",
};
const MAX_BATCH_PROFILES = 7;
const SYNC_BATCH_SIZE = 7;
const MINIMUM_FOLLOWERS = 100;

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

export function parseProfileInputs(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_BATCH_PROFILES) {
    throw new HttpError(`Enter between 1 and ${MAX_BATCH_PROFILES} artist profiles per batch.`, 400);
  }
  if (value.some((profile) => typeof profile !== "string" || profile.length > 2048)) {
    throw new HttpError("Each artist entry must be a profile URL or ID under 2048 characters.", 400);
  }

  const profiles = [...new Set(value.map((profile: string) => profile.trim()).filter(Boolean))];
  if (profiles.length === 0) {
    throw new HttpError("Enter at least one SoundCloud artist profile URL or ID.", 400);
  }
  return profiles;
}

export function hasMoreThanMinimumFollowers(followersCount: number | undefined): boolean {
  return typeof followersCount === "number" && followersCount > MINIMUM_FOLLOWERS;
}

async function api(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/api/artists") {
    const result = await env.DB.prepare(
      "SELECT id, name, username, permalink_url, avatar_url, added_at FROM artists ORDER BY name COLLATE NOCASE",
    ).all<ArtistRow>();
    return json(result.results);
  }

  if (request.method === "POST" && url.pathname === "/api/artists") {
    let input: { profile?: unknown; profiles?: unknown };
    try {
      input = (await request.json()) as { profile?: unknown; profiles?: unknown };
    } catch {
      throw new HttpError("Request body must be valid JSON.", 400);
    }
    const profiles = parseProfileInputs(input.profiles ?? [input.profile]);
    const token = await getAccessToken(env);
    const results = [];

    for (const profile of profiles) {
      try {
        const artist = await resolveArtist(profile, env, token);
        if (!hasMoreThanMinimumFollowers(artist.followers_count)) {
          throw new SoundCloudError(
            artist.followers_count === undefined
              ? "SoundCloud did not return a follower count, so this profile could not be verified."
              : `Only artists with more than ${MINIMUM_FOLLOWERS} followers can be added.`,
            422,
          );
        }
        const releases = await fetchArtistReleases(artist, env, undefined, token);
        await saveArtistAndReleases(env.DB, artist, releases);
        results.push({ profile, success: true, artist, releases_found: releases.length });
      } catch (error) {
        if (!(error instanceof SoundCloudError)) {
          console.error(`Failed to add SoundCloud profile ${profile}:`, error);
        }
        results.push({
          profile,
          success: false,
          error:
            error instanceof SoundCloudError
              ? error.message
              : "Could not process this profile. Check the Worker logs.",
        });
      }
    }

    return json({
      results,
      processed: results.filter((result) => result.success).length,
      failed: results.filter((result) => !result.success).length,
    });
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

async function syncArtists(env: Env, after: string): Promise<{
  total: number;
  synced: number;
  failed: number;
  releases_found: number;
  results: ArtistSyncResult[];
  next_cursor: string;
  has_more: boolean;
  retry_after_seconds?: number;
}> {
  const totalResult = await env.DB.prepare("SELECT COUNT(*) AS count FROM artists").first<{
    count: number;
  }>();
  const query = after
    ? env.DB.prepare(
        `SELECT id, name, username, permalink_url, avatar_url FROM artists
         WHERE id > ? ORDER BY id LIMIT ?`,
      ).bind(after, SYNC_BATCH_SIZE + 1)
    : env.DB.prepare(
        `SELECT id, name, username, permalink_url, avatar_url FROM artists
         ORDER BY id LIMIT ?`,
      ).bind(SYNC_BATCH_SIZE + 1);
  const page = await query.all<ArtistRow>();
  const hasNextPage = page.results.length > SYNC_BATCH_SIZE;
  const artists = page.results.slice(0, SYNC_BATCH_SIZE);
  const results: ArtistSyncResult[] = [];
  let nextCursor = after;
  let retryAfter: number | undefined;
  if (artists.length === 0) {
    return {
      total: totalResult?.count ?? 0,
      synced: 0,
      failed: 0,
      releases_found: 0,
      results,
      next_cursor: "",
      has_more: false,
    };
  }

  const cutoffDate = new Date();
  cutoffDate.setUTCFullYear(cutoffDate.getUTCFullYear() - 1);
  const cutoff = cutoffDate.toISOString().slice(0, 10);
  const token = await getAccessToken(env);

  for (const artist of artists) {
    try {
      const resolvedArtist = await resolveArtist(artist.permalink_url, env, token);

      if (!hasMoreThanMinimumFollowers(resolvedArtist.followers_count)) {
        await env.DB.prepare("DELETE FROM releases WHERE artist_id = ?").bind(artist.id).run();
        console.log(
          `Skipped ${resolvedArtist.username}: follower count is not above ${MINIMUM_FOLLOWERS}; stored releases removed`,
        );
        results.push({
          artist_id: artist.id,
          username: resolvedArtist.username,
          success: true,
          releases_found: 0,
        });
        nextCursor = artist.id;
        continue;
      }

      const releases = (await fetchArtistReleases(resolvedArtist, env, undefined, token)).map(
        (release) => ({ ...release, artist_id: artist.id }),
      );
      await saveReleases(env.DB, releases);
      await env.DB.prepare("DELETE FROM releases WHERE artist_id = ? AND release_date < ?")
        .bind(artist.id, cutoff)
        .run();
      console.log(`Synced ${resolvedArtist.username}: ${releases.length} releases`);
      results.push({
        artist_id: resolvedArtist.id,
        username: resolvedArtist.username,
        success: true,
        releases_found: releases.length,
      });
      nextCursor = artist.id;
    } catch (error) {
      console.error(`Failed to sync ${artist.username}:`, error);
      results.push({
        artist_id: artist.id,
        username: artist.username,
        success: false,
        error:
          error instanceof SoundCloudError
            ? error.message
            : "Sync failed. Check the Worker logs.",
      });
      if (error instanceof SoundCloudError && error.status === 429) {
        retryAfter = error.retryAfterSeconds ?? 60;
        break;
      }
      nextCursor = artist.id;
    }
  }
  const synced = results.filter((result) => result.success).length;
  const hasMore =
    retryAfter !== undefined ||
    hasNextPage ||
    nextCursor !== (artists.at(-1)?.id ?? after);
  return {
    total: totalResult?.count ?? 0,
    synced,
    failed: results.length - synced,
    releases_found: results.reduce((sum, result) => sum + (result.releases_found ?? 0), 0),
    results,
    next_cursor: nextCursor,
    has_more: hasMore,
    ...(retryAfter === undefined ? {} : { retry_after_seconds: retryAfter }),
  };
}

async function scheduled(env: Env): Promise<void> {
  const state = await env.DB.prepare(
    "SELECT value FROM sync_state WHERE key = 'artist_sync_cursor'",
  ).first<{ value: string }>();
  const result = await syncArtists(env, state?.value ?? "");
  const nextCursor = result.has_more ? result.next_cursor : "";
  await env.DB.prepare(
    `INSERT INTO sync_state (key, value) VALUES ('artist_sync_cursor', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  )
    .bind(nextCursor)
    .run();
  console.log(
    `Scheduled sync batch complete: ${result.synced} synced; ${result.releases_found} releases; ${result.failed} failed; more=${result.has_more}`,
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        return await api(request, env);
      } catch (error) {
        if (error instanceof HttpError) {
          return json({ error: error.message }, error.status);
        }
        if (error instanceof SoundCloudError) {
          return json(
            {
              error: error.message,
              ...(error.retryAfterSeconds === undefined
                ? {}
                : { retry_after_seconds: error.retryAfterSeconds }),
            },
            error.status,
          );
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
