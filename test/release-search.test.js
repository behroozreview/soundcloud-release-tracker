import { describe, expect, it } from "vitest";
import { matchesRelease, matchesReleaseType } from "../public/release-search.js";

describe("monthly release search", () => {
  const release = { artist_name: "GCCDKID", title: "First Collection", tracks: [{ title: "Samurai Sayar" }, { title: "آهنگ" }] };

  it("matches artists, releases and tracks without case sensitivity", () => {
    expect(matchesRelease(release, " gccdkid ")).toBe(true);
    expect(matchesRelease(release, "COLLECTION")).toBe(true);
    expect(matchesRelease(release, "samurai")).toBe(true);
    expect(matchesRelease(release, "آهنگ")).toBe(true);
    expect(matchesRelease(release, "unrelated")).toBe(false);
    expect(matchesRelease(release, "  ")).toBe(true);
  });

  it("handles singles without a track list", () => {
    expect(matchesRelease({ artist_name: "Artist", title: "Single" }, "single")).toBe(true);
  });

  it("filters singles and collections while showing all by default", () => {
    const single = { release_type: "single" };
    const album = { release_type: "album", collection_type: "ep" };
    expect(matchesReleaseType(single, "all")).toBe(true);
    expect(matchesReleaseType(album, "all")).toBe(true);
    expect(matchesReleaseType(single, "single")).toBe(true);
    expect(matchesReleaseType(album, "single")).toBe(false);
    expect(matchesReleaseType(album, "collection")).toBe(true);
    expect(matchesReleaseType(single, "collection")).toBe(false);
  });
});
