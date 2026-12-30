import { describe, expect, it, vi } from "vitest";
import { setupNavigation } from "../public/navigation.js";
import { readFileSync } from "node:fs";

function fixture() {
  const handlers = {};
  const buttonHandlers = {};
  const navHandlers = {};
  const attributes = { "aria-expanded": "false" };
  const classes = new Set();
  const button = {
    setAttribute: (key, value) => { attributes[key] = value; },
    getAttribute: (key) => attributes[key],
    addEventListener: (type, callback) => { buttonHandlers[type] = callback; },
    focus: vi.fn(),
  };
  const nav = { addEventListener: (type, callback) => { navHandlers[type] = callback; } };
  const topbar = {
    classList: {
      add: (value) => classes.add(value),
      toggle: (value, enabled) => enabled ? classes.add(value) : classes.delete(value),
    },
    querySelector: (selector) => selector === ".menu-toggle" ? button : nav,
    contains: (target) => target === button,
  };
  const document = {
    querySelector: () => topbar,
    addEventListener: (type, callback) => { handlers[type] = callback; },
  };
  const mediaHandlers = {};
  const window = { matchMedia: () => ({ addEventListener: (type, callback) => { mediaHandlers[type] = callback; } }) };
  setupNavigation(document, window);
  return { button, buttonHandlers, navHandlers, handlers, attributes, classes, mediaHandlers };
}

describe("mobile navigation", () => {
  it.each(["index.html", "stats.html", "admin.html"])("provides release and statistics destinations in %s", (file) => {
    const markup = readFileSync(new URL(`../public/${file}`, import.meta.url), "utf8");
    const menu = markup.match(/<nav id="main-navigation"[\s\S]*?<\/nav>/)?.[0];
    expect(menu).toContain('href="/"');
    expect(menu).not.toContain('view=monthly');
    expect(menu).toContain('href="/stats"');
    expect(markup).toContain('aria-controls="main-navigation"');
  });
  it.each(["index.html", "admin.html"])("provides a release-period toggle in %s", (file) => {
    const markup = readFileSync(new URL(`../public/${file}`, import.meta.url), "utf8");
    const toggle = markup.match(/<div class="period-toggle"[\s\S]*?<\/div>/)?.[0];
    expect(toggle).toContain('data-view="weekly"');
    expect(toggle).toContain('data-view="monthly"');
  });
  it("opens and closes with accessible state and Escape restores focus", () => {
    const f = fixture();
    expect(f.classes.has("navigation-ready")).toBe(true);
    f.buttonHandlers.click();
    expect(f.attributes["aria-expanded"]).toBe("true");
    expect(f.attributes["aria-label"]).toBe("Close navigation menu");
    expect(f.classes.has("menu-open")).toBe(true);
    f.handlers.keydown({ key: "Escape" });
    expect(f.attributes["aria-expanded"]).toBe("false");
    expect(f.classes.has("menu-open")).toBe(false);
    expect(f.button.focus).toHaveBeenCalledOnce();
  });

  it("closes when clicking outside, following a link, or switching to desktop", () => {
    const f = fixture();
    for (const close of [
      () => f.handlers.click({ target: {} }),
      () => f.navHandlers.click({ target: { closest: () => ({}) } }),
      () => f.mediaHandlers.change({ matches: true }),
    ]) {
      f.buttonHandlers.click();
      expect(f.attributes["aria-expanded"]).toBe("true");
      close();
      expect(f.attributes["aria-expanded"]).toBe("false");
    }
  });
});
