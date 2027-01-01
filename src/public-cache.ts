const CURRENT_TTL = 15 * 60;
const HISTORICAL_TTL = 6 * 60 * 60;
const SHORT_TTL = 60 * 60;
const STATISTICS_TTL = 15 * 60;
const ALLOWED_SORTS = new Set(["release_date", "artist", "title", "playback_count"]);

export interface CachePlan { key: Request; ttl: number }

export function planPublicCache(request: Request, now = new Date()): CachePlan | null {
  if (request.method !== "GET") return null;
  const url = new URL(request.url);
  const key = new URL("/__radar_public_cache/v1", url.origin);
  const today = now.toISOString().slice(0, 10);
  let ttl = SHORT_TTL;
  if (url.pathname === "/api/artists") {
    key.pathname += "/artists";
  } else if (url.pathname === "/api/leaderboard/status") {
    key.pathname += "/leaderboard/status";
    ttl = 5 * 60;
  } else if (url.pathname === "/api/releases") {
    const month = url.searchParams.get("month");
    const sort = url.searchParams.get("sort") ?? "release_date";
    if (!ALLOWED_SORTS.has(sort)) return null;
    key.pathname += "/releases";
    if (month !== null) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month.startsWith("0000") || month.startsWith("9999")) return null;
      key.searchParams.set("month", month);
      ttl = month >= today.slice(0, 7) ? CURRENT_TTL : HISTORICAL_TTL;
    } else {
      const input = url.searchParams.get("week") || today;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(input) || input.startsWith("0000") || input.startsWith("9999")) return null;
      const day = new Date(`${input}T00:00:00.000Z`);
      if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== input) return null;
      day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
      const week = day.toISOString().slice(0, 10);
      key.searchParams.set("week", week);
      const todayDate = new Date(`${today}T00:00:00.000Z`);
      todayDate.setUTCDate(todayDate.getUTCDate() - ((todayDate.getUTCDay() + 6) % 7));
      ttl = week >= todayDate.toISOString().slice(0, 10) ? CURRENT_TTL : HISTORICAL_TTL;
    }
    key.searchParams.set("sort", sort);
    key.searchParams.set("order", url.searchParams.get("order") === "asc" ? "asc" : "desc");
  } else if (url.pathname === "/api/leaderboard" || url.pathname === "/api/statistics/release-counts") {
    const year = url.searchParams.get("year");
    if (year !== null && (!/^\d{4}$/.test(year) || Number(year) < 1900 || Number(year) > now.getUTCFullYear())) return null;
    key.pathname += url.pathname;
    if (year !== null) key.searchParams.set("year", year);
    ttl = STATISTICS_TTL;
  } else {
    const history = url.pathname.match(/^\/api\/releases\/([^/]+)\/play-history$/);
    if (!history) return null;
    let id: string;
    try { id = decodeURIComponent(history[1]); } catch { return null; }
    if (!id || id.length > 256) return null;
    key.pathname += `/history/${encodeURIComponent(id)}`;
  }
  return { key: new Request(key.toString()), ttl };
}

// Cache only explicitly listed public GET responses, never cookies, errors or admin data.
export async function cachedPublicResponse(request: Request, ctx: ExecutionContext, next: () => Promise<Response>): Promise<Response> {
  const plan = planPublicCache(request);
  if (!plan || typeof caches === "undefined") return next();
  const cache = (caches as unknown as { default?: { match(key: Request): Promise<Response | undefined>; put(key: Request, response: Response): Promise<void> } }).default;
  if (!cache) return next();
  try {
    const cached = await cache.match(plan.key);
    if (cached) return asClientResponse(cached, "HIT");
  } catch (error) { console.error("Public cache lookup failed:", error); }
  const response = await next();
  if (response.status !== 200 || response.headers.has("Set-Cookie")) return response;
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", `public, max-age=${plan.ttl}`);
  const stored = new Response(response.clone().body, { status: response.status, headers });
  const put = cache.put(plan.key, stored).catch((error) => console.error("Public cache write failed:", error));
  if (typeof ctx?.waitUntil === "function") ctx.waitUntil(put);
  else await put;
  return asClientResponse(response, "MISS");
}

function asClientResponse(response: Response, status: string): Response {
  const headers = new Headers(response.headers);
  // Avoid a separate browser or intermediary cache delaying changes beyond our edge TTL.
  headers.set("Cache-Control", "no-store");
  headers.set("X-Radar-Cache", status);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
