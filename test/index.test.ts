import { describe, expect, it } from "vitest";
import { getWeekStart, parseProfileInputs } from "../src/index";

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
      expect(() => parseProfileInputs(Array.from({ length: 26 }, (_, index) => String(index)))).toThrow(
        "between 1 and 25",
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
