import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchArtistReleases } from "../src/soundcloud";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("fetchArtistReleases", () => {
  it("loads related profiles, normalizes numeric IDs, and ignores malformed results", async () => {
    vi.resetModules();
    const { fetchRelatedArtists } = await import("../src/soundcloud");
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ collection: [
      { id: 123, username: "Candidate", permalink_url: "https://soundcloud.com/candidate", followers_count: 77, description: "Artist" },
      { id: 456, username: "Missing URL" },
    ] })));
    const result = fetchRelatedArtists("soundcloud:users:1", "token");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toEqual([expect.objectContaining({ id: "soundcloud:users:123", username: "Candidate", followers_count: 77, description: "Artist" })]);
  });
  it("rejects an incomplete catalog instead of treating the page limit as a full scan", async () => {
    vi.resetModules();
    const { fetchArtistReleases: fetchWithFreshRateLimit } = await import("../src/soundcloud");
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      return Response.json(url.pathname.endsWith("/tracks")
        ? { collection: [], next_href: "https://api.soundcloud.com/users/42/tracks?page=next" }
        : { collection: [] });
    }));
    const result = fetchWithFreshRateLimit(
      { id: "42", name: "Artist", username: "artist", permalink_url: "https://soundcloud.com/artist", avatar_url: null },
      { SOUNDCLOUD_CLIENT_ID: "id", SOUNDCLOUD_CLIENT_SECRET: "secret" },
      new Date(), "token", { lookbackDays: null, paginate: true, requireComplete: true },
    );
    const assertion = expect(result).rejects.toThrow("exceeded the 20-page sync limit");
    await vi.advanceTimersByTimeAsync(60_000);
    await assertion;
  });
  it("uses one page and a 28-day cutoff for the recent scan", async () => {
    const requestedUrls: URL[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requestedUrls.push(url);
      if (url.hostname === "secure.soundcloud.com") {
        return Response.json({ access_token: "test-token" });
      }
      if (url.pathname.endsWith("/tracks")) {
        return Response.json({
          collection: [
            {
              id: 1,
              title: "Recent",
              permalink_url: "https://soundcloud.com/artist/recent",
              created_at: "2026-11-24T00:00:00Z",
            },
            {
              id: 2,
              title: "Too old",
              permalink_url: "https://soundcloud.com/artist/too-old",
              created_at: "2026-11-23T00:00:00Z",
            },
          ],
          next_href: "https://api.soundcloud.com/users/42/tracks?page=2",
        });
      }
      return Response.json({
        collection: [],
        next_href: "https://api.soundcloud.com/users/42/playlists?page=2",
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const releases = await fetchArtistReleases(
      {
        id: "soundcloud:users:42",
        name: "Artist",
        username: "artist",
        permalink_url: "https://soundcloud.com/artist",
        avatar_url: null,
      },
      {
        SOUNDCLOUD_CLIENT_ID: "client-id",
        SOUNDCLOUD_CLIENT_SECRET: "client-secret",
      },
      new Date("2026-12-22T00:00:00Z"),
      undefined,
      { lookbackDays: 28, paginate: false },
    );

    expect(releases.map((release) => release.title)).toEqual(["Recent"]);
    expect(requestedUrls.filter((url) => url.hostname === "api.soundcloud.com")).toHaveLength(2);
    expect(requestedUrls.filter((url) => url.pathname.endsWith("/tracks"))[0].searchParams.get("limit"))
      .toBe("200");
  });

  it("paginates the full catalog without a date cutoff", async () => {
    const requestedUrls: URL[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requestedUrls.push(url);
      if (url.hostname === "secure.soundcloud.com") {
        return Response.json({ access_token: "test-token" });
      }
      if (url.pathname.endsWith("/tracks") && url.searchParams.get("page") === "2") {
        return Response.json({
          collection: [{
            id: 2,
            title: "Back catalog",
            permalink_url: "https://soundcloud.com/artist/back-catalog",
            created_at: "2010-01-01T00:00:00Z",
          }],
        });
      }
      if (url.pathname.endsWith("/tracks")) {
        return Response.json({
          collection: [{
            id: 1,
            title: "Recent",
            permalink_url: "https://soundcloud.com/artist/recent",
            created_at: "2026-11-24T00:00:00Z",
          }],
          next_href: "https://api.soundcloud.com/users/42/tracks?page=2",
        });
      }
      return Response.json({ collection: [] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const releases = await fetchArtistReleases(
      {
        id: "soundcloud:users:42",
        name: "Artist",
        username: "artist",
        permalink_url: "https://soundcloud.com/artist",
        avatar_url: null,
      },
      {
        SOUNDCLOUD_CLIENT_ID: "client-id",
        SOUNDCLOUD_CLIENT_SECRET: "client-secret",
      },
      new Date("2026-12-22T00:00:00Z"),
      undefined,
      { lookbackDays: null, paginate: true },
    );

    expect(releases.map((release) => release.title)).toContain("Back catalog");
    expect(requestedUrls.some((url) => url.searchParams.get("page") === "2")).toBe(true);
  });

  it("returns recent singles and expandable album collections with combined plays", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "secure.soundcloud.com") {
        return Response.json({ access_token: "test-token" });
      }
      if (url.pathname.endsWith("/tracks")) {
        return Response.json({
          collection: [
            {
              urn: "soundcloud:tracks:1",
              title: "Standalone",
              permalink_url: "https://soundcloud.com/artist/standalone",
              description: "A new single.",
              playback_count: 23,
              created_at: "2026-10-03T00:00:00Z",
            },
            {
              urn: "soundcloud:tracks:2",
              title: "Album track",
              permalink_url: "https://soundcloud.com/artist/album-track",
              playback_count: 10,
              created_at: "2024-10-03T00:00:00Z",
            },
            {
              urn: "soundcloud:tracks:old",
              title: "Old track",
              permalink_url: "https://soundcloud.com/artist/old-track",
              playback_count: 99,
              created_at: "2025-01-01T00:00:00Z",
            },
          ],
        });
      }
      return Response.json({
        collection: [
          {
            urn: "soundcloud:playlists:5",
            title: "Recent album",
            permalink_url: "https://soundcloud.com/artist/sets/recent-album",
            playlist_type: "ep",
            release_year: 2026,
            release_month: 11,
            release_day: 1,
            description: "An EP description.",
            track_count: 2,
            tracks: [
              {
                urn: "soundcloud:tracks:2",
                title: "Album track",
                permalink_url: "https://soundcloud.com/artist/album-track",
                playback_count: 10,
              },
              {
                urn: "soundcloud:tracks:3",
                title: "Second track",
                permalink_url: "https://soundcloud.com/artist/second-track",
                playback_count: 6,
                release_year: 2024,
                release_month: 5,
                release_day: 4,
              },
            ],
          },
        ],
      });

    });
    vi.stubGlobal("fetch", fetchMock);

    const releases = await fetchArtistReleases(
      {
        id: "soundcloud:users:42",
        name: "Artist",
        username: "artist",
        permalink_url: "https://soundcloud.com/artist",
        avatar_url: null,
      },
      {
        SOUNDCLOUD_CLIENT_ID: "client-id",
        SOUNDCLOUD_CLIENT_SECRET: "client-secret",
      },
      new Date("2026-12-22T00:00:00Z"),
    );

    expect(releases).toHaveLength(2);
    expect(releases).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "track:soundcloud:tracks:1",
          release_type: "single",
          description: "A new single.",
          playback_count: 23,
        }),
        expect.objectContaining({
          id: "playlist:soundcloud:playlists:5",
          release_type: "album",
          collection_type: "ep",
          description: "An EP description.",
          playback_count: 16,
          track_count: 2,
          release_date: "2026-11-01",
          tracks: [
            {
              track_id: "soundcloud:tracks:2",
              title: "Album track",
              permalink_url: "https://soundcloud.com/artist/album-track",
              playback_count: 10,
              position: 0,
              release_date: "2024-10-03",
            },
            {
              track_id: "soundcloud:tracks:3",
              title: "Second track",
              permalink_url: "https://soundcloud.com/artist/second-track",
              playback_count: 6,
              position: 1,
              release_date: "2024-05-04",
            },
          ],
        }),
      ]),
    );
  });

  it("recognizes a seven-track mixtape titled playlist as a collection", async () => {
    const tracks = [
      { id: 101, title: "ZEYDAN", playback_count: 12 },
      { id: 102, title: "Tiger Tiger", playback_count: 8 },
      { id: 103, title: "High Heel", playback_count: 10 },
      { id: 104, title: "X Mas Day", playback_count: 5 },
      { id: 105, title: "Charge", playback_count: 7 },
      { id: 106, title: "Lonely Streets", playback_count: 9 },
      { id: 107, title: "Departure", playback_count: 11 },
    ].map((track) => ({
      ...track,
      urn: `soundcloud:tracks:${track.id}`,
      permalink_url: `https://soundcloud.com/artist/track-${track.id}`,
      created_at: "2026-12-23T00:00:00Z",
    }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "secure.soundcloud.com") {
        return Response.json({ access_token: "test-token" });
      }
      if (url.pathname.endsWith("/tracks")) {
        return Response.json({ collection: tracks });
      }
      return Response.json({
        collection: [
          {
            id: 2350035618,
            title: "CLOSING CHAPTER [MIXTAPE]",
            permalink_url: "https://soundcloud.com/021kid/sets/closing-chapter-mixtape",
            playlist_type: null,
            set_type: "",
            is_album: false,
            created_at: "2026-12-23T08:27:00Z",
            track_count: 7,
            tracks,
          },
        ],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const releases = await fetchArtistReleases(
      {
        id: "soundcloud:users:39416644",
        name: "021kid",
        username: "021kid",
        permalink_url: "https://soundcloud.com/021kid",
        avatar_url: null,
      },
      {
        SOUNDCLOUD_CLIENT_ID: "client-id",
        SOUNDCLOUD_CLIENT_SECRET: "client-secret",
      },
      new Date("2026-12-23T00:00:00Z"),
    );

    expect(releases).toHaveLength(1);
    expect(releases[0]).toMatchObject({
      id: "playlist:2350035618",
      release_type: "album",
      collection_type: "mixtape",
      title: "CLOSING CHAPTER [MIXTAPE]",
      track_count: 7,
      playback_count: 62,
      tracks: expect.arrayContaining([
        expect.objectContaining({ title: "ZEYDAN", playback_count: 12 }),
        expect.objectContaining({ title: "Departure", playback_count: 11 }),
      ]),
    });
  });
});
