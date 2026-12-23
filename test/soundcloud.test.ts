import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchArtistReleases } from "../src/soundcloud";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchArtistReleases", () => {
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
              playback_count: 23,
              created_at: "2026-10-03T00:00:00Z",
            },
            {
              urn: "soundcloud:tracks:2",
              title: "Album track",
              permalink_url: "https://soundcloud.com/artist/album-track",
              playback_count: 10,
              created_at: "2026-10-03T00:00:00Z",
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
          playback_count: 23,
        }),
        expect.objectContaining({
          id: "playlist:soundcloud:playlists:5",
          release_type: "album",
          collection_type: "ep",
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
            },
            {
              track_id: "soundcloud:tracks:3",
              title: "Second track",
              permalink_url: "https://soundcloud.com/artist/second-track",
              playback_count: 6,
              position: 1,
            },
          ],
        }),
      ]),
    );
  });
});
