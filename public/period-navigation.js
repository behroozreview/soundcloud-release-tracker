export function setupPeriodNavigation(doc, view, onChange) {
  const links = [...doc.querySelectorAll("[data-view]")];
  if (!links.length) return;
  let current = new URLSearchParams(view.location.search).get("view") === "monthly" ? "monthly" : "weekly";
  for (const link of links) {
    link.addEventListener("click", (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      const next = link.dataset.view;
      if (next === current) return;
      const url = new URL(view.location.href);
      if (next === "monthly") url.searchParams.set("view", "monthly");
      else url.searchParams.delete("view");
      view.history.pushState(null, "", url);
      current = next;
      onChange(next);
    });
  }
  view.addEventListener("popstate", () => {
    const next = new URLSearchParams(view.location.search).get("view") === "monthly" ? "monthly" : "weekly";
    if (next !== current) {
      current = next;
      onChange(next);
    }
  });
}
