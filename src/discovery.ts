import { fetchDiscoveryEligibility, fetchRelatedArtists, getAccessToken, SoundCloudError, type DiscoveryEligibility } from "./soundcloud";
import { assessDiscoveryCandidates } from "./discovery-ai";

interface DiscoveryEnv {
  DB: D1Database;
  SOUNDCLOUD_CLIENT_ID: string;
  SOUNDCLOUD_CLIENT_SECRET: string;
  AI?: Ai;
  DISCOVERY_BILLING_READ_TOKEN?: string;
  DISCOVERY_CLOUDFLARE_ACCOUNT_ID?: string;
  DISCOVERY_FREE_PLAN_CONFIRMED?: string;
}

interface SeedArtist {
  id: string;
  name: string;
  permalink_url: string;
}

export function canonicalProfile(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !["soundcloud.com", "www.soundcloud.com"].includes(url.hostname)) return null;
    return `https://soundcloud.com${url.pathname.replace(/\/+$/, "").toLowerCase()}`;
  } catch {
    return null;
  }
}

export async function listDiscoveryCandidates(db: D1Database): Promise<unknown[]> {
  const rows = await db.prepare(
    `SELECT c.id, c.username, c.permalink_url, c.avatar_url, c.followers_count,
            c.description, c.sample_title, c.sample_url, c.sample_genre, c.public_track_count, c.recent_track_date, c.eligibility_verified_at, c.criteria_exempt,
            c.ai_assessment, c.ai_reason, c.first_seen_at, c.last_seen_at,
            COUNT(s.artist_id) AS source_count
     FROM discovery_candidates c LEFT JOIN discovery_sources s ON s.candidate_id = c.id
     WHERE c.status = 'pending' AND (c.criteria_exempt = 1 OR (
       c.eligible = 1 AND c.followers_count >= 1000 AND c.public_track_count >= 20
       AND c.recent_track_date >= date('now', '-1 year') AND c.recent_track_date <= date('now')
       AND datetime(c.eligibility_verified_at) >= datetime('now', '-7 days')))
       AND NOT EXISTS (
       SELECT 1 FROM artists a WHERE a.id = c.id OR
         lower(replace(rtrim(CASE WHEN instr(a.permalink_url, '?') > 0
           THEN substr(a.permalink_url, 1, instr(a.permalink_url, '?') - 1)
           ELSE a.permalink_url END, '/'), 'https://www.soundcloud.com/', 'https://soundcloud.com/')) = lower(rtrim(c.permalink_url, '/'))
     )
     GROUP BY c.id ORDER BY CASE c.ai_assessment WHEN 'likely relevant' THEN 0 WHEN 'unlikely' THEN 2 ELSE 1 END,
       source_count DESC, c.last_seen_at DESC LIMIT 100`,
  ).all<{ id: string; permalink_url: string }>();
  const artists = await db.prepare("SELECT id, permalink_url FROM artists").all<SeedArtist>();
  const profiles = new Set(artists.results.map((artist) => canonicalProfile(artist.permalink_url)));
  const visible = rows.results.filter((row) => !profiles.has(canonicalProfile(row.permalink_url)));
  if (!visible.length) return [];
  const sources = await db.prepare(
    `SELECT candidate_id, artist_name FROM discovery_sources WHERE candidate_id IN (${visible.map(() => "?").join(",")}) ORDER BY artist_name COLLATE NOCASE`,
  ).bind(...visible.map((row) => row.id)).all<{ candidate_id: string; artist_name: string }>();
  const byCandidate = new Map<string, string[]>();
  for (const source of sources.results) {
    const names = byCandidate.get(source.candidate_id) ?? [];
    names.push(source.artist_name);
    byCandidate.set(source.candidate_id, names);
  }
  return visible.map((row) => ({ ...row, sources: byCandidate.get(row.id) ?? [] }));
}

export async function runDiscovery(env: DiscoveryEnv): Promise<{ scanned: number; candidates: number; assessed?: number; reason?: string }> {
  const now = Date.now();
  const token = crypto.randomUUID();
  const claim = await env.DB.prepare(
    `INSERT INTO discovery_lease (id, token, expires_at) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
     WHERE discovery_lease.expires_at < ?`,
  ).bind(token, now + 16 * 60_000, now).run();
  if (!claim.meta.changes) return { scanned: 0, candidates: 0, reason: "A discovery scan is already running." };
  try {
    const today = new Date(now).toISOString().slice(0, 10);
    const last = await env.DB.prepare("SELECT value FROM sync_state WHERE key = 'discovery_last_run'")
      .first<{ value: string }>();
    if (last?.value === today) return { scanned: 0, candidates: 0, reason: "Discovery has already run today." };

    const artists = await env.DB.prepare("SELECT id, name, permalink_url FROM artists ORDER BY id")
      .all<SeedArtist>();
    const eligible = artists.results.filter((artist) => /^soundcloud:users:\d+$/.test(artist.id));
    if (!eligible.length) return { scanned: 0, candidates: 0, reason: "No tracked SoundCloud IDs are available yet." };
    const state = await env.DB.prepare("SELECT value FROM sync_state WHERE key = 'discovery_cursor'")
      .first<{ value: string }>();
    const cursor = state?.value ?? "";
    const ordered = [...eligible.filter((artist) => artist.id > cursor), ...eligible.filter((artist) => artist.id <= cursor)];
    const seeds = ordered.slice(0, 5);
    const trackedIds = new Set(artists.results.map((artist) => artist.id));
    const trackedProfiles = new Set(artists.results.map((artist) => canonicalProfile(artist.permalink_url)));
    const accessToken = await getAccessToken(env);
    let scanned = 0;
    const candidates = new Set<string>();
    for (const seed of seeds) {
      try {
        const related = await fetchRelatedArtists(seed.id, accessToken);
        const timestamp = new Date().toISOString();
        for (const candidate of related) {
          const profile = canonicalProfile(candidate.permalink_url);
          if (!profile || trackedIds.has(candidate.id) || trackedProfiles.has(profile)) continue;
          const [saved] = await env.DB.batch([
            env.DB.prepare(
              `INSERT INTO discovery_candidates (id, username, permalink_url, avatar_url, followers_count, description, first_seen_at, last_seen_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET username=excluded.username, permalink_url=excluded.permalink_url,
                 avatar_url=excluded.avatar_url, followers_count=excluded.followers_count,
                 description=excluded.description, last_seen_at=excluded.last_seen_at
               WHERE discovery_candidates.status = 'pending'`,
            ).bind(candidate.id, candidate.username, profile, candidate.avatar_url,
              candidate.followers_count ?? null, candidate.description?.slice(0, 2000) ?? null, timestamp, timestamp),
            env.DB.prepare(
              `INSERT OR IGNORE INTO discovery_sources (candidate_id, artist_id, artist_name)
               SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM discovery_candidates WHERE id = ? AND status = 'pending')`,
            ).bind(candidate.id, seed.id, seed.name, candidate.id),
          ]);
          if (saved.meta.changes) candidates.add(candidate.id);
        }
        scanned++;
        await env.DB.prepare(
          `INSERT INTO sync_state (key, value) VALUES ('discovery_cursor', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).bind(seed.id).run();
      } catch (error) {
        console.error(`Discovery failed for ${seed.name}:`, error);
        if (error instanceof SoundCloudError && error.status === 429) break;
        await env.DB.prepare(
          `INSERT INTO sync_state (key, value) VALUES ('discovery_cursor', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).bind(seed.id).run();
      }
    }
    await env.DB.prepare(
      `INSERT INTO sync_state (key, value) VALUES ('discovery_last_run', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).bind(today).run();
    const assessment = await assessDiscoveryCandidates(env);
    return { scanned, candidates: candidates.size, assessed: assessment.assessed };
  } finally {
    await env.DB.prepare("DELETE FROM discovery_lease WHERE id = 1 AND token = ?").bind(token).run();
  }
}

export async function verifyDiscoveryCandidate(
  env: DiscoveryEnv,
  id: string,
  token?: string,
): Promise<DiscoveryEligibility> {
  await env.DB.prepare(
    "UPDATE discovery_candidates SET eligibility_attempted_at = ? WHERE id = ? AND status = 'pending'",
  ).bind(new Date().toISOString(), id).run();
  const result = await fetchDiscoveryEligibility(id, env, token ?? await getAccessToken(env));
  await env.DB.prepare(
    `UPDATE discovery_candidates SET eligible = ?, followers_count = ?, public_track_count = ?,
       recent_track_date = ?, eligibility_verified_at = ? WHERE id = ? AND status = 'pending'`,
  ).bind(result.eligible ? 1 : 0, result.followers_count, result.public_track_count,
    result.recent_track_date, new Date().toISOString(), id).run();
  return result;
}

export async function runDiscoveryValidation(env: DiscoveryEnv): Promise<void> {
  const token = crypto.randomUUID();
  const now = Date.now();
  const claim = await env.DB.prepare(
    `INSERT INTO discovery_lease (id, token, expires_at) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
     WHERE discovery_lease.expires_at < ?`,
  ).bind(token, now + 16 * 60_000, now).run();
  if (!claim.meta.changes) return;
  try {
    const candidate = await env.DB.prepare(
      `SELECT id FROM discovery_candidates WHERE status = 'pending' AND criteria_exempt = 0
       AND (eligibility_verified_at IS NULL OR datetime(eligibility_verified_at) < datetime('now', '-7 days'))
       AND (eligibility_attempted_at IS NULL OR datetime(eligibility_attempted_at) < datetime('now', '-30 minutes'))
       ORDER BY CASE WHEN followers_count >= 1000 THEN 0 WHEN followers_count IS NULL THEN 1 ELSE 2 END,
         eligibility_attempted_at ASC, first_seen_at ASC LIMIT 1`,
    ).first<{ id: string }>();
    if (!candidate) return;
    try {
      const eligibility = await verifyDiscoveryCandidate(env, candidate.id);
      console.log(`Discovery criteria checked for ${candidate.id}: eligible=${eligibility.eligible}.`);
      if (eligibility.eligible) await assessDiscoveryCandidates(env);
    } catch (error) {
      console.error(`Discovery criteria check failed for ${candidate.id}:`, error);
    }
  } finally {
    await env.DB.prepare("DELETE FROM discovery_lease WHERE id = 1 AND token = ?").bind(token).run();
  }
}
