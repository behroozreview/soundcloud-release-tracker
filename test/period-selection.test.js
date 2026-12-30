import { describe, expect, it } from "vitest";
import { periodForView } from "../public/period-selection.js";

describe("release period selection", () => {
  it("restores the selected week when switching back from the month", () => {
    expect(periodForView("monthly", "2026-12-28", "", "2026-12-30")).toBe("2026-12");
    expect(periodForView("weekly", "2026-12", "2026-12-28", "2026-12-30")).toBe("2026-12-28");
  });

  it("starts with the current week and handles a direct current-month link", () => {
    expect(periodForView("weekly", "", "", "2026-12-30")).toBe("2026-12-28");
    expect(periodForView("weekly", "2026-12", "", "2026-12-30")).toBe("2026-12-28");
    expect(periodForView("weekly", "2026-11", "", "2026-12-30")).toBe("2026-10-26");
  });

  it("restores a previously chosen month", () => {
    expect(periodForView("monthly", "2026-12-28", "2026-08", "2026-12-30")).toBe("2026-08");
  });
});
