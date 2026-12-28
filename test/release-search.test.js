import { describe, expect, it } from "vitest";
import { matchesRelease } from "../public/release-search.js";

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
});
