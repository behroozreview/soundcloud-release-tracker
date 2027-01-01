import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { cachedPublicResponse, planPublicCache } from "../src/public-cache";
import { sessionDatabase } from "./session-database";

const context = {} as ExecutionContext;
const now = new Date("2027-01-01T10:00:00Z");
const request = (path: string) => new Request(`https://tracker.test${path}`);

afterEach(() => vi.unstubAllGlobals());

describe("public response caching", () => {
  it("normalizes equivalent week requests and ignores irrelevant query parameters", () => {
    const first = planPublicCache(request("/api/releases?week=2026-12-30&sort=release_date&order=desc&noise=a"), now)!;
    const second = planPublicCache(request("/api/releases?order=desc&week=2026-12-28&noise=b"), now)!;
    expect(first.key.url).toEqual(second.key.url);
    expect(first.ttl).toBe(900);
    expect(planPublicCache(request("/api/releases?month=2026-12"), now)?.ttl).toBe(21600);
    expect(planPublicCache(request("/api/releases?month=2027-01"), now)?.ttl).toBe(900);
    expect(planPublicCache(request("/api/releases?week=2026-12-29&sort=constructor"), now)).toBeNull();
    expect(planPublicCache(request("/api/releases?week=2026-02-31"), now)).toBeNull();
  });

  it("does not cache admin, mutation, invalid-year, or malformed-history requests", () => {
    expect(planPublicCache(request("/api/admin/live/artists"), now)).toBeNull();
    expect(planPublicCache(new Request("https://tracker.test/api/artists", { method: "POST" }), now)).toBeNull();
    expect(planPublicCache(request("/api/leaderboard?year=2028"), now)).toBeNull();
    expect(planPublicCache(request("/api/releases/%E0%A4%A/play-history"), now)).toBeNull();
  });

  it("serves repeated public requests from the cache without calling D1 again", async () => {
    const entries = new Map<string, Response>();
    vi.stubGlobal("caches", { default: {
      async match(key: Request) { return entries.get(key.url)?.clone(); },
      async put(key: Request, response: Response) { entries.set(key.url, response.clone()); },
    } });
    let reads = 0;
    const db = { prepare: () => ({ all: async () => { reads++; return { results: [{ id: "1", name: "Artist" }] }; } }) } as unknown as D1Database;
    const env = { DB: db } as Parameters<typeof worker.fetch>[1];
    const first = await worker.fetch(request("/api/artists?noise=one"), env, context);
    const second = await worker.fetch(request("/api/artists?noise=two"), env, context);
    expect(first.headers.get("X-Radar-Cache")).toBe("MISS");
    expect(second.headers.get("X-Radar-Cache")).toBe("HIT");
    expect(second.headers.get("Cache-Control")).toBe("no-store");
    expect(await second.json()).toEqual(await first.json());
    expect(reads).toBe(1);
  });

  it("does not cache errors, cookies, or exceptions and tolerates cache failure", async () => {
    const put = vi.fn(async () => {});
    vi.stubGlobal("caches", { default: { match: async () => undefined, put } });
    await cachedPublicResponse(request("/api/artists"), context, async () => new Response("error", { status: 500 }));
    await cachedPublicResponse(request("/api/artists"), context, async () => new Response("private", { headers: { "Set-Cookie": "session=secret" } }));
    expect(put).not.toHaveBeenCalled();
    vi.stubGlobal("caches", { default: { match: async () => { throw new Error("cache unavailable"); }, put } });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await cachedPublicResponse(request("/api/artists"), context, async () => Response.json([]));
      expect(response.status).toBe(200);
    } finally { log.mockRestore(); }
  });

  it("applies rate limits before D1 or login processing", async () => {
    const denied = { limit: vi.fn(async () => ({ success: false })) };
    const env = { PUBLIC_API_LIMITER: denied, ADMIN_LOGIN_LIMITER: denied } as unknown as Parameters<typeof worker.fetch>[1];
    const headers = { "CF-Connecting-IP": "192.0.2.1" };
    const releases = await worker.fetch(new Request("https://tracker.test/api/releases?month=2026-12", { headers }), env, context);
    expect(releases.status).toBe(429);
    expect(releases.headers.get("Retry-After")).toBe("60");
    const login = await worker.fetch(new Request("https://tracker.test/api/admin/login", { method: "POST", headers }), env, context);
    expect(login.status).toBe(429);
    expect(denied.limit).toHaveBeenCalledTimes(2);
  });

  it("requires authentication for fresh admin endpoints", async () => {
    const env = { ADMIN_PASSWORD: "secret" } as Parameters<typeof worker.fetch>[1];
    for (const path of ["/api/admin/live/artists", "/api/admin/live/releases?week=2026-12-28", "/api/admin/live/releases/track%3A1/play-history"]) {
      const response = await worker.fetch(request(path), env, context);
      expect(response.status).toBe(401);
      expect(response.headers.get("X-Radar-Cache")).toBeNull();
    }
  });

  it("keeps authenticated admin reads fresh rather than serving public cached data", async () => {
    let version = 0;
    const db = sessionDatabase({ prepare: () => ({ all: async () => ({ results: [{ version: ++version }] }) }) });
    const env = { DB: db, ADMIN_PASSWORD: "secret" } as unknown as Parameters<typeof worker.fetch>[1];
    const login = await worker.fetch(new Request("https://tracker.test/api/admin/login", {
      method: "POST", headers: { Origin: "https://tracker.test", "Content-Type": "application/json" },
      body: JSON.stringify({ password: "secret" }),
    }), env, context);
    const cookie = login.headers.get("Set-Cookie")!.split(";", 1)[0];
    const first = await worker.fetch(new Request("https://tracker.test/api/admin/live/artists", { headers: { Cookie: cookie } }), env, context);
    const second = await worker.fetch(new Request("https://tracker.test/api/admin/live/artists", { headers: { Cookie: cookie } }), env, context);
    expect(await first.json()).toEqual([{ version: 1 }]);
    expect(await second.json()).toEqual([{ version: 2 }]);
    expect(second.headers.get("X-Radar-Cache")).toBeNull();
  });
});
