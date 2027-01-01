import { sessionDatabase } from "./session-database";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const artistId = "soundcloud:users:123";
const env = { SOUNDCLOUD_CLIENT_ID: "id", SOUNDCLOUD_CLIENT_SECRET: "secret" };
const track = (id: number, date: string) => ({ id, created_at: `${date}T00:00:00Z`, sharing: "public" });

describe("discovery eligibility", () => {
  it.each([
    [1000, 20, "2025-12-26", true],
    [999, 20, "2026-12-01", false],
    [1000, 19, "2026-12-01", false],
    [1000, 20, "2025-12-25", false],
    [1000, 20, "2027-01-01", false],
  ])("requires 1,000 followers, 20 public tracks, and a release within a year", async (followers, count, date, expected) => {
    vi.resetModules();
    const { fetchDiscoveryEligibility } = await import("../src/soundcloud");
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/tracks")) {
        return Response.json({ collection: Array.from({ length: count }, (_, index) => track(index + 1, date)) });
      }
      return Response.json({ urn: artistId, username: "artist", permalink_url: "https://soundcloud.com/artist", followers_count: followers });
    }));
    const result = fetchDiscoveryEligibility(artistId, env, "token", new Date("2026-12-26T12:00:00Z"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await result).eligible).toBe(expected);
  });

  it("checks further pages before rejecting and does not count duplicate tracks", async () => {
    vi.resetModules();
    const { fetchDiscoveryEligibility } = await import("../src/soundcloud");
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/tracks")) {
        return Response.json({ urn: artistId, username: "artist", permalink_url: "https://soundcloud.com/artist", followers_count: 1000 });
      }
      if (url.searchParams.get("page") === "2") return Response.json({ collection: [track(20, "2026-12-01")] });
      return Response.json({
        collection: [...Array.from({ length: 19 }, (_, index) => track(index + 1, "2024-01-01")), track(1, "2024-01-01")],
        next_href: "https://api.soundcloud.com/users/123/tracks?page=2",
      });
    }));
    const result = fetchDiscoveryEligibility(artistId, env, "token", new Date("2026-12-26T12:00:00Z"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toEqual({ eligible: true, followers_count: 1000, public_track_count: 20, recent_track_date: "2026-12-01" });
  });

  it("uses an explicit release date when it differs from the upload date", async () => {
    vi.resetModules();
    const { fetchDiscoveryEligibility } = await import("../src/soundcloud");
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/tracks")) return Response.json({ collection: Array.from({ length: 20 }, (_, index) => ({ ...track(index + 1, "2024-01-01"), release_date: "2026-01-01" })) });
      return Response.json({ urn: artistId, username: "artist", permalink_url: "https://soundcloud.com/artist", followers_count: 1000 });
    }));
    const result = fetchDiscoveryEligibility(artistId, env, "token", new Date("2026-12-26T12:00:00Z"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toMatchObject({ eligible: true, recent_track_date: "2026-01-01" });
  });

  it("rechecks criteria before adding a suggestion even if it was previously eligible", async () => {
    vi.resetModules();
    const { default: worker } = await import("../src/index");
    const executed: string[] = [];
    const db = {
      prepare: (sql: string) => {
        const statement = {
          bind() { return statement; },
          first: async () => sql.includes("FROM discovery_candidates")
            ? { permalink_url: "https://soundcloud.com/artist" }
            : sql.includes("soundcloud_token_cache") ? { access_token: "token", expires_at: Date.now() + 3_600_000 } : null,
          all: async () => ({ results: [] }),
          run: async () => { executed.push(sql); return { meta: { changes: 1 } }; },
        };
        return statement;
      },
    } as unknown as D1Database;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/resolve") return new Response(null, { status: 302, headers: { Location: `https://api.soundcloud.com/users/${artistId}` } });
      return Response.json({ urn: artistId, username: "artist", permalink_url: "https://soundcloud.com/artist", followers_count: 999 });
    }));
    const runtimeEnv = { DB: sessionDatabase(db), ADMIN_PASSWORD: "test", SOUNDCLOUD_CLIENT_ID: "id", SOUNDCLOUD_CLIENT_SECRET: "secret" } as Parameters<typeof worker.fetch>[1];
    const context = {} as Parameters<typeof worker.fetch>[2];
    const login = await worker.fetch(new Request("https://tracker.test/api/admin/login", {
      method: "POST", headers: { Origin: "https://tracker.test", "Content-Type": "application/json" }, body: JSON.stringify({ password: "test" }),
    }), runtimeEnv, context);
    const cookie = login.headers.get("Set-Cookie")!.split(";")[0];
    const add = worker.fetch(new Request(`https://tracker.test/api/admin/discovery/${encodeURIComponent(artistId)}/add`, {
      method: "POST", headers: { Cookie: cookie, Origin: "https://tracker.test", "Content-Type": "application/json" },
    }), runtimeEnv, context);
    expect((await add).status).toBe(422);
    expect(executed.some((sql) => sql.includes("SET eligible = ?"))).toBe(true);
    expect(executed.some((sql) => sql.startsWith("INSERT INTO artists"))).toBe(false);
  }, 15_000);

  it("does not run the new criteria check when adding an existing suggestion", async () => {
    vi.resetModules();
    const { default: worker } = await import("../src/index");
    const executed: string[] = [];
    const db = {
      prepare: (sql: string) => {
        const statement = {
          bind() { return statement; },
          first: async () => sql.includes("FROM discovery_candidates")
            ? { permalink_url: "https://soundcloud.com/artist", criteria_exempt: 1 }
            : sql.includes("soundcloud_token_cache") ? { access_token: "token", expires_at: Date.now() + 3_600_000 } : null,
          all: async () => ({ results: [] }),
          run: async () => { executed.push(sql); return { meta: { changes: 1 } }; },
        };
        return statement;
      },
    } as unknown as D1Database;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/resolve") return new Response(null, { status: 302, headers: { Location: `https://api.soundcloud.com/users/${artistId}` } });
      return Response.json({ urn: artistId, username: "artist", permalink_url: "https://soundcloud.com/artist", followers_count: 99 });
    }));
    const runtimeEnv = { DB: sessionDatabase(db), ADMIN_PASSWORD: "test", SOUNDCLOUD_CLIENT_ID: "id", SOUNDCLOUD_CLIENT_SECRET: "secret" } as Parameters<typeof worker.fetch>[1];
    const context = {} as Parameters<typeof worker.fetch>[2];
    const login = await worker.fetch(new Request("https://tracker.test/api/admin/login", {
      method: "POST", headers: { Origin: "https://tracker.test", "Content-Type": "application/json" }, body: JSON.stringify({ password: "test" }),
    }), runtimeEnv, context);
    const cookie = login.headers.get("Set-Cookie")!.split(";")[0];
    const response = await worker.fetch(new Request(`https://tracker.test/api/admin/discovery/${encodeURIComponent(artistId)}/add`, {
      method: "POST", headers: { Cookie: cookie, Origin: "https://tracker.test", "Content-Type": "application/json" },
    }), runtimeEnv, context);
    expect(response.status).toBe(200);
    expect(executed.some((sql) => sql.includes("SET eligibility_attempted_at"))).toBe(false);
    expect(executed.some((sql) => sql.startsWith("INSERT INTO artists"))).toBe(true);
  }, 15_000);
});
