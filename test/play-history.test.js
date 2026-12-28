import { afterEach, describe, expect, it, vi } from "vitest";
import { renderPlayHistory } from "../public/play-history.js";

class Element {
  constructor(name) { this.name = name; this.children = []; this.attributes = {}; this.textContent = ""; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = value; }
}

afterEach(() => vi.unstubAllGlobals());

describe("play history chart", () => {
  it("explains when there is not enough data for a line", () => {
    vi.stubGlobal("document", { createElement: (name) => new Element(name), createElementNS: (_, name) => new Element(name) });
    const container = new Element("div");
    renderPlayHistory(container, [{ snapshot_day: "2026-12-28", playback_count: 7 }]);
    expect(container.children.some((item) => item.textContent.includes("One daily snapshot"))).toBe(true);
    expect(container.children.some((item) => item.name === "svg")).toBe(false);
  });

  it("breaks the line at missing days and provides an accessible count list", () => {
    vi.stubGlobal("document", { createElement: (name) => new Element(name), createElementNS: (_, name) => new Element(name) });
    const container = new Element("div");
    renderPlayHistory(container, [
      { snapshot_day: "2026-12-25", playback_count: 7 },
      { snapshot_day: "2026-12-26", playback_count: 11 },
      { snapshot_day: "2026-12-28", playback_count: 20 },
    ]);
    const chart = container.children.find((item) => item.name === "svg");
    expect(chart.attributes.role).toBe("img");
    expect(chart.children.filter((item) => item.attributes.class === "history-line")).toHaveLength(1);
    const details = container.children.find((item) => item.name === "details");
    expect(details.children[1].children.map((item) => item.textContent)).toEqual([
      "2026-12-25: 7 plays", "2026-12-26: 11 plays", "2026-12-28: 20 plays",
    ]);
  });
});
