import { describe, expect, it, vi } from "vitest";
import { setupPeriodNavigation } from "../public/period-navigation.js";

function fixture(initial = "https://radar.test/") {
  const links = ["weekly", "monthly"].map((value) => ({ dataset: { view: value }, addEventListener(_type, callback) { this.click = callback; } }));
  const handlers = {};
  const view = {
    location: new URL(initial),
    history: { pushState: vi.fn((_state, _title, url) => { view.location = new URL(url); }) },
    addEventListener: (name, callback) => { handlers[name] = callback; },
  };
  const onChange = vi.fn();
  setupPeriodNavigation({ querySelectorAll: () => links }, view, onChange);
  const click = (index, extra = {}) => {
    const event = { button: 0, preventDefault: vi.fn(), ...extra };
    links[index].click(event);
    return event;
  };
  return { view, handlers, onChange, click };
}

describe("weekly and monthly navigation", () => {
  it("switches in place and supports browser back", () => {
    const f = fixture();
    expect(f.click(1).preventDefault).toHaveBeenCalledOnce();
    expect(f.onChange).toHaveBeenLastCalledWith("monthly");
    expect(f.view.location.search).toBe("?view=monthly");
    expect(f.click(1).preventDefault).toHaveBeenCalledOnce();
    expect(f.view.history.pushState).toHaveBeenCalledTimes(1);
    f.view.location = new URL("https://radar.test/");
    f.handlers.popstate();
    expect(f.onChange).toHaveBeenLastCalledWith("weekly");
  });

  it("retains normal modified-link behavior", () => {
    const f = fixture();
    const event = f.click(1, { metaKey: true });
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(f.onChange).not.toHaveBeenCalled();
  });
});
