import {
  fetchArtistReleases,
  getAccessToken,
  resolveArtist,
  SoundCloudError,
  type AlbumTrackRecord,
  type ReleaseCollectionType,
  type ReleaseRecord,
} from "./soundcloud";
import { canonicalProfile, listDiscoveryCandidates, runDiscovery, runDiscoveryValidation, verifyDiscoveryCandidate } from "./discovery";
import { assessDiscoveryCandidates, canUseDiscoveryAi, inspectDiscoveryAi } from "./discovery-ai";
import { cachedStatistics, StatisticsCacheBusy } from "./statistics-cache";
import { inspectNewSnapshot } from "./play-activity";
import { createAdminSession, hasAdminSession, revokeAdminSession, setAdminSessionCookie } from "./admin-session";
import { cachedPublicResponse, planPublicCache } from "./public-cache";

interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  SOUNDCLOUD_CLIENT_ID: string;
  SOUNDCLOUD_CLIENT_SECRET: string;
  ADMIN_PASSWORD?: string;
  PUBLIC_API_LIMITER?: RateLimit;
  ADMIN_LOGIN_LIMITER?: RateLimit;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHANNEL_ID?: string;
  AI?: Ai;
  DISCOVERY_BILLING_READ_TOKEN?: string;
  DISCOVERY_CLOUDFLARE_ACCOUNT_ID?: string;
  DISCOVERY_FREE_PLAN_CONFIRMED?: string;
}

interface ArtistRow {
  id: string;
  name: string;
  username: string;
  permalink_url: string;
  avatar_url: string | null;
  added_at: string;
}

interface ReleaseRow extends Omit<ReleaseRecord, "collection_type" | "tracks"> {
  collection_type: ReleaseCollectionType | null;
  artist_name: string;
  artist_url: string;
}

interface ReleaseTrackRow extends AlbumTrackRecord {
  release_id: string;
}

interface PendingReleaseNotification {
  release_id: string;
  message_text: string;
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
const HISTORICAL_SCAN_CRON = "15,45 * * * *";
const DISCOVERY_CRON = "20 3 * * *";
const DISCOVERY_VALIDATION_CRON = "2-59/6 * * * *";
const INITIAL_HISTORICAL_CRON = "1-59/6 * * * *";
const HISTORICAL_SCAN_INTERVAL_DAYS = 30;
const INITIAL_HISTORICAL_BATCH_SIZE = 5;
const HISTORICAL_LEASE_MS = 16 * 60 * 1000;
const INITIAL_HISTORICAL_TIME_BUDGET_MS = 4 * 60 * 1000;
const TELEGRAM_NOTIFICATION_WINDOW_DAYS = 7;
const TELEGRAM_CLAIM_LEASE_MS = 5 * 60 * 1000;
const isValidStatisticsYear = (year: string): boolean =>
  /^\d{4}$/.test(year) && Number(year) >= 1900 && Number(year) <= new Date().getUTCFullYear();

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

function decodePathComponent(value: string): string {
  try { return decodeURIComponent(value); }
  catch { throw new HttpError("Invalid URL encoding.", 400); }
}

function auditAdmin(request: Request, action: string, outcome: string, target?: string): void {
  console.log(JSON.stringify({ event: "admin_audit", time: new Date().toISOString(), action, outcome,
    ip: request.headers.get("CF-Connecting-IP") ?? null, ...(target ? { target } : {}) }));
}

function auditAction(request: Request, response: Response): void {
  const url = new URL(request.url);
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
  let action: string | null = null;
  let target: string | undefined;
  if (url.pathname === "/api/admin/login") action = "login";
  else if (url.pathname === "/api/admin/logout") action = "logout";
  else if (url.pathname === "/api/artists" && request.method === "POST") action = "artist.add_batch";
  else if (url.pathname === "/api/admin/play-activity/dismiss") action = "play_activity.dismiss";
  else if (url.pathname === "/api/admin/discovery/scan") action = "discovery.scan";
  else if (url.pathname === "/api/admin/discovery/assess") action = "discovery.assess";
  else {
    const match = url.pathname.match(/^\/api\/(?:artists\/([^/]+)|admin\/discovery\/([^/]+)\/(add|dismiss))$/);
    if (match) {
      action = match[1] ? "artist.remove" : `discovery.${match[3]}`;
      try {
        const decoded = decodeURIComponent(match[1] ?? match[2]);
        if (/^[A-Za-z0-9:_-]{1,128}$/.test(decoded)) target = decoded;
      } catch { /* Invalid identifiers are omitted from audit records. */ }
    }
  }
  if (action) auditAdmin(request, action, response.ok ? "success" : `http_${response.status}`, target);
}

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' https://*.sndcdn.com https://*.soundcloud.com data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Strict-Transport-Security": "max-age=31536000",
};

function securityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function constantTimeEquals(left: string, right: string): boolean {
  const encoder = new TextEncoder();
  const leftBytes = encoder.encode(left);
  const rightBytes = encoder.encode(right);
  let difference = leftBytes.length ^ rightBytes.length;
  for (let index = 0; index < Math.max(leftBytes.length, rightBytes.length); index++) {
    difference |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return difference === 0;
}

async function fetchAdminAsset(path: string, request: Request, env: Env): Promise<Response> {
  const asset = await env.ASSETS.fetch(new Request(new URL(path, request.url), request));
  const headers = new Headers(asset.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(asset.body, {
    status: asset.status,
    statusText: asset.statusText,
    headers,
  });
}

function isAdminPagePath(pathname: string): boolean {
  return pathname === "/admin" ||
    pathname === "/admin/" ||
    pathname === "/admin.html" ||
    pathname.startsWith("/admin/");
}

function getWeekStart(value: string | null): string {
  const date = value ? new Date(`${value}T00:00:00.000Z`) : new Date();
  if (Number.isNaN(date.getTime()) || (value && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000") || value.startsWith("9999") || date.toISOString().slice(0, 10) !== value))) {
    throw new HttpError("Choose a valid week.", 400);
  }
  const day = date.getUTCDay();
  date.setUTCDate(date.getUTCDate() - ((day + 6) % 7));
  return date.toISOString().slice(0, 10);
}

async function isLeaderboardReady(env: Env): Promise<boolean> {
  const state = await env.DB.prepare(
    "SELECT value FROM sync_state WHERE key = 'historical_scan_completed_at'",
  ).first<{ value: string }>();
  return state !== null;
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
  if (request.method === "GET" && url.pathname.startsWith("/api/admin/live/")) {
    url.pathname = url.pathname.replace("/api/admin/live/", "/api/");
  }
  if (request.method === "POST" && url.pathname === "/api/admin/login") {
    if (!env.ADMIN_PASSWORD) {
      return json({ error: "Admin password is not configured." }, 503);
    }

    let input: { password?: unknown };
    try {
      input = (await request.json()) as { password?: unknown };
    } catch {
      throw new HttpError("Request body must be valid JSON.", 400);
    }
    if (
      !input || typeof input.password !== "string" ||
      input.password.length > 1024 ||
      !constantTimeEquals(input.password, env.ADMIN_PASSWORD)
    ) {
      return json({ error: "Invalid password." }, 401);
    }

    const token = await createAdminSession(env.DB, env.ADMIN_PASSWORD);
    return setAdminSessionCookie(json({ ok: true }), token);
  }

  if (request.method === "POST" && url.pathname === "/api/admin/logout") {
    await revokeAdminSession(request, env.DB, env.ADMIN_PASSWORD);
    return setAdminSessionCookie(json({ ok: true }), "", 0);
  }

  if (request.method === "GET" && url.pathname === "/api/admin/play-activity") {
    const result = await env.DB.prepare(
      `SELECT f.release_id, f.snapshot_day, f.kind, f.previous_day, f.previous_count, f.current_count,
              f.elapsed_hours, f.baseline_daily, f.baseline_intervals, f.detected_at,
              r.title, r.permalink_url, r.release_type, a.name AS artist_name
       FROM play_activity_flags f JOIN releases r ON r.id = f.release_id
       JOIN artists a ON a.id = r.artist_id
       WHERE f.dismissed_at IS NULL AND f.snapshot_day >= date('now', '-27 days')
       ORDER BY f.snapshot_day DESC, f.detected_at DESC LIMIT 100`,
    ).all();
    const response = json({ flags: result.results });
    response.headers.set("Cache-Control", "no-store");
    return response;
  }

  if (request.method === "POST" && url.pathname === "/api/admin/play-activity/dismiss") {
    let body: { release_id?: unknown; snapshot_day?: unknown; kind?: unknown };
    try { body = await request.json() as typeof body; }
    catch { throw new HttpError("Request body must be valid JSON.", 400); }
    if (!body || typeof body.release_id !== "string" || typeof body.snapshot_day !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(body.snapshot_day) || (body.kind !== "jump" && body.kind !== "decrease")) {
      throw new HttpError("Invalid activity flag.", 400);
    }
    const result = await env.DB.prepare(
      "UPDATE play_activity_flags SET dismissed_at = ? WHERE release_id = ? AND snapshot_day = ? AND kind = ? AND dismissed_at IS NULL",
    ).bind(new Date().toISOString(), body.release_id, body.snapshot_day, body.kind).run();
    auditAdmin(request, "play_activity.dismiss_target", result.meta.changes ? "success" : "no_change", body.release_id.slice(0, 128));
    return json({ ok: true });
  }

  if (request.method === "GET" && url.pathname === "/api/admin/discovery") {
    const candidates = await listDiscoveryCandidates(env.DB);
    const last = await env.DB.prepare("SELECT value FROM sync_state WHERE key = 'discovery_last_run'")
      .first<{ value: string }>();
    const awaiting = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM discovery_candidates WHERE status = 'pending' AND criteria_exempt = 0
       AND (eligibility_verified_at IS NULL OR datetime(eligibility_verified_at) < datetime('now', '-7 days'))`,
    ).first<{ count: number }>();
    const aiStatus = await inspectDiscoveryAi(env);
    return json({ candidates, last_run: last?.value ?? null, awaiting_verification: awaiting?.count ?? 0,
      ai_available: aiStatus.available, ai_pause_reason: aiStatus.reason });
  }

  if (request.method === "POST" && url.pathname === "/api/admin/discovery/scan") {
    return json(await runDiscovery(env));
  }

  if (request.method === "POST" && url.pathname === "/api/admin/discovery/assess") {
    if (!(await canUseDiscoveryAi(env))) {
      return json({ error: "AI review is paused because the Workers Free plan could not be verified." }, 503);
    }
    return json(await assessDiscoveryCandidates(env));
  }

  const discoveryAction = url.pathname.match(/^\/api\/admin\/discovery\/([^/]+)\/(add|dismiss)$/);
  if (request.method === "POST" && discoveryAction) {
    const id = decodePathComponent(discoveryAction[1]);
    const candidate = await env.DB.prepare(
      "SELECT permalink_url, criteria_exempt FROM discovery_candidates WHERE id = ? AND status = 'pending'",
    ).bind(id).first<{ permalink_url: string; criteria_exempt: number }>();
    if (!candidate) throw new HttpError("Suggestion not found.", 404);
    if (discoveryAction[2] === "dismiss") {
      await env.DB.prepare("UPDATE discovery_candidates SET status = 'dismissed' WHERE id = ?")
        .bind(id).run();
      return json({ ok: true });
    }
    const token = await getAccessToken(env);
    const artist = await resolveArtist(candidate.permalink_url, env, token);
    if (artist.id !== id) throw new HttpError("This profile now belongs to a different SoundCloud account. Review it before adding.", 409);
    const tracked = await env.DB.prepare("SELECT id, permalink_url FROM artists").all<{ id: string; permalink_url: string }>();
    const profile = canonicalProfile(artist.permalink_url);
    if (tracked.results.some((item) => item.id === artist.id || (profile !== null && canonicalProfile(item.permalink_url) === profile))) {
      throw new HttpError("This profile is already on the watchlist.", 409);
    }
    if (candidate.criteria_exempt !== 1) {
      const eligibility = await verifyDiscoveryCandidate(env, id, token);
      if (!eligibility.eligible) {
        throw new HttpError("This profile no longer meets the discovery criteria.", 422);
      }
    }
    const releases = hasMoreThanMinimumFollowers(artist.followers_count)
      ? await fetchArtistReleases(artist, env, undefined, token, { lookbackDays: 28, paginate: false })
      : [];
    await saveArtistAndReleases(env.DB, artist, releases);
    await env.DB.prepare("UPDATE discovery_candidates SET status = 'added' WHERE id = ?").bind(id).run();
    return json({ ok: true, releases_found: releases.length, release_sync_deferred: !hasMoreThanMinimumFollowers(artist.followers_count) });
  }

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
        const canSyncReleases = hasMoreThanMinimumFollowers(artist.followers_count);
        const releases = canSyncReleases
          ? await fetchArtistReleases(artist, env, undefined, token, {
              lookbackDays: 28,
              paginate: false,
            })
          : [];
        await saveArtistAndReleases(env.DB, artist, releases);
        auditAdmin(request, "artist.add", "success", artist.id);
        results.push({
          profile,
          success: true,
          artist,
          releases_found: releases.length,
          release_sync_deferred: !canSyncReleases,
        });
      } catch (error) {
        auditAdmin(request, "artist.add", "failure");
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
      .bind(decodePathComponent(artistPath[1]))
      .run();
    if (!result.meta.changes) throw new HttpError("Artist not found.", 404);
    return json({ ok: true });
  }

  if (request.method === "GET" && url.pathname === "/api/releases") {
    const month = url.searchParams.get("month");
    if (month !== null && (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month.startsWith("0000") || month.startsWith("9999"))) {
      throw new HttpError("Choose a valid month.", 400);
    }
    const periodStart = month === null ? getWeekStart(url.searchParams.get("week")) : `${month}-01`;
    const periodEnd = new Date(`${periodStart}T00:00:00.000Z`);
    if (month === null) periodEnd.setUTCDate(periodEnd.getUTCDate() + 7);
    else periodEnd.setUTCMonth(periodEnd.getUTCMonth() + 1);
    const sortKey = url.searchParams.get("sort") ?? "release_date";
    if (!Object.hasOwn(SORT_COLUMNS, sortKey)) throw new HttpError("Choose a valid sort option.", 400);
    const sort = SORT_COLUMNS[sortKey];
    const direction = url.searchParams.get("order") === "asc" ? "ASC" : "DESC";
    const releases = await env.DB.prepare(
      `SELECT r.id, r.artist_id, r.release_type, r.title, r.permalink_url, r.artwork_url,
              r.collection_type, r.release_date, r.playback_count, r.track_count, a.name AS artist_name,
              a.permalink_url AS artist_url
       FROM releases r JOIN artists a ON a.id = r.artist_id
       WHERE r.release_date >= ? AND r.release_date < ?
       ORDER BY ${sort} ${direction}, r.title COLLATE NOCASE ASC`,
    )
      .bind(periodStart, periodEnd.toISOString().slice(0, 10))
      .all<ReleaseRow>();
    const albumIds = releases.results
      .filter((release) => release.release_type === "album")
      .map((release) => release.id);
    const tracksByRelease = new Map<string, AlbumTrackRecord[]>();
    for (let start = 0; start < albumIds.length; start += 100) {
      const batchIds = albumIds.slice(start, start + 100);
      const trackRows = await env.DB.prepare(
        `SELECT release_id, track_id, title, permalink_url, playback_count, position
         FROM release_tracks WHERE release_id IN (${batchIds.map(() => "?").join(",")})
         ORDER BY release_id, position`,
      )
        .bind(...batchIds)
        .all<ReleaseTrackRow>();
      for (const track of trackRows.results) {
        const collection = tracksByRelease.get(track.release_id) ?? [];
        collection.push({
          track_id: track.track_id,
          title: track.title,
          permalink_url: track.permalink_url,
          playback_count: track.playback_count,
          position: track.position,
        });
        tracksByRelease.set(track.release_id, collection);
      }
    }

    return json({
      ...(month === null ? { week_start: periodStart } : { month_start: periodStart }),
      releases: releases.results.map((release) =>
        release.release_type === "album"
          ? { ...release, tracks: tracksByRelease.get(release.id) ?? [] }
          : release,
      ),
    });
  }

  const historyPath = url.pathname.match(/^\/api\/releases\/([^/]+)\/play-history$/);
  if (request.method === "GET" && historyPath) {
    const releaseId = decodePathComponent(historyPath[1]);
    if (releaseId.length > 256) throw new HttpError("Invalid release ID.", 400);
    const snapshots = await env.DB.prepare(
      `SELECT snapshot_day, playback_count, collected_at, sample_type FROM release_play_snapshots
       WHERE release_id = ? ORDER BY snapshot_day ASC`,
    ).bind(releaseId).all<{ snapshot_day: string; playback_count: number; collected_at: string; sample_type: string }>();
    return json({ snapshots: snapshots.results });
  }

  if (request.method === "GET" && url.pathname === "/api/leaderboard/status") {
    return json({ ready: await isLeaderboardReady(env) });
  }

  if (request.method === "GET" && url.pathname === "/api/statistics/release-counts") {
    const year = url.searchParams.get("year");
    if (year !== null && !isValidStatisticsYear(year)) throw new HttpError("Choose a valid release year.", 400);
    if (!(await isLeaderboardReady(env))) return json({ error: "Statistics will be available after the initial catalog refresh." }, 503);
    const snapshot = await cachedStatistics(env.DB, `release-counts:${year ?? "yearly"}`, async () => {
      const start = year === null ? "1900-01-01" : `${year}-01-01`;
      const end = year === null ? `${new Date().getUTCFullYear() + 1}-01-01` : `${Number(year) + 1}-01-01`;
      const length = year === null ? 4 : 7;
      const rows = await env.DB.prepare(
        `SELECT SUBSTR(release_date, 1, ${length}) AS period, COUNT(*) AS count
         FROM releases WHERE release_date >= ? AND release_date < ?
           AND release_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
           AND date(release_date, '+0 days') = release_date
         GROUP BY period ORDER BY period ASC`,
      ).bind(start, end).all<{ period: string; count: number }>();
      return rows.results.filter((row) => year === null ? isValidStatisticsYear(row.period) : /^\d{4}-(0[1-9]|1[0-2])$/.test(row.period));
    });
    return json({ year, points: snapshot.value, updated_at: new Date(snapshot.updatedAt).toISOString() });
  }

  if (request.method === "GET" && url.pathname === "/api/leaderboard") {
    const year = url.searchParams.get("year");
    if (
      year !== null &&
      !isValidStatisticsYear(year)
    ) {
      throw new HttpError("Choose a valid release year.", 400);
    }
    if (!(await isLeaderboardReady(env))) {
      return json({ error: "Statistics will be available after the initial catalog refresh." }, 503);
    }
    const years = await cachedStatistics(env.DB, "years", async () => {
      const result = await env.DB.prepare(
        `WITH RECURSIVE years(year) AS (
           SELECT MIN(SUBSTR(release_date, 1, 4)) FROM canonical_songs
           UNION ALL
           SELECT (SELECT MIN(SUBSTR(release_date, 1, 4)) FROM canonical_songs
                   WHERE SUBSTR(release_date, 1, 4) > years.year)
           FROM years WHERE year IS NOT NULL
         ) SELECT year FROM years WHERE year IS NOT NULL ORDER BY year DESC`,
      ).all<{ year: string }>();
      return result.results.map((item) => item.year);
    });
    const validYears = years.value.filter(isValidStatisticsYear);
    if (year !== null && !validYears.includes(year)) {
      return json({ year, years: validYears, songs: [], updated_at: new Date(years.updatedAt).toISOString() });
    }
    const yearFilter = year === null ? "" : "AND SUBSTR(s.release_date, 1, 4) = ? AND s.release_date >= ? AND s.release_date < ?";
    const query = `SELECT s.track_id AS id, s.artist_id, s.title, s.permalink_url, s.artwork_url,
             s.release_date, s.playback_count, a.name AS artist_name,
             a.permalink_url AS artist_url
      FROM canonical_songs s JOIN artists a ON a.id = s.artist_id
      WHERE 1 = 1 ${yearFilter}
      ORDER BY s.playback_count DESC, s.release_date DESC,
               a.name COLLATE NOCASE ASC, s.title COLLATE NOCASE ASC
      LIMIT 30`;
    const songs = await cachedStatistics(env.DB, `songs:${year ?? "all"}`, async () => {
      const statement = env.DB.prepare(query);
      const result = year === null ? await statement.all() : await statement.bind(year, `${year}-01-01`, `${Number(year) + 1}-01-01`).all();
      return result.results;
    });
    return json({ year, years: validYears, songs: songs.value, updated_at: new Date(songs.updatedAt).toISOString() });
  }

  throw new HttpError("API route not found.", 404);
}

async function markHistoricalCatalogComplete(env: Env): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO sync_state (key, value) VALUES ('historical_scan_cursor', '')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ),
    env.DB.prepare(
      `INSERT INTO sync_state (key, value) VALUES ('historical_scan_active', '0')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ),
    env.DB.prepare(
      `INSERT INTO sync_state (key, value) VALUES ('historical_scan_completed_at', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).bind(new Date().toISOString()),
  ]);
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

async function saveReleases(
  db: D1Database,
  releases: ReleaseRecord[],
  notificationArtistName?: string,
  recordHistoricalSnapshots = false,
): Promise<void> {
  const syncedAt = new Date().toISOString();
  const notificationToday = syncedAt.slice(0, 10);
  const notificationCutoff = notificationDateCutoff(notificationToday);
  const historyCutoff = new Date(`${notificationToday}T00:00:00.000Z`);
  historyCutoff.setUTCDate(historyCutoff.getUTCDate() - 27);
  const earliestTrackedRelease = historyCutoff.toISOString().slice(0, 10);
  const historicalCutoff = new Date(`${notificationToday}T00:00:00.000Z`);
  historicalCutoff.setUTCFullYear(historicalCutoff.getUTCFullYear() - 10);
  const earliestHistoricalRelease = historicalCutoff.toISOString().slice(0, 10);
  const batchSize = notificationArtistName || recordHistoricalSnapshots ? 50 : 100;
  for (let start = 0; start < releases.length; start += batchSize) {
    const releaseBatch = releases.slice(start, start + batchSize);
    const snapshotStatements: Array<{ index: number; releaseId: string }> = [];
    let statementCount = 0;
    const statements = releaseBatch.flatMap((release) => {
      const saveRelease = db
        .prepare(
          `INSERT INTO releases
           (id, artist_id, release_type, collection_type, title, permalink_url, description,
            artwork_url, release_date, playback_count, track_count, last_synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET artist_id = excluded.artist_id,
             release_type = excluded.release_type, title = excluded.title,
             collection_type = excluded.collection_type,
             permalink_url = excluded.permalink_url, artwork_url = excluded.artwork_url,
             description = excluded.description,
             release_date = excluded.release_date, playback_count = excluded.playback_count,
             track_count = excluded.track_count, last_synced_at = excluded.last_synced_at`,
        )
        .bind(
          release.id,
          release.artist_id,
          release.release_type,
          release.collection_type ?? null,
          release.title,
          release.permalink_url,
          release.description ?? null,
          release.artwork_url,
          release.release_date,
          release.playback_count,
          release.track_count,
          syncedAt,
        );
      const insertStatements = [saveRelease];
      if (notificationArtistName && release.release_date >= earliestTrackedRelease && release.release_date <= notificationToday) {
        snapshotStatements.push({ index: statementCount + insertStatements.length, releaseId: release.id });
        insertStatements.push(
          db.prepare(
            `INSERT OR IGNORE INTO release_play_snapshots (release_id, snapshot_day, playback_count, collected_at)
             VALUES (?, ?, ?, ?)`,
          ).bind(release.id, notificationToday, release.playback_count, syncedAt),
        );
      }
      if (recordHistoricalSnapshots && release.release_date >= earliestHistoricalRelease && release.release_date < earliestTrackedRelease) {
        insertStatements.push(
          db.prepare(
            `INSERT OR IGNORE INTO release_play_snapshots (release_id, snapshot_day, playback_count, collected_at, sample_type)
             VALUES (?, ?, ?, ?, 'historical')`,
          ).bind(release.id, notificationToday, release.playback_count, syncedAt),
        );
      }
      if (
        notificationArtistName &&
        release.release_date >= notificationCutoff &&
        release.release_date <= notificationToday
      ) {
        insertStatements.push(
          db
            .prepare(
              `INSERT OR IGNORE INTO release_notifications (release_id, message_text, release_date)
               VALUES (?, ?, ?)`,
            )
            .bind(
              release.id,
              formatReleaseNotification(notificationArtistName, release),
              release.release_date,
            ),
        );
      }
      statementCount += insertStatements.length;
      return insertStatements;
    });
    const results = await db.batch(statements);
    for (const snapshot of snapshotStatements) {
      if (!results[snapshot.index]?.meta?.changes) continue;
      try {
        await inspectNewSnapshot(db, snapshot.releaseId, notificationToday, syncedAt);
      } catch (error) {
        console.error(`Play activity analysis failed for ${snapshot.releaseId}:`, error);
      }
    }
  }

  for (const release of releases.filter((item) => item.release_type === "album")) {
    await db.prepare("DELETE FROM release_tracks WHERE release_id = ?").bind(release.id).run();
    const trackStatements = (release.tracks ?? []).map((track) =>
      db
        .prepare(
          `INSERT INTO release_tracks
           (release_id, track_id, title, permalink_url, playback_count, position, release_date)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          release.id,
          track.track_id,
          track.title,
          track.permalink_url,
          track.playback_count,
          track.position,
          track.release_date ?? null,
        ),
    );
    for (let start = 0; start < trackStatements.length; start += 100) {
      await db.batch(trackStatements.slice(start, start + 100));
    }

    const obsoleteTrackStatements = (release.tracks ?? []).map((track) =>
      db
        .prepare(
          "DELETE FROM releases WHERE id = ? AND artist_id = ? AND release_type = 'single'",
        )
        .bind(`track:${track.track_id}`, release.artist_id),
    );
    for (let start = 0; start < obsoleteTrackStatements.length; start += 100) {
      await db.batch(obsoleteTrackStatements.slice(start, start + 100));
    }
  }
}

function truncateTelegramText(text: string, maxLength: number): string {
  const characters = Array.from(text);
  if (characters.length <= maxLength) return text;
  return `${characters.slice(0, maxLength - 1).join("")}…`;
}

function formatReleaseNotification(artistName: string, release: ReleaseRecord): string {
  const permalink = new URL(release.permalink_url);
  const cleanParams = new URLSearchParams();
  permalink.searchParams.forEach((value, key) => {
    if (!key.toLowerCase().startsWith("utm_")) cleanParams.append(key, value);
  });
  permalink.search = cleanParams.toString();
  const footer = `\n\nRelease date: ${release.release_date}\nWeekly chart: https://radar.behrooz.review/`;
  const link = `\n${permalink.toString()}`;
  const available = 4096 - Array.from(footer).length;
  const heading = `${artistName} - ${release.title}`;
  if (Array.from(link).length >= available) {
    return `${truncateTelegramText(link, available)}${footer}`;
  }
  return `${truncateTelegramText(heading, available - Array.from(link).length)}${link}${footer}`;
}

function notificationDateCutoff(today: string): string {
  const cutoff = new Date(`${today}T00:00:00.000Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - (TELEGRAM_NOTIFICATION_WINDOW_DAYS - 1));
  return cutoff.toISOString().slice(0, 10);
}

async function sendPendingReleaseNotifications(env: Env): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  const cutoff = notificationDateCutoff(today);
  const expiredClaim = new Date(Date.now() - TELEGRAM_CLAIM_LEASE_MS).toISOString();
  await env.DB.prepare(
    `DELETE FROM release_notifications
     WHERE sent_at IS NULL AND (release_date IS NULL OR release_date < ? OR release_date > ?)`,
  )
    .bind(cutoff, today)
    .run();

  const pending = await env.DB.prepare(
    `SELECT release_id, message_text FROM release_notifications
     WHERE sent_at IS NULL AND release_date >= ? AND release_date <= ?
       AND (claimed_at IS NULL OR claimed_at < ?)
     ORDER BY created_at, release_id LIMIT 20`,
  )
    .bind(cutoff, today, expiredClaim)
    .all<PendingReleaseNotification>();
  if (pending.results.length === 0) return;

  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHANNEL_ID) {
    console.warn(
      `${pending.results.length} Telegram release notifications are queued; Telegram is not configured.`,
    );
    return;
  }

  for (const notification of pending.results) {
    const claimToken = crypto.randomUUID();
    const claimed = await env.DB.prepare(
      `UPDATE release_notifications SET claim_token = ?, claimed_at = ?
       WHERE release_id = ? AND sent_at IS NULL AND (claimed_at IS NULL OR claimed_at < ?)`,
    ).bind(claimToken, new Date().toISOString(), notification.release_id, expiredClaim).run();
    if (!claimed.meta.changes) continue;
    let telegramAccepted = false;
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
        {
          method: "POST",
          signal: AbortSignal.timeout(30_000),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: env.TELEGRAM_CHANNEL_ID,
            text: notification.message_text,
            disable_web_page_preview: false,
          }),
        },
      );
      const result = (await response.json()) as {
        ok?: boolean;
        description?: string;
      };
      if (!response.ok || result.ok !== true) {
        console.error(
          `Telegram notification failed for ${notification.release_id} (${response.status}): ${result.description ?? "Telegram rejected the message."}`,
        );
        throw new Error("Telegram rejected the message.");
      }
      telegramAccepted = true;
      await env.DB.prepare(
        `UPDATE release_notifications SET sent_at = ?, claim_token = NULL, claimed_at = NULL
         WHERE release_id = ? AND sent_at IS NULL AND claim_token = ?`,
      )
        .bind(new Date().toISOString(), notification.release_id, claimToken)
        .run();
    } catch (error) {
      console.error(`Telegram notification failed for ${notification.release_id}:`, error);
      if (!telegramAccepted) {
        await env.DB.prepare(
          `UPDATE release_notifications SET claim_token = NULL, claimed_at = NULL
           WHERE release_id = ? AND sent_at IS NULL AND claim_token = ?`,
        ).bind(notification.release_id, claimToken).run();
      }
      break;
    }
  }
}

async function resolveTrackedArtist(
  artist: ArtistRow,
  env: Env,
  token: string,
): Promise<Awaited<ReturnType<typeof resolveArtist>> | null> {
  try {
    return await resolveArtist(artist.permalink_url, env, token);
  } catch (error) {
    if (!(error instanceof SoundCloudError) || error.status !== 404) throw error;
  }

  if (/^(?:soundcloud:users:)?\d+$/.test(artist.id)) {
    try {
      const resolved = await resolveArtist(artist.id, env, token);
      await env.DB.prepare(
        `UPDATE artists SET name = ?, username = ?, permalink_url = ?, avatar_url = ?
         WHERE id = ? AND permalink_url = ?`,
      ).bind(resolved.name, resolved.username, resolved.permalink_url, resolved.avatar_url,
        artist.id, artist.permalink_url).run();
      return resolved;
    } catch (error) {
      if (!(error instanceof SoundCloudError) || error.status !== 404) throw error;
    }
  }

  const [, deleted] = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM release_notifications WHERE sent_at IS NULL AND release_id IN (
         SELECT r.id FROM releases r JOIN artists a ON a.id = r.artist_id
         WHERE a.id = ? AND a.permalink_url = ?
       )`,
    ).bind(artist.id, artist.permalink_url),
    env.DB.prepare("DELETE FROM artists WHERE id = ? AND permalink_url = ?")
      .bind(artist.id, artist.permalink_url),
  ]);
  if (deleted.meta.changes) console.log(`Removed missing SoundCloud profile ${artist.username} (${artist.id}).`);
  return null;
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

  const token = await getAccessToken(env);

  for (const artist of artists) {
    try {
      const resolvedArtist = await resolveTrackedArtist(artist, env, token);
      if (!resolvedArtist) {
        results.push({ artist_id: artist.id, username: artist.username, success: true, releases_found: 0 });
        nextCursor = artist.id;
        continue;
      }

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

      const releases = (
        await fetchArtistReleases(resolvedArtist, env, undefined, token, {
          lookbackDays: 28,
          paginate: false,
        })
      ).map((release) => ({ ...release, artist_id: artist.id }));
      await saveReleases(env.DB, releases, resolvedArtist.username);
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

async function syncHistoricalArtist(env: Env): Promise<"progress" | "complete" | "failed" | "idle"> {
  const state = await env.DB.prepare(
    `SELECT key, value FROM sync_state
     WHERE key IN (
       'historical_scan_cursor', 'historical_scan_next_at', 'historical_scan_active'
     )`,
  ).all<{ key: string; value: string }>();
  const values = new Map(state.results.map((row) => [row.key, row.value]));
  const cursor = values.get("historical_scan_cursor") ?? "";
  const nextAt = values.get("historical_scan_next_at");
  const active = values.get("historical_scan_active") === "1";
  const now = new Date();
  if (!active && nextAt && now < new Date(nextAt)) return "idle";

  const nextCycleAt = active
    ? nextAt
    : new Date(now.getTime() + HISTORICAL_SCAN_INTERVAL_DAYS * 86_400_000).toISOString();
  if (!active) {
    await env.DB.prepare(
      `INSERT INTO sync_state (key, value) VALUES ('historical_scan_next_at', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
      .bind(nextCycleAt)
      .run();
    await env.DB.prepare(
      `INSERT INTO sync_state (key, value) VALUES ('historical_scan_active', '1')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
      .run();
  }

  const page = await env.DB.prepare(
    `SELECT id, name, username, permalink_url, avatar_url FROM artists
     WHERE id > ? ORDER BY id LIMIT 2`,
  )
    .bind(cursor)
    .all<ArtistRow>();
  const artist = page.results[0];
  if (!artist) {
    await markHistoricalCatalogComplete(env);
    console.log("Historical catalog refresh completed.");
    return "complete";
  }

  try {
    const token = await getAccessToken(env);
    const resolvedArtist = await resolveTrackedArtist(artist, env, token);
    if (resolvedArtist && !hasMoreThanMinimumFollowers(resolvedArtist.followers_count)) {
      await env.DB.prepare("DELETE FROM releases WHERE artist_id = ?").bind(artist.id).run();
      console.log(
        `Skipped historical refresh for ${resolvedArtist.username}: follower count is not above ${MINIMUM_FOLLOWERS}; stored releases removed`,
      );
    } else if (resolvedArtist) {
      const previousReleases = await env.DB.prepare(
        "SELECT id, last_synced_at FROM releases WHERE artist_id = ?",
      ).bind(artist.id).all<{ id: string; last_synced_at: string }>();
      const releases = (
        await fetchArtistReleases(resolvedArtist, env, undefined, token, {
          lookbackDays: null,
          paginate: true,
          requireComplete: true,
        })
      ).map((release) => ({ ...release, artist_id: artist.id }));
      await saveReleases(env.DB, releases, undefined, true);
      const currentIds = new Set(releases.map((release) => release.id));
      const obsolete = previousReleases.results.filter((release) => !currentIds.has(release.id));
      for (let start = 0; start < obsolete.length; start += 100) {
        await env.DB.batch(obsolete.slice(start, start + 100).map((release) =>
          env.DB.prepare(
            "DELETE FROM releases WHERE id = ? AND artist_id = ? AND last_synced_at = ?",
          ).bind(release.id, artist.id, release.last_synced_at),
        ));
      }
      console.log(`Historically refreshed ${resolvedArtist.username}: ${releases.length} releases`);
    }
  } catch (error) {
    console.error(`Failed historical refresh for ${artist.username}:`, error);
    if (error instanceof SoundCloudError && error.status === 429) {
      await env.DB.prepare(
        `INSERT INTO sync_state (key, value) VALUES ('historical_scan_retry_at', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).bind(new Date(Date.now() + (error.retryAfterSeconds ?? 60) * 1000).toISOString()).run();
    }
    return "failed";
  }

  await env.DB.prepare(
    `INSERT INTO sync_state (key, value) VALUES ('historical_scan_cursor', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  )
    .bind(artist.id)
    .run();
  if (page.results.length === 1) {
    await markHistoricalCatalogComplete(env);
    console.log(`Historical catalog refresh cycle finished; next due ${nextCycleAt ?? "not scheduled"}.`);
    return "complete";
  }
  return "progress";
}

async function runHistoricalScan(env: Env, initial: boolean): Promise<void> {
  const token = crypto.randomUUID();
  const now = Date.now();
  const claim = await env.DB.prepare(
    `INSERT INTO historical_scan_lease (id, token, expires_at) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
     WHERE historical_scan_lease.expires_at < ?`,
  ).bind(token, now + HISTORICAL_LEASE_MS, now).run();
  if (!claim.meta.changes) return;
  try {
    const ready = await isLeaderboardReady(env);
    if (initial === ready) return;
    if (initial) {
      const restarted = await env.DB.prepare(
        "SELECT value FROM sync_state WHERE key = 'historical_initial_fast_started'",
      ).first<{ value: string }>();
      if (!restarted) {
        await env.DB.batch([
          env.DB.prepare("DELETE FROM sync_state WHERE key IN ('historical_scan_cursor', 'historical_scan_active', 'historical_scan_next_at', 'historical_scan_retry_at')"),
          env.DB.prepare("INSERT INTO sync_state (key, value) VALUES ('historical_initial_fast_started', '1')"),
        ]);
      }
    }
    const retryAt = await env.DB.prepare(
      "SELECT value FROM sync_state WHERE key = 'historical_scan_retry_at'",
    ).first<{ value: string }>();
    if (retryAt && Date.now() < Date.parse(retryAt.value)) return;
    const maxArtists = initial ? INITIAL_HISTORICAL_BATCH_SIZE : 1;
    const deadline = Date.now() + INITIAL_HISTORICAL_TIME_BUDGET_MS;
    for (let index = 0; index < maxArtists && Date.now() < deadline; index++) {
      if (await syncHistoricalArtist(env) !== "progress") break;
    }
  } finally {
    await env.DB.prepare("DELETE FROM historical_scan_lease WHERE id = 1 AND token = ?")
      .bind(token).run();
  }
}

async function scheduled(env: Env, cron?: string): Promise<void> {
  if (cron === DISCOVERY_VALIDATION_CRON) {
    await runDiscoveryValidation(env);
    return;
  }
  if (cron === DISCOVERY_CRON) {
    const result = await runDiscovery(env);
    console.log(`Artist discovery: ${result.scanned} profiles scanned, ${result.candidates} suggestions found.`);
    return;
  }
  if (cron === INITIAL_HISTORICAL_CRON) {
    await runHistoricalScan(env, true);
    return;
  }
  if (cron === HISTORICAL_SCAN_CRON) {
    await runHistoricalScan(env, false);
    return;
  }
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
  await sendPendingReleaseNotifications(env);
  console.log(
    `Scheduled sync batch complete: ${result.synced} synced; ${result.releases_found} releases; ${result.failed} failed; more=${result.has_more}`,
  );
}

async function handleRequest(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/admin/login") {
      if (request.method !== "GET") return json({ error: "Page not found." }, 404);
      if (await hasAdminSession(request, env)) {
        return Response.redirect(new URL("/admin", request.url), 302);
      }
      return fetchAdminAsset("/login", request, env);
    }
    if (isAdminPagePath(url.pathname)) {
      if (request.method !== "GET") return json({ error: "Page not found." }, 404);
      if (!(await hasAdminSession(request, env))) {
        return Response.redirect(new URL("/admin/login", request.url), 302);
      }
      return fetchAdminAsset("/admin", request, env);
    }
    if (request.method === "GET" && ["/leaderboard", "/leaderboard/", "/leaderboard.html", "/stats", "/stats/", "/stats.html"].includes(url.pathname)) {
      if (!(await isLeaderboardReady(env))) {
        return Response.redirect(new URL("/", request.url), 302);
      }
      if (url.pathname.startsWith("/leaderboard")) {
        url.pathname = "/stats";
        return Response.redirect(url, 302);
      }
    }
    if (url.pathname.startsWith("/api/")) {
      try {
        if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
          if (request.headers.get("Origin") !== url.origin) throw new HttpError("Request origin is not allowed.", 403);
          if (request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
            throw new HttpError("Content-Type must be application/json.", 415);
          }
        }
        const isArtistMutation =
          (request.method === "POST" && url.pathname === "/api/artists") ||
          (request.method === "DELETE" && /^\/api\/artists\/[^/]+$/.test(url.pathname));
        const isDiscoveryRequest = url.pathname === "/api/admin/discovery" || url.pathname.startsWith("/api/admin/discovery/");
        const isPlayActivityRequest = url.pathname === "/api/admin/play-activity" || url.pathname.startsWith("/api/admin/play-activity/");
        const isAdminLiveRequest = url.pathname.startsWith("/api/admin/live/");
        if (
          (isArtistMutation || isDiscoveryRequest || isPlayActivityRequest || isAdminLiveRequest) &&
          !(await hasAdminSession(request, env))
        ) {
          return json({ error: "Admin login required." }, 401);
        }
        const response = await api(request, env);
        if (isAdminLiveRequest) response.headers.set("Cache-Control", "no-store");
        return response;
      } catch (error) {
        if (error instanceof StatisticsCacheBusy) return json({ error: error.message }, 503);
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
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const publicApi = request.method === "GET" && (
      url.pathname === "/api/artists" || url.pathname === "/api/releases" ||
      url.pathname === "/api/leaderboard" || url.pathname === "/api/leaderboard/status" || url.pathname === "/api/statistics/release-counts" ||
      /^\/api\/releases\/[^/]+\/play-history$/.test(url.pathname)
    );
    const login = request.method === "POST" && url.pathname === "/api/admin/login";
    const limiter = login ? env.ADMIN_LOGIN_LIMITER : publicApi ? env.PUBLIC_API_LIMITER : undefined;
    const ip = request.headers.get("CF-Connecting-IP");
    if (limiter && ip) {
      try {
        if (!(await limiter.limit({ key: ip })).success) {
          const response = json({ error: "Too many requests. Please try again shortly." }, 429);
          response.headers.set("Retry-After", "60");
          response.headers.set("Cache-Control", "no-store");
          auditAction(request, response);
          return securityHeaders(response);
        }
      } catch (error) {
        console.error("Rate limit check failed:", error);
        return securityHeaders(json({ error: "Service temporarily unavailable." }, 503));
      }
    }
    const response = publicApi && planPublicCache(request)
      ? await cachedPublicResponse(request, ctx, () => handleRequest(request, env))
      : await handleRequest(request, env);
    auditAction(request, response);
    return securityHeaders(response);
  },
  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await scheduled(env, controller.cron);
  },
};

export { getWeekStart };
