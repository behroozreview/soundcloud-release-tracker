import { describe, expect, it } from "vitest";
import { getWeekStart } from "../src/index";

describe("getWeekStart", () => {
  it("returns the Monday for dates throughout a week", () => {
    expect(getWeekStart("2026-12-22")).toBe("2026-12-21");
    expect(getWeekStart("2026-12-27")).toBe("2026-12-21");
    expect(getWeekStart("2026-12-21")).toBe("2026-12-21");
  });

  it("uses the current week when no date is provided", () => {
    expect(getWeekStart(null)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("rejects invalid dates", () => {
    expect(() => getWeekStart("not-a-date")).toThrow("Choose a valid week.");
  });
});
