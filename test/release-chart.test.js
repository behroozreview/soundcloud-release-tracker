import { describe, expect, it } from "vitest";
import { buildReleaseSeries } from "../public/release-chart.js";

describe("release activity chart series", () => {
  it("orders years and fills years without releases", () => {
    expect(buildReleaseSeries([{ period: "2022", count: 8 }, { period: "2020", count: 2 }], null)).toEqual([
      { period: "2020", count: 2 }, { period: "2021", count: 0 }, { period: "2022", count: 8 },
    ]);
    expect(buildReleaseSeries([], null)).toEqual([]);
  });

  it("shows all twelve months, including months with no releases", () => {
    const result = buildReleaseSeries([{ period: "2024-02", count: 3 }, { period: "2024-12", count: 5 }], "2024");
    expect(result).toHaveLength(12);
    expect(result[0]).toEqual({ period: "2024-01", count: 0 });
    expect(result[1]).toEqual({ period: "2024-02", count: 3 });
    expect(result[11]).toEqual({ period: "2024-12", count: 5 });
  });
});
