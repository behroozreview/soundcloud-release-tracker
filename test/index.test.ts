import { afterEach, describe, expect, it, vi } from "vitest";
import worker, {
  getWeekStart,
  hasMoreThanMinimumFollowers,
  parseProfileInputs,
} from "../src/index";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("hasMoreThanMinimumFollowers", () => {
  it("accepts only a reported count strictly above 100", () => {
    expect(hasMoreThanMinimumFollowers(100)).toBe(false);
    expect(hasMoreThanMinimumFollowers(101)).toBe(true);
    expect(hasMoreThanMinimumFollowers(undefined)).toBe(false);
  });
});

describe("POST /api/artists", () => {
  it("does not fetch releases for a profile with 100 followers", async () => {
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

    const response = await worker.fetch(
      new Request("https://tracker.test/api/artists", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profiles: ["123"] }),
      }),
      {
        SOUNDCLOUD_CLIENT_ID: "client-id",
        SOUNDCLOUD_CLIENT_SECRET: "client-secret",
      } as Parameters<typeof worker.fetch>[1],
      {} as Parameters<typeof worker.fetch>[2],
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      results: [
        {
          success: false,
          error: "Only artists with more than 100 followers can be added.",
        },
      ],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("scheduled artist sync", () => {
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
          all: async () => ({ results: [artist] }),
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
