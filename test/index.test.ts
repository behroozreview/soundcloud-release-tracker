import { sessionDatabase } from "./session-database";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker, {
  getWeekStart,
  hasMoreThanMinimumFollowers,
  parseProfileInputs,
} from "../src/index";

function testRequest(input: RequestInfo | URL, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (init.method && !["GET", "HEAD", "OPTIONS"].includes(init.method.toUpperCase())) {
    if (!headers.has("Origin")) headers.set("Origin", "https://tracker.test");
    if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  }
  return new Request(input, { ...init, headers });
}


afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("hasMoreThanMinimumFollowers", () => {
  it("accepts only a reported count strictly above 100", () => {
    expect(hasMoreThanMinimumFollowers(100)).toBe(false);
    expect(hasMoreThanMinimumFollowers(101)).toBe(true);
    expect(hasMoreThanMinimumFollowers(undefined)).toBe(false);
  });
});

describe("admin authentication", () => {
  it.each([
    ["GET", "/api/admin/discovery"],
    ["POST", "/api/admin/discovery/scan"],
    ["POST", "/api/admin/discovery/assess"],
    ["POST", "/api/admin/discovery/soundcloud%3Ausers%3A123/add"],
    ["POST", "/api/admin/discovery/soundcloud%3Ausers%3A123/dismiss"],
    ["GET", "/api/admin/play-activity"],
    ["POST", "/api/admin/play-activity/dismiss"],
  ])("rejects unauthenticated %s %s", async (method, path) => {
    const response = await worker.fetch(testRequest(`https://tracker.test${path}`, { method }),
      { ADMIN_PASSWORD: "secret" } as Parameters<typeof worker.fetch>[1], {} as Parameters<typeof worker.fetch>[2]);
    expect(response.status).toBe(401);
  });
  it("fails closed when the admin password is not configured", async () => {
    const response = await worker.fetch(
      testRequest("https://tracker.test/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "anything" }),
      }),
      {} as Parameters<typeof worker.fetch>[1],
      {} as Parameters<typeof worker.fetch>[2],
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Admin password is not configured." });
  });

  it("redirects unauthenticated requests away from admin pages", async () => {
    const response = await worker.fetch(
      testRequest("https://tracker.test/admin"),
      {} as Parameters<typeof worker.fetch>[1],
      {} as Parameters<typeof worker.fetch>[2],
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("https://tracker.test/admin/login");
  });

  it("issues a secure session cookie and serves the admin page", async () => {
    const password = "a-long-test-admin-password";
    const requestedAssets: string[] = [];
    const env = {
      ADMIN_PASSWORD: password,
      DB: sessionDatabase(),
      ASSETS: {
        fetch: async (request: Request) => {
          requestedAssets.push(new URL(request.url).pathname);
          return new Response("admin asset");
        },
      },
    } as Parameters<typeof worker.fetch>[1];
    const context = {} as Parameters<typeof worker.fetch>[2];
    const login = await worker.fetch(
      testRequest("https://tracker.test/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      }),
      env,
      context,
    );
    const setCookie = login.headers.get("Set-Cookie");

    expect(login.status).toBe(200);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Strict");
    if (!setCookie) throw new Error("Admin login did not set a session cookie.");

    const adminPage = await worker.fetch(
      testRequest("https://tracker.test/admin", {
        headers: { Cookie: setCookie.split(";", 1)[0] },
      }),
      env,
      context,
    );

    expect(adminPage.status).toBe(200);
    expect(adminPage.headers.get("Cache-Control")).toBe("no-store");
    expect(await adminPage.text()).toBe("admin asset");
    expect(requestedAssets).toEqual(["/admin"]);
  });

  it("rejects an incorrect admin password", async () => {
    const response = await worker.fetch(
      testRequest("https://tracker.test/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "wrong-password" }),
      }),
      { ADMIN_PASSWORD: "a-long-test-admin-password" } as Parameters<typeof worker.fetch>[1],
      {} as Parameters<typeof worker.fetch>[2],
    );

    expect(response.status).toBe(401);
    expect(response.headers.has("Set-Cookie")).toBe(false);
  });

  it("rejects artist mutations without a valid admin session", async () => {
    const response = await worker.fetch(
      testRequest("https://tracker.test/api/artists", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profiles: ["123"] }),
      }),
      { ADMIN_PASSWORD: "a-long-test-admin-password" } as Parameters<typeof worker.fetch>[1],
      {} as Parameters<typeof worker.fetch>[2],
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Admin login required." });
  });

  it("rejects artist deletion without a valid admin session", async () => {
    const response = await worker.fetch(
      testRequest("https://tracker.test/api/artists/soundcloud%3Ausers%3A123", {
        method: "DELETE",
      }),
      { ADMIN_PASSWORD: "a-long-test-admin-password" } as Parameters<typeof worker.fetch>[1],
      {} as Parameters<typeof worker.fetch>[2],
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Admin login required." });
  });
});

describe("POST /api/artists", () => {
  it("adds a profile with 100 followers but defers fetching its releases", async () => {
    const executedStatements: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "secure.soundcloud.com") {
        return Response.json({ access_token: "test-token" });
      }
      if (url.pathname === "/users/123") {
        return Response.json({
          id: 123,
          username: "artist",
          permalink_url: "https://soundcloud.com/artist",
          followers_count: 100,
        });
      }
      throw new Error(`Unexpected SoundCloud request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const password = "a-long-test-admin-password";
    const env = {
      DB: sessionDatabase({
        prepare: (sql: string) => {
          const statement = {
            bind: () => statement,
            first: async () => null,
            run: async () => {
              executedStatements.push(sql);
              return { meta: { changes: 1 } };
            },
          };
          return statement;
        },
      }),
      ADMIN_PASSWORD: password,
      SOUNDCLOUD_CLIENT_ID: "client-id",
      SOUNDCLOUD_CLIENT_SECRET: "client-secret",
    } as Parameters<typeof worker.fetch>[1];
    const context = {} as Parameters<typeof worker.fetch>[2];
    const login = await worker.fetch(
      testRequest("https://tracker.test/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      }),
      env,
      context,
    );
    const setCookie = login.headers.get("Set-Cookie");
    if (!setCookie) throw new Error("Admin login did not set a session cookie.");

    const response = await worker.fetch(
      testRequest("https://tracker.test/api/artists", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: setCookie.split(";", 1)[0],
        },
        body: JSON.stringify({ profiles: ["123"] }),
      }),
      env,
      context,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      results: [
        {
          success: true,
          releases_found: 0,
          release_sync_deferred: true,
          artist: { username: "artist", followers_count: 100 },
        },
      ],
    });
    expect(executedStatements.some((sql) => sql.includes("INSERT INTO artists"))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("GET /api/releases", () => {
  it("returns only the requested release's play history in date order", async () => {
    let boundId: unknown;
    let query = "";
    const snapshots = [{ snapshot_day: "2026-12-27", playback_count: 12, collected_at: "2026-12-27T09:00:00Z" }];
    const db = { prepare: (sql: string) => {
      query = sql;
      return { bind: (id: string) => { boundId = id; return { all: async () => ({ results: snapshots }) }; } };
    } } as unknown as D1Database;
    const response = await worker.fetch(testRequest("https://tracker.test/api/releases/track%3Asoundcloud%3Atracks%3A1/play-history"), { DB: db } as Parameters<typeof worker.fetch>[1], {} as Parameters<typeof worker.fetch>[2]);
    expect(response.status).toBe(200);
    expect(boundId).toBe("track:soundcloud:tracks:1");
    expect(query).toContain("ORDER BY snapshot_day ASC");
    expect(query).toContain("sample_type");
    expect(await response.json()).toEqual({ snapshots });
  });

  it.each([
    ["2024-02", "2024-02-01", "2024-03-01"],
    ["2026-12", "2026-12-01", "2027-01-01"],
  ])("queries the complete calendar month %s", async (month, start, end) => {
    let bounds: unknown[] = [];
    const db = { prepare: () => ({ bind: (...values: unknown[]) => { bounds = values; return { all: async () => ({ results: [] }) }; } }) } as unknown as D1Database;
    const response = await worker.fetch(testRequest(`https://tracker.test/api/releases?month=${month}`), { DB: db } as Parameters<typeof worker.fetch>[1], {} as Parameters<typeof worker.fetch>[2]);
    expect(response.status).toBe(200);
    expect(bounds).toEqual([start, end]);
    expect(await response.json()).toEqual({ month_start: start, releases: [] });
  });

  it.each(["2026-13", "2026-00", "2026-2", "0000-01", "9999-12"])("rejects invalid month %s", async (month) => {
    const response = await worker.fetch(testRequest(`https://tracker.test/api/releases?month=${month}`), {} as Parameters<typeof worker.fetch>[1], {} as Parameters<typeof worker.fetch>[2]);
    expect(response.status).toBe(400);
  });

  it("returns collection track details alongside the album card", async () => {
    const album = {
      id: "playlist:soundcloud:playlists:5",
      artist_id: "soundcloud:users:42",
      release_type: "album",
      collection_type: "ep",
      title: "Barkhaste Az Goor",
      permalink_url: "https://soundcloud.com/artist/sets/barkhaste-az-goor",
      artwork_url: null,
      release_date: "2026-12-23",
      playback_count: 21,
      track_count: 2,
      artist_name: "Artist",
      artist_url: "https://soundcloud.com/artist",
    };
    const db = {
      prepare: (sql: string) => ({
        bind: () => ({
          all: async () => ({
            results: sql.includes("FROM release_tracks")
              ? [
                  {
                    release_id: album.id,
                    track_id: "soundcloud:tracks:1",
                    title: "First track",
                    permalink_url: "https://soundcloud.com/artist/first-track",
                    playback_count: 12,
                    position: 0,
                  },
                  {
                    release_id: album.id,
                    track_id: "soundcloud:tracks:2",
                    title: "Second track",
                    permalink_url: "https://soundcloud.com/artist/second-track",
                    playback_count: 9,
                    position: 1,
                  },
                ]
              : [album],
          }),
        }),
      }),
    } as unknown as Parameters<typeof worker.fetch>[1]["DB"];

    const response = await worker.fetch(
      testRequest("https://tracker.test/api/releases?week=2026-12-21"),
      { DB: db } as Parameters<typeof worker.fetch>[1],
      {} as Parameters<typeof worker.fetch>[2],
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      week_start: "2026-12-21",
      releases: [{ ...album, tracks: expect.arrayContaining([
        expect.objectContaining({ title: "First track", playback_count: 12 }),
        expect.objectContaining({ title: "Second track", playback_count: 9 }),
      ]) }],
    });
  });
});

describe("GET /api/leaderboard", () => {
  it("returns individual song rows, limits results to 30, and filters by release year", async () => {
    const queries: Array<{ sql: string; bindings: unknown[] }> = [];
    const state = new Map<string, string>();
    const songRows = Array.from({ length: 35 }, (_, index) => ({
      id: `track-${index}`,
      artist_id: "artist-1",
      title: `Song ${index}`,
      permalink_url: `https://soundcloud.com/artist/song-${index}`,
      artwork_url: null,
      release_date: "2024-06-01",
      playback_count: 1000 - index,
      artist_name: "Artist",
      artist_url: "https://soundcloud.com/artist",
    }));
    const db = {
      prepare: (sql: string) => {
        const statement = {
          bindings: [] as unknown[],
          bind(...values: unknown[]) {
            statement.bindings = values;
            return statement;
          },
          first: async () => {
            if (sql.includes("RETURNING value")) {
              const [key, value] = statement.bindings.map(String);
              if (state.has(key)) return null;
              state.set(key, value);
              return { value };
            }
            if (sql.includes("SELECT value FROM sync_state WHERE key = ?")) {
              const value = state.get(String(statement.bindings[0]));
              return value === undefined ? null : { value };
            }
            return { value: "2026-12-24T00:00:00.000Z" };
          },
          run: async () => {
            const [key, value] = statement.bindings.map(String);
            if (sql.startsWith("INSERT INTO sync_state")) state.set(key, value);
            if (sql.startsWith("DELETE FROM sync_state") && state.get(key) === value) state.delete(key);
            return { meta: { changes: 1 } };
          },
          all: async () => {
            queries.push({ sql, bindings: statement.bindings });
            if (sql.includes("WITH RECURSIVE years")) {
              return { results: [{ year: "2107" }, { year: "2024" }, { year: "2023" }, { year: "1392" }, { year: "oops" }] };
            }
            return { results: sql.includes("LIMIT 30") ? songRows.slice(0, 30) : songRows };
          },
        };
        return statement;
      },
    } as unknown as Parameters<typeof worker.fetch>[1]["DB"];

    const response = await worker.fetch(
      testRequest("https://tracker.test/api/leaderboard?year=2024"),
      { DB: db } as Parameters<typeof worker.fetch>[1],
      {} as Parameters<typeof worker.fetch>[2],
    );
    const data = await response.json() as {
      year: string;
      years: string[];
      songs: typeof songRows;
    };

    expect(response.status).toBe(200);
    expect(data.year).toBe("2024");
    expect(data.years).toEqual(["2024", "2023"]);
    expect(data.songs).toHaveLength(30);
    expect(data.songs[0].playback_count).toBe(1000);
    expect(queries[1].bindings).toEqual(["2024", "2024-01-01", "2025-01-01"]);
    expect(queries[1].sql).toContain("FROM canonical_songs s");
    expect(queries[1].sql).toContain("LIMIT 30");
    expect(queries[1].sql).not.toContain("SUM(");
    const cachedResponse = await worker.fetch(testRequest("https://tracker.test/api/leaderboard?year=2024"), { DB: db } as Parameters<typeof worker.fetch>[1], {} as Parameters<typeof worker.fetch>[2]);
    expect(await cachedResponse.json()).toEqual(data);
    expect(queries).toHaveLength(2);
    const emptyResponse = await worker.fetch(testRequest("https://tracker.test/api/leaderboard?year=1900"), { DB: db } as Parameters<typeof worker.fetch>[1], {} as Parameters<typeof worker.fetch>[2]);
    expect(await emptyResponse.json()).toEqual(expect.objectContaining({ songs: [], year: "1900" }));
    expect(queries).toHaveLength(2);
  });

  it("rejects malformed and future years", async () => {
    for (const year of ["20xx", "1392", "2999"]) {
      const response = await worker.fetch(
        testRequest(`https://tracker.test/api/leaderboard?year=${year}`),
        {} as Parameters<typeof worker.fetch>[1],
        {} as Parameters<typeof worker.fetch>[2],
      );
      expect(response.status).toBe(400);
    }
  });
});

describe("leaderboard availability", () => {
  it("hides the navigation until the first historical scan completes", async () => {
    const db = {
      prepare: () => ({
        first: async () => null,
      }),
    } as unknown as Parameters<typeof worker.fetch>[1]["DB"];
    const response = await worker.fetch(
      testRequest("https://tracker.test/api/leaderboard/status"),
      { DB: db } as Parameters<typeof worker.fetch>[1],
      {} as Parameters<typeof worker.fetch>[2],
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ready: false });
  });

  it("redirects direct leaderboard page requests until the initial scan completes", async () => {
    const db = {
      prepare: () => ({
        first: async () => null,
      }),
    } as unknown as Parameters<typeof worker.fetch>[1]["DB"];
    for (const path of ["/leaderboard", "/leaderboard/", "/leaderboard.html", "/stats", "/stats/", "/stats.html"]) {
      const response = await worker.fetch(
        testRequest(`https://tracker.test${path}?year=2025`),
        { DB: db } as Parameters<typeof worker.fetch>[1],
        {} as Parameters<typeof worker.fetch>[2],
      );
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe("https://tracker.test/");
    }
  });

  it("serves the statistics page after the initial scan completes", async () => {
    const requestedAssets: string[] = [];
    const db = {
      prepare: () => ({
        first: async () => ({ value: "2026-12-24T00:00:00.000Z" }),
      }),
    } as unknown as Parameters<typeof worker.fetch>[1]["DB"];
    const response = await worker.fetch(
      testRequest("https://tracker.test/stats.html"),
      {
        DB: db,
        ASSETS: {
          fetch: async (request: Request) => {
            requestedAssets.push(new URL(request.url).pathname);
            return new Response("leaderboard page");
          },
        },
      } as Parameters<typeof worker.fetch>[1],
      {} as Parameters<typeof worker.fetch>[2],
    );

    expect(response.status).toBe(200);
    expect(requestedAssets).toEqual(["/stats.html"]);
  });

  it("redirects old leaderboard links to statistics and preserves the year", async () => {
    const db = { prepare: () => ({ first: async () => ({ value: "2026-12-24T00:00:00.000Z" }) }) } as unknown as Parameters<typeof worker.fetch>[1]["DB"];
    const response = await worker.fetch(testRequest("https://tracker.test/leaderboard.html?year=2025"), { DB: db } as Parameters<typeof worker.fetch>[1], {} as Parameters<typeof worker.fetch>[2]);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("https://tracker.test/stats?year=2025");
  });

  it("does not return partial leaderboard data while the initial scan is incomplete", async () => {
    const db = {
      prepare: () => ({
        first: async () => null,
      }),
    } as unknown as Parameters<typeof worker.fetch>[1]["DB"];
    const response = await worker.fetch(
      testRequest("https://tracker.test/api/leaderboard"),
      { DB: db } as Parameters<typeof worker.fetch>[1],
      {} as Parameters<typeof worker.fetch>[2],
    );

    expect(response.status).toBe(503);
  });
});

describe("scheduled artist sync", () => {
  it.each([
    ["recent", "profile404", true],
    ["historical", "profile404", true],
    ["recent", "profile503", false],
    ["historical", "profile503", false],
    ["recent", "tracks404", false],
    ["historical", "tracks404", false],
    ["recent", "renamed", false],
    ["historical", "renamed", false],
  ])("%s scan handles %s without deleting unrelated profiles", async (scan, scenario, shouldDelete) => {
    vi.resetModules();
    const { default: freshWorker } = await import("../src/index");
    vi.useFakeTimers();
    const artist = {
      id: scenario === "renamed" ? "soundcloud:users:123" : "csv:missing",
      name: "Artist", username: "artist", permalink_url: "https://soundcloud.com/old-name", avatar_url: null,
    };
    const state = new Map<string, string>([["historical_scan_completed_at", "previous-cycle"]]);
    let deleted = 0;
    let updated = 0;
    const db = {
      prepare: (sql: string) => {
        const statement = {
          bindings: [] as unknown[],
          bind(...values: unknown[]) { statement.bindings = values; return statement; },
          first: async () => {
            if (sql.includes("COUNT(*)")) return { count: 1 };
            if (sql.includes("soundcloud_token_cache")) return { access_token: "token", expires_at: Date.now() + 3_600_000 };
            const key = sql.match(/key = '([^']+)'/)?.[1];
            return key && state.has(key) ? { value: state.get(key) } : null;
          },
          all: async () => {
            if (sql.includes("FROM sync_state")) return { results: [...state].map(([key, value]) => ({ key, value })) };
            if (sql.includes("FROM artists")) return { results: [artist] };
            return { results: [] };
          },
          run: async () => {
            if (sql.startsWith("DELETE FROM artists")) deleted++;
            if (sql.startsWith("UPDATE artists SET")) updated++;
            if (sql.includes("INSERT INTO sync_state")) {
              const key = sql.match(/VALUES \('([^']+)'/)?.[1];
              const literal = sql.match(/VALUES \('[^']+', '([^']*)'\)/)?.[1];
              if (key) state.set(key, String(statement.bindings[0] ?? literal ?? ""));
            }
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
      batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        return results;
      },
    } as unknown as Parameters<typeof worker.scheduled>[1]["DB"];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/resolve") {
        if (scenario === "profile404" || scenario === "renamed") return new Response(null, { status: 404 });
        if (scenario === "profile503") return new Response(null, { status: 503 });
        return new Response(null, { status: 302, headers: { Location: "https://api.soundcloud.com/users/123" } });
      }
      if (url.pathname.endsWith("/tracks")) return new Response(null, { status: 404 });
      if (url.pathname.endsWith("/playlists")) return Response.json({ collection: [] });
      return Response.json({ id: 123, username: "artist", permalink_url: "https://soundcloud.com/new-name", followers_count: scenario === "renamed" ? 100 : 101 });
    }));
    const env = { DB: db, SOUNDCLOUD_CLIENT_ID: "id", SOUNDCLOUD_CLIENT_SECRET: "secret" } as Parameters<typeof worker.scheduled>[1];
    const controller = { cron: scan === "historical" ? "15,45 * * * *" : "*/6 * * * *" } as ScheduledController;
    const run = freshWorker.scheduled(controller, env, {} as Parameters<typeof worker.scheduled>[2]);
    await vi.advanceTimersByTimeAsync(60_000);
    await run;
    expect(deleted).toBe(shouldDelete ? 1 : 0);
    expect(updated).toBe(scenario === "renamed" ? 1 : 0);
    if (scan === "historical" && shouldDelete) expect(state.get("historical_scan_active")).toBe("0");
  });

  it("restarts the initial catalog scan once, processes five artists per run, and stops when complete", async () => {
    vi.resetModules();
    const { default: freshWorker } = await import("../src/index");
    vi.useFakeTimers();
    const state = new Map<string, string>([
      ["historical_scan_cursor", "d"], ["historical_scan_active", "1"],
      ["historical_scan_next_at", "2099-01-01T00:00:00.000Z"],
    ]);
    const artists = "abcdef".split("").map((id) => ({
      id, name: id, username: id, permalink_url: `https://soundcloud.com/${id}`, avatar_url: null,
    }));
    let lease: string | null = null;
    const resolved: string[] = [];
    const db = {
      prepare: (sql: string) => {
        const statement = {
          bindings: [] as unknown[],
          bind(...values: unknown[]) { statement.bindings = values; return statement; },
          first: async () => {
            if (sql.includes("COUNT(*)")) return { count: 0 };
            const key = sql.match(/key = '([^']+)'/)?.[1];
            return key && state.has(key) ? { value: state.get(key) } : null;
          },
          all: async () => {
            if (sql.includes("FROM sync_state")) return { results: [...state].map(([key, value]) => ({ key, value })) };
            if (sql.includes("FROM artists") && sql.includes("LIMIT 2")) {
              return { results: artists.filter((artist) => artist.id > String(statement.bindings[0])).slice(0, 2) };
            }
            return { results: [] };
          },
          run: async () => {
            if (sql.startsWith("INSERT INTO historical_scan_lease")) {
              if (lease) return { meta: { changes: 0 } };
              lease = String(statement.bindings[0]);
            } else if (sql.startsWith("DELETE FROM historical_scan_lease")) {
              if (lease === statement.bindings[0]) lease = null;
            } else if (sql.startsWith("DELETE FROM sync_state")) {
              for (const key of ["historical_scan_cursor", "historical_scan_active", "historical_scan_next_at"]) state.delete(key);
            } else if (sql.includes("INSERT INTO sync_state")) {
              const key = sql.match(/VALUES \('([^']+)'/)?.[1];
              const literal = sql.match(/VALUES \('[^']+', '([^']*)'\)/)?.[1];
              if (key) state.set(key, String(statement.bindings[0] ?? literal ?? ""));
            }
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
      batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
        for (const statement of statements) await statement.run();
        return [];
      },
    } as unknown as Parameters<typeof worker.scheduled>[1]["DB"];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "secure.soundcloud.com") return Response.json({ access_token: "token" });
      if (url.pathname === "/resolve") {
        const id = new URL(url.searchParams.get("url")!).pathname.slice(1);
        resolved.push(id);
        return new Response(null, { status: 302, headers: { Location: `https://api.soundcloud.com/users/${id}` } });
      }
      return Response.json({ id: 1, username: "artist", permalink_url: "https://soundcloud.com/artist", followers_count: 100 });
    }));
    const env = { DB: db, SOUNDCLOUD_CLIENT_ID: "id", SOUNDCLOUD_CLIENT_SECRET: "secret" } as Parameters<typeof worker.scheduled>[1];
    const controller = { cron: "1-59/6 * * * *" } as ScheduledController;
    const context = {} as Parameters<typeof worker.scheduled>[2];
    let run = freshWorker.scheduled(controller, env, context);
    await vi.advanceTimersByTimeAsync(60_000);
    await run;
    expect(resolved).toEqual(["a", "b", "c", "d", "e"]);
    expect(state.get("historical_scan_cursor")).toBe("e");
    expect(state.has("historical_scan_completed_at")).toBe(false);
    run = freshWorker.scheduled(controller, env, context);
    await vi.advanceTimersByTimeAsync(60_000);
    await run;
    expect(resolved).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(state.has("historical_scan_completed_at")).toBe(true);
    await freshWorker.scheduled(controller, env, context);
    expect(resolved).toHaveLength(6);
    expect(lease).toBeNull();
  });

  it("claims a notification before sending so overlapping runs cannot send it twice", async () => {
    let claim: string | null = null;
    let sent = false;
    let started!: () => void;
    let finish!: () => void;
    const sendStarted = new Promise<void>((resolve) => { started = resolve; });
    const sendFinished = new Promise<void>((resolve) => { finish = resolve; });
    const db = {
      prepare: (sql: string) => {
        const statement = {
          bindings: [] as unknown[],
          bind(...values: unknown[]) { statement.bindings = values; return statement; },
          first: async () => sql.includes("COUNT(*)") ? { count: 0 } : null,
          all: async () => ({ results: sql.includes("FROM release_notifications")
            ? [{ release_id: "release-1", message_text: "A release" }] : [] }),
          run: async () => {
            if (sql.includes("SET claim_token = ?, claimed_at = ?")) {
              if (claim || sent) return { meta: { changes: 0 } };
              claim = String(statement.bindings[0]);
            }
            if (sql.includes("SET sent_at = ?")) {
              expect(statement.bindings[2]).toBe(claim);
              sent = true;
            }
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
    } as unknown as Parameters<typeof worker.scheduled>[1]["DB"];
    const fetchMock = vi.fn(async () => {
      started();
      await sendFinished;
      return Response.json({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const env = { DB: db, TELEGRAM_BOT_TOKEN: "token", TELEGRAM_CHANNEL_ID: "channel" } as Parameters<typeof worker.scheduled>[1];
    const controller = {} as ScheduledController;
    const context = {} as Parameters<typeof worker.scheduled>[2];
    const first = worker.scheduled(controller, env, context);
    await sendStarted;
    await worker.scheduled(controller, env, context);
    finish();
    await first;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent).toBe(true);
  });

  it("retries a failed catalog refresh before marking the scan complete", async () => {
    const artist = {
      id: "soundcloud:users:123",
      name: "artist",
      username: "artist",
      permalink_url: "https://soundcloud.com/artist",
      avatar_url: null,
      added_at: "2026-01-01",
    };
    const state = new Map<string, string>();
    const requestedUrls: URL[] = [];
    const deletedReleases: unknown[][] = [];
    const historySnapshots: unknown[][] = [];
    let failResolve = true;
    const db = {
      prepare: (sql: string) => {
        const statement = {
          bindings: [] as unknown[],
          bind(...values: unknown[]) {
            statement.bindings = values;
            return statement;
          },
          first: async () => {
            if (sql.includes("historical_scan_completed_at")) return { value: "previous-cycle" };
            if (sql.includes("soundcloud_token_cache")) {
              return { access_token: "test-token", expires_at: Date.now() + 3_600_000 };
            }
            return null;
          },
          all: async () => {
            if (sql.includes("FROM sync_state")) {
              return { results: [...state].map(([key, value]) => ({ key, value })) };
            }
            if (sql.includes("FROM artists")) return { results: [artist] };
            if (sql.includes("FROM releases")) {
              return { results: [{ id: "track:removed", last_synced_at: "2026-01-01" }] };
            }
            return { results: [] };
          },
          run: async () => {
            if (sql.startsWith("INSERT OR IGNORE INTO release_play_snapshots")) historySnapshots.push(statement.bindings);
            if (sql.startsWith("DELETE FROM releases WHERE id = ?")) {
              deletedReleases.push(statement.bindings);
            }
            if (sql.includes("INSERT INTO sync_state")) {
              const key = sql.match(/VALUES \('([^']+)'/)?.[1];
              if (key) {
                const literalValue = sql.match(/VALUES \('[^']+', '([^']*)'\)/)?.[1];
                state.set(key, String(statement.bindings[0] ?? literalValue ?? ""));
              }
            }
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
      batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
        await Promise.all(statements.map((statement) => statement.run()));
        return [];
      },
    } as unknown as Parameters<typeof worker.scheduled>[1]["DB"];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      requestedUrls.push(url);
      if (url.pathname === "/resolve") {
        expect(init?.redirect).toBe("manual");
        if (failResolve) return new Response(null, { status: 503 });
        return new Response(null, {
          status: 302,
          headers: { Location: "https://api.soundcloud.com/users/123" },
        });
      }
      if (url.pathname === "/users/123") {
        return Response.json({
          id: 123,
          username: "artist",
          permalink_url: artist.permalink_url,
          followers_count: 101,
        });
      }
      if (url.pathname === "/users/123/tracks") {
        return Response.json({ collection: [
          { urn: "soundcloud:tracks:old", title: "Older", permalink_url: "https://soundcloud.com/artist/older", created_at: new Date(Date.now() - 400 * 86_400_000).toISOString(), playback_count: 100 },
          { urn: "soundcloud:tracks:recent", title: "Recent", permalink_url: "https://soundcloud.com/artist/recent", created_at: new Date(Date.now() - 10 * 86_400_000).toISOString(), playback_count: 10 },
          { urn: "soundcloud:tracks:ancient", title: "Ancient", permalink_url: "https://soundcloud.com/artist/ancient", created_at: new Date(Date.now() - 4000 * 86_400_000).toISOString(), playback_count: 500 },
        ] });
      }
      if (url.pathname === "/users/123/playlists") {
        return Response.json({ collection: [] });
      }
      throw new Error(`Unexpected SoundCloud request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const env = {
      DB: db,
      SOUNDCLOUD_CLIENT_ID: "client-id",
      SOUNDCLOUD_CLIENT_SECRET: "client-secret",
    } as Parameters<typeof worker.scheduled>[1];
    const context = {} as Parameters<typeof worker.scheduled>[2];

    await worker.scheduled(
      { cron: "15,45 * * * *" } as ScheduledController,
      env,
      context,
    );
    expect(state.get("historical_scan_active")).toBe("1");
    expect(state.get("historical_scan_completed_at")).toBeUndefined();
    expect(state.get("historical_scan_cursor")).toBeUndefined();
    expect(deletedReleases).toEqual([]);
    failResolve = false;
    await worker.scheduled(
      { cron: "15,45 * * * *" } as ScheduledController,
      env,
      context,
    );
    const historicalRequests = requestedUrls.length;
    await worker.scheduled(
      { cron: "15,45 * * * *" } as ScheduledController,
      env,
      context,
    );

    expect(historicalRequests).toBeGreaterThan(0);
    expect(requestedUrls).toHaveLength(historicalRequests);
    expect(state.get("historical_scan_active")).toBe("0");
    expect(state.get("historical_scan_next_at")).toBeDefined();
    expect(state.get("historical_scan_completed_at")).toBeDefined();
    expect(historySnapshots).toHaveLength(1);
    expect(historySnapshots[0][0]).toBe("track:soundcloud:tracks:old");
    expect(historySnapshots[0][2]).toBe(100);
    expect(deletedReleases).toEqual([["track:removed", artist.id, "2026-01-01"]]);
  }, 15_000);

  it("prunes and skips artists at 100 followers, then resumes above 100", async () => {
    const artistId = "soundcloud:users:123";
    const artist = {
      id: artistId,
      name: "artist",
      username: "artist",
      permalink_url: "https://soundcloud.com/artist",
      avatar_url: null,
      added_at: "2026-01-01",
    };
    const deletedReleasesFor: unknown[][] = [];
    const statements: string[] = [];
    let followerCount = 100;
    const db = {
      prepare: (sql: string) => {
        statements.push(sql);
        let bindings: unknown[] = [];
        const statement = {
          bind: (...values: unknown[]) => {
            bindings = values;
            return statement;
          },
          first: async () => {
            if (sql.includes("artist_sync_cursor")) return { value: "" };
            if (sql.includes("COUNT(*)")) return { count: 1 };
            if (sql.includes("soundcloud_token_cache")) {
              return { access_token: "test-token", expires_at: Date.now() + 3_600_000 };
            }
            return null;
          },
          all: async () => ({
            results: sql.includes("FROM release_notifications") ? [] : [artist],
          }),
          run: async () => {
            if (sql.startsWith("DELETE FROM releases")) deletedReleasesFor.push(bindings);
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/resolve") {
        expect(init?.redirect).toBe("manual");
        return new Response(null, {
          status: 302,
          headers: { Location: "https://api.soundcloud.com/users/123" },
        });
      }
      if (url.pathname === "/users/123") {
        return Response.json({
          id: 123,
          username: "artist",
          permalink_url: "https://soundcloud.com/artist",
          followers_count: followerCount,
        });
      }
      if (url.pathname === "/users/123/tracks" || url.pathname === "/users/123/playlists") {
        return Response.json({ collection: [] });
      }
      throw new Error(`Unexpected SoundCloud request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const env = {
      DB: db,
      SOUNDCLOUD_CLIENT_ID: "client-id",
      SOUNDCLOUD_CLIENT_SECRET: "client-secret",
    } as Parameters<typeof worker.scheduled>[1];
    const controller = {} as ScheduledController;
    const context = {} as Parameters<typeof worker.scheduled>[2];
    await worker.scheduled(controller, env, context);
    followerCount = 101;
    await worker.scheduled(controller, env, context);

    const requestedPaths = fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname);
    expect(deletedReleasesFor.filter((bindings) => bindings.length === 1)).toEqual([[artistId]]);
    expect(requestedPaths.filter((path) => path === "/users/123/tracks")).toHaveLength(1);
    expect(requestedPaths.filter((path) => path === "/users/123/playlists")).toHaveLength(1);
    expect(statements.some((sql) => sql.startsWith("INSERT INTO sync_state"))).toBe(true);
  }, 15_000);

  it("announces previously saved releases when they become eligible and does not repeat them", async () => {
    const artist = {
      id: "soundcloud:users:123",
      name: "Artist Name",
      username: "artist",
      permalink_url: "https://soundcloud.com/artist",
      avatar_url: null,
      added_at: "2026-01-01",
    };
    const releaseId = "playlist:soundcloud:playlists:55";
    const releaseIds = new Set<string>([releaseId]);
    const initialTime = Date.now();
    const tomorrow = new Date(initialTime + 24 * 60 * 60 * 1000).toISOString();
    const notifications = new Map<string, { message: string; sent: boolean }>();
    const snapshots = new Map<string, unknown[]>();
    const notificationQueryBindings: unknown[][] = [];
    let cursor = "";
    const execute = (sql: string, bindings: unknown[]) => {
      if (sql.startsWith("INSERT INTO releases")) releaseIds.add(String(bindings[0]));
      if (sql.startsWith("INSERT OR IGNORE INTO release_play_snapshots")) {
        const key = `${bindings[0]}:${bindings[1]}`;
        if (!snapshots.has(key)) snapshots.set(key, bindings);
      }
      if (sql.startsWith("INSERT OR IGNORE INTO release_notifications")) {
        const id = String(bindings[0]);
        if (!notifications.has(id)) {
          notifications.set(id, { message: String(bindings[1]), sent: false });
        }
      }
      if (sql.startsWith("INSERT INTO sync_state")) cursor = String(bindings[0]);
      if (sql.startsWith("UPDATE release_notifications SET sent_at")) {
        const notification = notifications.get(String(bindings[1]));
        if (notification) notification.sent = true;
      }
    };
    const db = {
      prepare: (sql: string) => {
        const statement = {
          sql,
          bindings: [] as unknown[],
          bind(...values: unknown[]) {
            statement.bindings = values;
            return statement;
          },
          first: async () => {
            if (sql.includes("artist_sync_cursor")) return { value: cursor };
            if (sql.includes("COUNT(*)")) return { count: 1 };
            if (sql.includes("soundcloud_token_cache")) {
              return { access_token: "test-token", expires_at: Date.now() + 3_600_000 };
            }
            return null;
          },
          all: async () => {
            if (sql.includes("FROM artists")) return { results: [artist] };
            if (sql.includes("FROM releases WHERE id IN")) {
              return { results: [...releaseIds].map((id) => ({ id })) };
            }
            if (sql.includes("FROM release_notifications")) {
              notificationQueryBindings.push(statement.bindings);
              return {
                results: [...notifications.entries()]
                  .filter(([, notification]) => !notification.sent)
                  .map(([release_id, notification]) => ({
                    release_id,
                    message_text: notification.message,
                  })),
              };
            }
            return { results: [] };
          },
          run: async () => {
            execute(sql, statement.bindings);
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
      batch: async (statements: { sql: string; bindings: unknown[] }[]) => {
        for (const statement of statements) execute(statement.sql, statement.bindings);
        return [];
      },
    } as unknown as Parameters<typeof worker.scheduled>[1]["DB"];

    const telegramMessages: Array<{ chat_id: string; text: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === "api.telegram.org") {
        telegramMessages.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true, result: { message_id: telegramMessages.length } });
      }
      if (url.pathname === "/resolve") {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://api.soundcloud.com/users/123" },
        });
      }
      if (url.pathname === "/users/123") {
        return Response.json({
          id: 123,
          username: "artist",
          permalink_url: artist.permalink_url,
          followers_count: 101,
        });
      }
      const track = {
        urn: "soundcloud:tracks:9",
        title: "First song",
        permalink_url: "https://soundcloud.com/artist/first-song",
        description: "Track details from SoundCloud.",
        playback_count: 17,
        created_at: new Date().toISOString(),
      };
      if (url.pathname === "/users/123/tracks") {
        return Response.json({
          collection: [
            track,
            {
              urn: "soundcloud:tracks:11",
              title: "Future song",
              permalink_url: "https://soundcloud.com/artist/future-song",
              created_at: tomorrow,
            },
            {
              urn: "soundcloud:tracks:10",
              title: "Old song",
              permalink_url: "https://soundcloud.com/artist/old-song",
              description: "A back-catalog track.",
              playback_count: 99,
              created_at: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString(),
            },
            {
              urn: "soundcloud:tracks:27",
              title: "Day 28 song",
              permalink_url: "https://soundcloud.com/artist/day-28",
              playback_count: 27,
              created_at: new Date(initialTime - 27 * 24 * 60 * 60 * 1000).toISOString(),
            },
            {
              urn: "soundcloud:tracks:28",
              title: "Day 29 song",
              permalink_url: "https://soundcloud.com/artist/day-29",
              playback_count: 28,
              created_at: new Date(initialTime - 28 * 24 * 60 * 60 * 1000).toISOString(),
            },
          ],
        });
      }
      if (url.pathname === "/users/123/playlists") {
        return Response.json({
          collection: [
            {
              urn: "soundcloud:playlists:55",
              title: "New EP",
              permalink_url: "https://soundcloud.com/artist/sets/new-ep?utm_medium=api&utm_campaign=social_sharing&utm_source=id_123&ref=share",
              description: "EP description from SoundCloud.",
              playlist_type: "ep",
              created_at: new Date().toISOString(),
              track_count: 1,
              tracks: [track],
            },
          ],
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const env = {
      DB: db,
      SOUNDCLOUD_CLIENT_ID: "client-id",
      SOUNDCLOUD_CLIENT_SECRET: "client-secret",
      TELEGRAM_BOT_TOKEN: "test-bot-token",
      TELEGRAM_CHANNEL_ID: "@music-channel",
    } as Parameters<typeof worker.scheduled>[1];
    const controller = {} as ScheduledController;
    const context = {} as Parameters<typeof worker.scheduled>[2];

    await worker.scheduled(controller, env, context);
    expect(telegramMessages).toHaveLength(1);
    expect(releaseIds.has("track:soundcloud:tracks:11")).toBe(true);
    const initialDay = new Date(initialTime).toISOString().slice(0, 10);
    expect(snapshots.has(`track:soundcloud:tracks:27:${initialDay}`)).toBe(true);
    expect(snapshots.has(`track:soundcloud:tracks:28:${initialDay}`)).toBe(false);
    expect(snapshots.has(`track:soundcloud:tracks:11:${initialDay}`)).toBe(false);
    vi.setSystemTime(initialTime + 24 * 60 * 60 * 1000);
    await worker.scheduled(controller, env, context);

    expect(releaseIds.has(releaseId)).toBe(true);
    expect(releaseIds.has("track:soundcloud:tracks:10")).toBe(true);
    expect(notifications.size).toBe(2);
    const today = new Date().toISOString().slice(0, 10);
    expect(snapshots.has(`${releaseId}:${initialDay}`)).toBe(true);
    expect(snapshots.has(`${releaseId}:${today}`)).toBe(true);
    expect(snapshots.has(`track:soundcloud:tracks:27:${today}`)).toBe(false);
    expect(snapshots.has(`track:soundcloud:tracks:11:${today}`)).toBe(true);
    const cutoff = new Date(`${today}T00:00:00.000Z`);
    cutoff.setUTCDate(cutoff.getUTCDate() - 6);
    const previousDay = new Date(initialTime).toISOString().slice(0, 10);
    const previousCutoff = new Date(`${previousDay}T00:00:00.000Z`);
    previousCutoff.setUTCDate(previousCutoff.getUTCDate() - 6);
    expect(notificationQueryBindings).toEqual([
      [previousCutoff.toISOString().slice(0, 10), previousDay, expect.any(String)],
      [cutoff.toISOString().slice(0, 10), today, expect.any(String)],
    ]);
    expect(telegramMessages).toEqual([
      {
        chat_id: "@music-channel",
        text: `artist - New EP\nhttps://soundcloud.com/artist/sets/new-ep?ref=share\n\nRelease date: ${previousDay}\nWeekly chart: https://radar.behrooz.review/`,
        disable_web_page_preview: false,
      },
      {
        chat_id: "@music-channel",
        text: `artist - Future song\nhttps://soundcloud.com/artist/future-song\n\nRelease date: ${today}\nWeekly chart: https://radar.behrooz.review/`,
        disable_web_page_preview: false,
      },
    ]);
  }, 20_000);
});

describe("getWeekStart", () => {
  it("returns the Monday for dates throughout a week", () => {
    expect(getWeekStart("2026-12-22")).toBe("2026-12-21");
    expect(getWeekStart("2026-12-27")).toBe("2026-12-21");
    expect(getWeekStart("2026-12-21")).toBe("2026-12-21");
  });

  describe("parseProfileInputs", () => {
    it("trims entries and ignores duplicates and blank lines", () => {
      expect(parseProfileInputs(["  artist-one  ", "", "artist-one", "123"])).toEqual([
        "artist-one",
        "123",
      ]);
    });

    it("rejects empty or oversized batches", () => {
      expect(() => parseProfileInputs(["", "  "])).toThrow("Enter at least one");
      expect(() => parseProfileInputs(Array.from({ length: 8 }, (_, index) => String(index)))).toThrow(
        "between 1 and 7",
      );
    });

    it("rejects non-string and overlong entries", () => {
      expect(() => parseProfileInputs([42])).toThrow("under 2048 characters");
      expect(() => parseProfileInputs(["x".repeat(2049)])).toThrow("under 2048 characters");
    });
  });

  it("uses the current week when no date is provided", () => {
    expect(getWeekStart(null)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("rejects invalid dates", () => {
    expect(() => getWeekStart("not-a-date")).toThrow("Choose a valid week.");
  });
});

describe("GET /api/statistics/release-counts", () => {
  it("counts releases by year or month and reuses the seven-day statistics cache", async () => {
    const state = new Map<string, string>();
    const queries: Array<{ sql: string; bindings: unknown[] }> = [];
    const db = {
      prepare(sql: string) {
        let bindings: unknown[] = [];
        return {
          bind(...values: unknown[]) { bindings = values; return this; },
          async first() {
            if (sql.includes("RETURNING value")) {
              const [key, value] = bindings.map(String);
              if (state.has(key)) return null;
              state.set(key, value);
              return { value };
            }
            if (sql.includes("SELECT value FROM sync_state WHERE key = ?")) {
              const value = state.get(String(bindings[0]));
              return value === undefined ? null : { value };
            }
            return { value: "2026-12-24T00:00:00Z" };
          },
          async run() {
            const [key, value] = bindings.map(String);
            if (sql.startsWith("INSERT INTO sync_state")) state.set(key, value);
            if (sql.startsWith("DELETE FROM sync_state") && state.get(key) === value) state.delete(key);
            return { meta: { changes: 1 } };
          },
          async all() {
            queries.push({ sql, bindings });
            return { results: sql.includes("1, 4") ? [{ period: "2024", count: 7 }] : [{ period: "2024-06", count: 3 }] };
          },
        };
      },
    } as unknown as Parameters<typeof worker.fetch>[1]["DB"];
    const request = async (suffix = "") => worker.fetch(testRequest(`https://tracker.test/api/statistics/release-counts${suffix}`), { DB: db } as Parameters<typeof worker.fetch>[1], {} as Parameters<typeof worker.fetch>[2]);
    const yearly = await (await request()).json();
    expect(yearly).toEqual(expect.objectContaining({ year: null, points: [{ period: "2024", count: 7 }] }));
    expect(await (await request()).json()).toEqual(yearly);
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain("FROM releases");
    expect(queries[0].sql).toContain("date(release_date, '+0 days') = release_date");
    expect(queries[0].bindings).toEqual(["1900-01-01", `${new Date().getUTCFullYear() + 1}-01-01`]);
    const monthly = await (await request("?year=2024")).json();
    expect(monthly).toEqual(expect.objectContaining({ year: "2024", points: [{ period: "2024-06", count: 3 }] }));
    expect(queries[1].bindings).toEqual(["2024-01-01", "2025-01-01"]);
    expect(await (await request("?year=2024")).json()).toEqual(monthly);
    expect(queries).toHaveLength(2);
    expect((await request("?year=1392")).status).toBe(400);
    expect((await request("?year=2999")).status).toBe(400);
  });
});

describe("admin play activity review", () => {
  it("lists flags privately and dismisses a selected flag", async () => {
    const executions: Array<{ sql: string; args: unknown[] }> = [];
    const env = {
      ADMIN_PASSWORD: "a-long-test-password",
      DB: sessionDatabase({
        prepare(sql: string) {
          let args: unknown[] = [];
          return {
            bind(...values: unknown[]) { args = values; return this; },
            async all() { return { results: [{ release_id: "track:1", kind: "jump" }] }; },
            async run() { executions.push({ sql, args }); return { meta: { changes: 1 } }; },
          };
        },
      }),
    } as unknown as Parameters<typeof worker.fetch>[1];
    const context = {} as Parameters<typeof worker.fetch>[2];
    const login = await worker.fetch(testRequest("https://tracker.test/api/admin/login", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }), env, context);
    const cookie = login.headers.get("Set-Cookie")!.split(";", 1)[0];
    const list = await worker.fetch(testRequest("https://tracker.test/api/admin/play-activity", { headers: { Cookie: cookie } }), env, context);
    expect(list.status).toBe(200);
    expect(list.headers.get("Cache-Control")).toBe("no-store");
    expect(await list.json()).toEqual({ flags: [{ release_id: "track:1", kind: "jump" }] });
    const dismissed = await worker.fetch(testRequest("https://tracker.test/api/admin/play-activity/dismiss", {
      method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ release_id: "track:1", snapshot_day: "2026-12-05", kind: "jump" }),
    }), env, context);
    expect(dismissed.status).toBe(200);
    expect(executions[0].args.slice(1)).toEqual(["track:1", "2026-12-05", "jump"]);
    const invalid = await worker.fetch(testRequest("https://tracker.test/api/admin/play-activity/dismiss", {
      method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: "null",
    }), env, context);
    expect(invalid.status).toBe(400);
  });
});

describe("security controls", () => {
  const context = {} as Parameters<typeof worker.fetch>[2];
  it("revokes only the logged-out random session and invalidates sessions on password rotation and expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-01T10:00:00Z"));
    const env = { ADMIN_PASSWORD: "a-long-test-password", DB: sessionDatabase(), ASSETS: { fetch: async () => new Response("admin") } } as unknown as Parameters<typeof worker.fetch>[1];
    async function login() {
      const response = await worker.fetch(testRequest("https://tracker.test/api/admin/login", { method: "POST", body: JSON.stringify({ password: env.ADMIN_PASSWORD }) }), env, context);
      expect(response.status).toBe(200);
      return response.headers.get("Set-Cookie")!.split(";", 1)[0];
    }
    const first = await login();
    const second = await login();
    expect(first).not.toEqual(second);
    expect(first.split("=")[1]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const admin = (cookie: string) => worker.fetch(testRequest("https://tracker.test/admin", { headers: { Cookie: cookie } }), env, context);
    expect((await admin(first)).status).toBe(200);
    const logout = await worker.fetch(testRequest("https://tracker.test/api/admin/logout", { method: "POST", headers: { Cookie: first } }), env, context);
    expect(logout.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect((await admin(first)).status).toBe(302);
    expect((await admin(second)).status).toBe(200);
    env.ADMIN_PASSWORD = "rotated-password";
    expect((await admin(second)).status).toBe(302);
    const rotated = await login();
    vi.advanceTimersByTime(12 * 60 * 60 * 1000);
    expect((await admin(rotated)).status).toBe(302);
  });

  it("rejects unsafe cross-origin, missing-origin, and non-JSON requests", async () => {
    const env = { ADMIN_PASSWORD: "secret", DB: sessionDatabase() } as unknown as Parameters<typeof worker.fetch>[1];
    for (const [headers, expected] of [
      [{ Origin: "https://sibling.tracker.test", "Content-Type": "application/json" }, 403],
      [{ "Content-Type": "application/json" }, 403],
      [{ Origin: "https://tracker.test", "Content-Type": "text/plain" }, 415],
    ] as Array<[Record<string, string>, number]>) {
      const response = await worker.fetch(new Request("https://tracker.test/api/admin/login", { method: "POST", headers, body: JSON.stringify({ password: "secret" }) }), env, context);
      expect(response.status).toBe(expected);
    }
  });

  it("rejects a sibling-origin mutation even with a valid admin cookie", async () => {
    const env = { ADMIN_PASSWORD: "secret", DB: sessionDatabase() } as unknown as Parameters<typeof worker.fetch>[1];
    const login = await worker.fetch(testRequest("https://tracker.test/api/admin/login", { method: "POST", body: JSON.stringify({ password: "secret" }) }), env, context);
    const cookie = login.headers.get("Set-Cookie")!.split(";", 1)[0];
    const response = await worker.fetch(new Request("https://tracker.test/api/admin/play-activity/dismiss", {
      method: "POST", headers: { Cookie: cookie, Origin: "https://sibling.tracker.test", "Content-Type": "text/plain" },
      body: JSON.stringify({ release_id: "track:1", snapshot_day: "2026-12-05", kind: "jump" }),
    }), env, context);
    expect(response.status).toBe(403);
  });

  it("returns 400 for unapproved sort keys and malformed encoded IDs", async () => {
    for (const query of ["bogus", "constructor", "toString", "__proto__"]) {
      const response = await worker.fetch(testRequest(`https://tracker.test/api/releases?sort=${query}`), {} as Parameters<typeof worker.fetch>[1], context);
      expect(response.status).toBe(400);
    }
    const malformed = await worker.fetch(testRequest("https://tracker.test/api/releases/%E0%A4%A/play-history"), {} as Parameters<typeof worker.fetch>[1], context);
    expect(malformed.status).toBe(400);
  });

  it("sets security headers on API responses, redirects, and Worker-served assets", async () => {
    const env = { ASSETS: { fetch: async () => new Response("ok") } } as unknown as Parameters<typeof worker.fetch>[1];
    for (const path of ["/api/unknown", "/admin", "/styles.css"]) {
      const response = await worker.fetch(testRequest(`https://tracker.test${path}`), env, context);
      expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("X-Frame-Options")).toBe("DENY");
      expect(response.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    }
  });

  it("logs login outcomes and privileged actions without passwords or cookies", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const env = { ADMIN_PASSWORD: "sensitive-password", DB: sessionDatabase() } as unknown as Parameters<typeof worker.fetch>[1];
      await worker.fetch(testRequest("https://tracker.test/api/admin/login", { method: "POST", headers: { "CF-Connecting-IP": "192.0.2.1" }, body: JSON.stringify({ password: "wrong-secret" }) }), env, context);
      await worker.fetch(testRequest("https://tracker.test/api/admin/login", { method: "POST", headers: { "CF-Connecting-IP": "192.0.2.1" }, body: JSON.stringify({ password: env.ADMIN_PASSWORD }) }), env, context);
      const records = log.mock.calls.map(([entry]) => JSON.parse(String(entry)));
      expect(records).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: "admin_audit", action: "login", outcome: "http_401", ip: "192.0.2.1" }),
        expect.objectContaining({ event: "admin_audit", action: "login", outcome: "success", ip: "192.0.2.1" }),
      ]));
      expect(JSON.stringify(records)).not.toContain("sensitive-password");
      expect(JSON.stringify(records)).not.toContain("wrong-secret");
    } finally { log.mockRestore(); }
  });
});
