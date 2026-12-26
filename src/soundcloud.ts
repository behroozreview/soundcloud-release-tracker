export interface SoundCloudUser {
  id: string;
  name: string;
  username: string;
  permalink_url: string;
  avatar_url: string | null;
  followers_count?: number;
}

export type ReleaseCollectionType = "album" | "compilation" | "ep" | "mixtape";

export interface AlbumTrackRecord {
  track_id: string;
  title: string;
  permalink_url: string;
  playback_count: number;
  position: number;
  release_date?: string | null;
}

export interface ReleaseRecord {
  id: string;
  artist_id: string;
  release_type: "single" | "album";
  collection_type?: ReleaseCollectionType;
  title: string;
  permalink_url: string;
  description?: string | null;
  artwork_url: string | null;
  release_date: string;
  playback_count: number;
  track_count: number;
  tracks?: AlbumTrackRecord[];
}

interface ApiUser {
  id?: number | string;
  urn?: string;
  username?: string;
  permalink_url?: string;
  avatar_url?: string | null;
  followers_count?: number;
  description?: string | null;
}

interface ReleaseDateFields {
  created_at?: string;
  release_date?: string | null;
  release_year?: number;
  release_month?: number;
  release_day?: number;
}

interface ApiTrack extends ReleaseDateFields {
  id?: number | string;
  urn?: string;
  title?: string;
  permalink_url?: string;
  description?: string | null;
  artwork_url?: string | null;
  playback_count?: number;
  genre?: string | null;
  sharing?: string;
}

interface ApiPlaylist extends ReleaseDateFields {
  id?: number | string;
  urn?: string;
  title?: string;
  permalink_url?: string;
  description?: string | null;
  artwork_url?: string | null;
  playlist_type?: string | null;
  set_type?: string | null;
  is_album?: boolean;
  tracks?: ApiTrack[];
  track_count?: number;
}

interface Collection<T> {
  collection?: T[];
  next_href?: string;
}

function isReleaseCollectionType(value: string): value is ReleaseCollectionType {
  return value === "album" || value === "compilation" || value === "ep" || value === "mixtape";
}

function releaseCollectionType(playlist: ApiPlaylist): ReleaseCollectionType | null {
  const type = (playlist.playlist_type ?? playlist.set_type ?? "").toLowerCase();
  if (isReleaseCollectionType(type)) return type;
  if (playlist.is_album) return "album";
  if (
    /\bmixtape\b/i.test(playlist.title ?? "") &&
    (playlist.track_count ?? playlist.tracks?.length ?? 0) > 1
  ) {
    return "mixtape";
  }
  return null;
}

interface Env {
  SOUNDCLOUD_CLIENT_ID: string;
  SOUNDCLOUD_CLIENT_SECRET: string;
  DB?: D1Database;
}

const API_BASE = "https://api.soundcloud.com";
const PAGE_LIMIT = 200;
const MAX_PAGES = 20;

export class SoundCloudError extends Error {
  constructor(
    message: string,
    readonly status = 502,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

let cachedAccessToken: string | null = null;
let cachedAccessTokenExpiresAt = 0;
let nextSoundCloudRequestAt = 0;
const REQUEST_INTERVAL_MS = 1500;

function retryAfterSeconds(response: Response): number | undefined {
  const header = response.headers.get("Retry-After");
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(1, Math.ceil(seconds));
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(1, Math.ceil((date - Date.now()) / 1000));
}

async function waitForSoundCloudRequest(): Promise<void> {
  const now = Date.now();
  const slot = Math.max(now, nextSoundCloudRequestAt);
  nextSoundCloudRequestAt = slot + REQUEST_INTERVAL_MS;
  const delay = slot - now;
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
}

async function soundCloudFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  await waitForSoundCloudRequest();
  return fetch(input, init);
}

export async function getAccessToken(env: Env): Promise<string> {
  if (cachedAccessToken && cachedAccessTokenExpiresAt > Date.now() + 60_000) {
    return cachedAccessToken;
  }
  if (env.DB) {
    const stored = await env.DB.prepare(
      "SELECT access_token, expires_at FROM soundcloud_token_cache WHERE id = 1",
    ).first<{ access_token: string; expires_at: number }>();
    if (stored && stored.expires_at > Date.now() + 60_000) {
      cachedAccessToken = stored.access_token;
      cachedAccessTokenExpiresAt = stored.expires_at;
      return stored.access_token;
    }
  }

  if (!env.SOUNDCLOUD_CLIENT_ID || !env.SOUNDCLOUD_CLIENT_SECRET) {
    throw new SoundCloudError("SoundCloud API credentials are not configured.", 503);
  }

  const credentials = btoa(`${env.SOUNDCLOUD_CLIENT_ID}:${env.SOUNDCLOUD_CLIENT_SECRET}`);
  const response = await soundCloudFetch("https://secure.soundcloud.com/oauth/token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "client_credentials" }),
  });

  if (!response.ok) {
    const retry = retryAfterSeconds(response);
    throw new SoundCloudError(
      `SoundCloud authentication failed (${response.status}).`,
      response.status,
      retry,
    );
  }

  const result = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!result.access_token) {
    throw new SoundCloudError("SoundCloud did not return an access token.");
  }
  cachedAccessToken = result.access_token;
  cachedAccessTokenExpiresAt = Date.now() + Math.max(60, (result.expires_in ?? 3600) - 60) * 1000;
  if (env.DB) {
    await env.DB.prepare(
      `INSERT INTO soundcloud_token_cache (id, access_token, expires_at) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET access_token = excluded.access_token,
         expires_at = excluded.expires_at`,
    )
      .bind(cachedAccessToken, cachedAccessTokenExpiresAt)
      .run();
  }
  return result.access_token;
}

async function apiJson<T>(url: string, token: string): Promise<T> {
  const response = await soundCloudFetch(url, {
    headers: { Accept: "application/json; charset=utf-8", Authorization: `OAuth ${token}` },
  });
  if (!response.ok) {
    const retry = retryAfterSeconds(response);
    throw new SoundCloudError(
      `SoundCloud API request failed (${response.status}).`,
      response.status,
      retry,
    );
  }
  return (await response.json()) as T;
}

function userFromApi(user: ApiUser): SoundCloudUser {
  const id = user.urn ?? (user.id === undefined ? undefined : String(user.id));
  if (!id || !user.username || !user.permalink_url) {
    throw new SoundCloudError("SoundCloud did not return a valid artist profile.", 422);
  }
  return {
    id,
    name: user.username,
    username: user.username,
    permalink_url: user.permalink_url,
    avatar_url: user.avatar_url ?? null,
    ...(typeof user.followers_count === "number"
      ? { followers_count: user.followers_count }
      : {}),
  };
}

export async function fetchRelatedArtists(
  artistId: string,
  token: string,
): Promise<Array<SoundCloudUser & { description: string | null }>> {
  const url = new URL(`${API_BASE}/users/${encodeURIComponent(artistId)}/related`);
  url.searchParams.set("limit", "20");
  url.searchParams.set("linked_partitioning", "true");
  const result = await apiJson<Collection<ApiUser>>(url.href, token);
  return (result.collection ?? []).flatMap((user) => {
    try {
      const artist = userFromApi(user);
      return [{ ...artist, id: /^\d+$/.test(artist.id) ? `soundcloud:users:${artist.id}` : artist.id,
        description: user.description ?? null }];
    } catch (error) {
      if (error instanceof SoundCloudError && error.status === 422) return [];
      throw error;
    }
  });
}

export async function fetchDiscoverySampleTrack(
  artistId: string,
  token: string,
): Promise<{ title: string; permalink_url: string; genre: string | null } | null> {
  const url = new URL(`${API_BASE}/users/${encodeURIComponent(artistId)}/tracks`);
  url.searchParams.set("limit", "1");
  url.searchParams.set("linked_partitioning", "true");
  const result = await apiJson<Collection<ApiTrack>>(url.href, token);
  const track = result.collection?.[0];
  if (!track?.title || !track.permalink_url) return null;
  try {
    const permalink = new URL(track.permalink_url);
    if (permalink.protocol !== "https:" || !["soundcloud.com", "www.soundcloud.com"].includes(permalink.hostname)) return null;
  } catch {
    return null;
  }
  return { title: track.title.slice(0, 300), permalink_url: track.permalink_url, genre: track.genre?.slice(0, 150) ?? null };
}

export interface DiscoveryEligibility {
  eligible: boolean;
  followers_count: number;
  public_track_count: number;
  recent_track_date: string | null;
}

export async function fetchDiscoveryEligibility(
  artistId: string,
  env: Env,
  token: string,
  now = new Date(),
): Promise<DiscoveryEligibility> {
  const artist = await resolveArtist(artistId, env, token);
  const resolvedId = /^\d+$/.test(artist.id) ? `soundcloud:users:${artist.id}` : artist.id;
  if (resolvedId !== artistId) {
    throw new SoundCloudError("SoundCloud returned a different artist profile.", 422);
  }
  if (artist.followers_count === undefined) {
    throw new SoundCloudError("SoundCloud did not provide a follower count.");
  }
  const followers = artist.followers_count;
  if (followers < 1000) {
    return { eligible: false, followers_count: followers, public_track_count: 0, recent_track_date: null };
  }
  const today = now.toISOString().slice(0, 10);
  const cutoffDate = new Date(`${today}T00:00:00.000Z`);
  cutoffDate.setUTCFullYear(cutoffDate.getUTCFullYear() - 1);
  const cutoff = cutoffDate.toISOString().slice(0, 10);
  const url = new URL(`${API_BASE}/users/${encodeURIComponent(artistId)}/tracks`);
  url.searchParams.set("limit", String(PAGE_LIMIT));
  url.searchParams.set("linked_partitioning", "true");
  url.searchParams.set("sort", "created_at_desc");
  let nextUrl: string | null = url.href;
  let tracks = 0;
  const seen = new Set<string>();
  let latest: string | null = null;
  for (let page = 0; nextUrl && page < MAX_PAGES; page++) {
    const result: Collection<ApiTrack> = await apiJson<Collection<ApiTrack>>(nextUrl, token);
    if (!Array.isArray(result.collection)) throw new SoundCloudError("SoundCloud returned an invalid track list.");
    for (const track of result.collection) {
      const explicitDate = track.release_date ? new Date(track.release_date) : null;
      const date = explicitDate && !Number.isNaN(explicitDate.getTime())
        ? explicitDate.toISOString().slice(0, 10)
        : dateForRelease(track);
      const rawId = track.urn ?? (track.id === undefined ? track.permalink_url : String(track.id));
      const id = rawId && /^\d+$/.test(rawId) ? `soundcloud:tracks:${rawId}` : rawId;
      if (!id || seen.has(id) || track.sharing === "private" || !date || date > today) continue;
      seen.add(id);
      tracks++;
      if (!latest || date > latest) latest = date;
    }
    nextUrl = result.next_href ?? null;
    if (nextUrl && new URL(nextUrl).origin !== API_BASE) {
      throw new SoundCloudError("SoundCloud returned an invalid pagination URL.");
    }
    if (tracks >= 20 && latest !== null && latest >= cutoff) {
      return { eligible: true, followers_count: followers, public_track_count: tracks, recent_track_date: latest };
    }
  }
  if (nextUrl) throw new SoundCloudError("Discovery verification reached the SoundCloud page limit.");
  return { eligible: false, followers_count: followers, public_track_count: tracks, recent_track_date: latest };
}

function validSoundCloudProfileUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SoundCloudError("Enter a SoundCloud artist ID or profile URL.", 400);
  }

  const hostname = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" ||
    !["soundcloud.com", "www.soundcloud.com", "on.soundcloud.com"].includes(hostname)
  ) {
    throw new SoundCloudError("Only SoundCloud profile URLs are supported.", 400);
  }
  return url;
}

export async function resolveArtist(
  input: string,
  env: Env,
  token?: string,
): Promise<SoundCloudUser> {
  const value = input.trim();
  if (!value) {
    throw new SoundCloudError("Enter a SoundCloud artist ID or profile URL.", 400);
  }
  const accessToken = token ?? (await getAccessToken(env));

  if (/^\d+$/.test(value) || /^soundcloud:users:\d+$/.test(value)) {
    const user = await apiJson<ApiUser>(
      `${API_BASE}/users/${encodeURIComponent(value)}`,
      accessToken,
    );
    return userFromApi(user);
  }

  const profileUrl = validSoundCloudProfileUrl(value);
  const resolveUrl = new URL(`${API_BASE}/resolve`);
  resolveUrl.searchParams.set("url", profileUrl.href);
  const response = await soundCloudFetch(resolveUrl, {
    redirect: "manual",
    headers: { Accept: "application/json; charset=utf-8", Authorization: `OAuth ${accessToken}` },
  });
  const location = response.headers.get("Location");

  if (response.status < 300 || response.status > 399 || !location) {
    const retry = retryAfterSeconds(response);
    throw new SoundCloudError(
      response.status === 404
        ? "That SoundCloud profile could not be found."
        : response.status === 429
          ? "SoundCloud rate limited this request. Please retry after the indicated delay."
          : `SoundCloud could not resolve this URL (${response.status}).`,
      response.status === 404 ? 404 : response.status === 429 ? 429 : 422,
      retry,
    );
  }

  const resourceUrl = new URL(location, API_BASE);
  if (resourceUrl.origin !== API_BASE || !/^\/users\/[^/]+\/?$/.test(resourceUrl.pathname)) {
    throw new SoundCloudError("Enter a SoundCloud artist profile URL, not a track or playlist.", 422);
  }
  return userFromApi(await apiJson<ApiUser>(resourceUrl.href, accessToken));
}

function dateForRelease(
  item: ReleaseDateFields,
): string | null {
  if (item.release_year) {
    const year = String(item.release_year).padStart(4, "0");
    const month = String(item.release_month ?? 1).padStart(2, "0");
    const day = String(item.release_day ?? 1).padStart(2, "0");
    const parsed = new Date(`${year}-${month}-${day}T00:00:00.000Z`);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  }
  if (!item.created_at) return null;
  const parsed = new Date(item.created_at);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
}

async function collection<T>(
  url: URL,
  token: string,
  cutoff: string | null,
  dated: (item: T) => string | null,
  filterByCutoff = true,
  maxPages = MAX_PAGES,
  requireComplete = false,
): Promise<T[]> {
  const items: T[] = [];
  let nextUrl: string | null = url.href;
  for (let page = 0; nextUrl && page < maxPages; page++) {
    const response: Collection<T> = await apiJson<Collection<T>>(nextUrl, token);
    const pageItems = response.collection ?? [];
    items.push(...pageItems);
    nextUrl = response.next_href ?? null;
    if (nextUrl && new URL(nextUrl).origin !== API_BASE) {
      throw new SoundCloudError("SoundCloud returned an invalid pagination URL.");
    }
    if (page === maxPages - 1 && nextUrl && maxPages > 1) {
      if (requireComplete) {
        throw new SoundCloudError(`SoundCloud collection exceeded the ${maxPages}-page sync limit.`);
      }
      console.warn(`SoundCloud collection reached the ${maxPages}-page sync limit.`);
    }
  }
  return filterByCutoff && cutoff
    ? items.filter((item) => {
        const date = dated(item);
        return date !== null && date >= cutoff;
      })
    : items;
}

export interface ReleaseFetchOptions {
  lookbackDays?: number | null;
  paginate?: boolean;
  requireComplete?: boolean;
}

export async function fetchArtistReleases(
  artist: SoundCloudUser,
  env: Env,
  now = new Date(),
  token?: string,
  options: ReleaseFetchOptions = {},
): Promise<ReleaseRecord[]> {
  const accessToken = token ?? (await getAccessToken(env));
  const lookbackDays = options.lookbackDays === undefined ? 365 : options.lookbackDays;
  const cutoffDate = lookbackDays === null ? null : new Date(now);
  if (cutoffDate && lookbackDays !== null) {
    cutoffDate.setUTCDate(cutoffDate.getUTCDate() - lookbackDays);
  }
  const cutoff = cutoffDate?.toISOString().slice(0, 10) ?? null;
  const maxPages = options.paginate === false ? 1 : MAX_PAGES;
  const userPath = encodeURIComponent(artist.id);

  const tracksUrl = new URL(`${API_BASE}/users/${userPath}/tracks`);
  tracksUrl.searchParams.set("linked_partitioning", "1");
  tracksUrl.searchParams.set("limit", String(PAGE_LIMIT));
  tracksUrl.searchParams.set("sort", "created_at_desc");

  const playlistsUrl = new URL(`${API_BASE}/users/${userPath}/playlists`);
  playlistsUrl.searchParams.set("linked_partitioning", "1");
  playlistsUrl.searchParams.set("limit", String(PAGE_LIMIT));
  playlistsUrl.searchParams.set("show_tracks", "true");
  playlistsUrl.searchParams.set("sort", "created_at_desc");

  const [tracks, playlists] = await Promise.all([
    collection<ApiTrack>(tracksUrl, accessToken, cutoff, dateForRelease, false, maxPages, options.requireComplete),
    collection<ApiPlaylist>(
      playlistsUrl,
      accessToken,
      cutoff,
      dateForRelease,
      false,
      maxPages,
      options.requireComplete,
    ),
  ]);

  const collections = playlists.flatMap((playlist) => {
    const collectionType = releaseCollectionType(playlist);
    return collectionType ? [{ playlist, collectionType }] : [];
  });
  const tracksById = new Map(
    tracks.flatMap((track) => {
      const id = track.urn ?? (track.id ? String(track.id) : null);
      return id ? [[id, track] as const] : [];
    }),
  );
  const albumTrackIds = new Set(
    collections.flatMap(({ playlist }) =>
      (playlist.tracks ?? []).map((track) => track.urn ?? (track.id ? String(track.id) : "")),
    ),
  );

  const releases: ReleaseRecord[] = [];
  for (const track of tracks) {
    const id = track.urn ?? (track.id ? String(track.id) : null);
    const releaseDate = dateForRelease(track);
    if (
      !id ||
      !track.title ||
      !track.permalink_url ||
      !releaseDate ||
      (cutoff !== null && releaseDate < cutoff)
    ) {
      continue;
    }
    if (albumTrackIds.has(id)) continue;
    releases.push({
      id: `track:${id}`,
      artist_id: artist.id,
      release_type: "single",
      title: track.title,
      permalink_url: track.permalink_url,
      description: track.description ?? null,
      artwork_url: track.artwork_url ?? null,
      release_date: releaseDate,
      playback_count: track.playback_count ?? 0,
      track_count: 1,
    });
  }

  for (const { playlist, collectionType } of collections) {
    const releaseDate = dateForRelease(playlist);
    if (!releaseDate || (cutoff !== null && releaseDate < cutoff)) continue;

    const id = playlist.urn ?? (playlist.id ? String(playlist.id) : null);
    if (!id || !playlist.title || !playlist.permalink_url) continue;
    const albumTracks = playlist.tracks ?? [];
    releases.push({
      id: `playlist:${id}`,
      artist_id: artist.id,
      release_type: "album",
      collection_type: collectionType,
      title: playlist.title,
      permalink_url: playlist.permalink_url,
      description: playlist.description ?? null,
      artwork_url: playlist.artwork_url ?? null,
      release_date: releaseDate,
      playback_count: albumTracks.reduce((sum, track) => sum + (track.playback_count ?? 0), 0),
      track_count: playlist.track_count ?? albumTracks.length,
      tracks: albumTracks.flatMap((track, position) => {
        const trackId = track.urn ?? (track.id ? String(track.id) : null);
        if (!trackId || !track.title || !track.permalink_url) return [];
        return [{
          track_id: trackId,
          title: track.title,
          permalink_url: track.permalink_url,
          playback_count: track.playback_count ?? 0,
          position,
          release_date: dateForRelease({ ...tracksById.get(trackId), ...track }),
        }];
      }),
    });
  }
  return releases;
}
