import { describe, expect, it } from "vitest";
import { cleanSoundCloudUrl } from "../public/soundcloud-url.js";

describe("cleanSoundCloudUrl", () => {
  it("removes tracking parameters and preserves other parameters and fragments", () => {
    expect(cleanSoundCloudUrl("https://soundcloud.com/artist/song?utm_medium=api&utm_campaign=social_sharing&ref=share&utm_source=123#track"))
      .toBe("https://soundcloud.com/artist/song?ref=share#track");
  });

  it("removes tracking parameters regardless of case, including duplicates", () => {
    expect(cleanSoundCloudUrl("https://soundcloud.com/artist/song?UTM_Source=one&UTM_Source=two"))
      .toBe("https://soundcloud.com/artist/song");
  });

  it("leaves non-SoundCloud and invalid URLs untouched", () => {
    expect(cleanSoundCloudUrl("https://example.com/song?utm_source=x")).toBe("https://example.com/song?utm_source=x");
    expect(cleanSoundCloudUrl("not a url")).toBe("not a url");
  });
});
