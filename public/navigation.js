export function setupNavigation(doc, view) {
  const topbar = doc.querySelector(".topbar");
  const button = topbar?.querySelector(".menu-toggle");
  const nav = topbar?.querySelector(".main-nav");
  if (!topbar || !button || !nav) return;

  topbar.classList.add("navigation-ready");
  function setOpen(open) {
    topbar.classList.toggle("menu-open", open);
    button.setAttribute("aria-expanded", String(open));
    button.setAttribute("aria-label", open ? "Close navigation menu" : "Open navigation menu");
  }
  button.addEventListener("click", () => setOpen(button.getAttribute("aria-expanded") !== "true"));
  doc.addEventListener("click", (event) => {
    if (!topbar.contains(event.target)) setOpen(false);
  });
  doc.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && button.getAttribute("aria-expanded") === "true") {
      setOpen(false);
      button.focus();
    }
  });
  nav.addEventListener("click", (event) => {
    if (event.target.closest("a")) setOpen(false);
  });
  view.matchMedia("(min-width: 651px)").addEventListener("change", (event) => {
    if (event.matches) setOpen(false);
  });
}

if (typeof document !== "undefined") setupNavigation(document, window);
