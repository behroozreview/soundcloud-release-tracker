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
