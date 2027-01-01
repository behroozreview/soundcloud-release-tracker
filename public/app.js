import { cleanSoundCloudUrl } from "./soundcloud-url.js";
import { renderPlayHistory } from "./play-history.js";
import { matchesRelease, matchesReleaseType, normalizeSearch } from "./release-search.js";
import "./navigation.js";
import { setupPeriodNavigation } from "./period-navigation.js";
import { periodForView } from "./period-selection.js";

const artistForm = document.querySelector("#artist-form");
const artistList = document.querySelector("#artist-list");
const artistCount = document.querySelector("#artist-count");
const releaseList = document.querySelector("#releases");
let monthlyView = new URLSearchParams(window.location.search).get("view") === "monthly";
const monthlySearch = document.querySelector("#monthly-search");
const releaseType = document.querySelector("#release-type");
let selectedReleaseType = "all";
let sortOrder = "desc";
const selectedPeriods = { weekly: "", monthly: "" };

function setMessage(element, text, isError = false) {
  if (!element) return;
  element.textContent = text;
  element.classList.toggle("error", isError);
}

async function api(path, options = {}) {
  if (artistForm && !options.method && (path === "/api/artists" || path.startsWith("/api/releases?") || /^\/api\/releases\/[^/]+\/play-history$/.test(path))) {
    path = path.replace("/api/", "/api/admin/live/");
  }
  const response = await fetch(path, {
    ...options,
    headers: {
      ...((options.method && !["GET", "HEAD"].includes(options.method.toUpperCase())) ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Request failed.");
  return result;
}

function setCurrentPeriod() {
  const today = new Date().toISOString().slice(0, 10);
  const input = document.querySelector("#week");
  const previous = input.value;
  const view = monthlyView ? "monthly" : "weekly";
  input.type = monthlyView ? "month" : "date";
  input.value = periodForView(view, previous, selectedPeriods[view], today);
  document.querySelector("#period-label").textContent = monthlyView ? "Month" : "Week of";
  document.querySelector("#monthly-search-container").hidden = !monthlyView;
  document.querySelectorAll("[data-view]").forEach((link) => {
    if (link.dataset.view === (monthlyView ? "monthly" : "weekly")) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
}

async function loadArtists() {
  const artists = await api("/api/artists");
  if (artistCount) {
    const label = artistCount.dataset.label || "artist";
    artistCount.textContent = `${artists.length} ${label}${artists.length === 1 ? "" : "s"}`;
  }
  if (!artistList) return;
  artistList.replaceChildren();
  if (artists.length === 0) {
    const empty = document.createElement("li");
    empty.className = "artist-empty";
    empty.textContent = "Your watchlist is empty. Add an artist to get started.";
    artistList.append(empty);
    return;
  }
  for (const artist of artists) {
    const item = document.createElement("li");
    item.className = "artist-chip";
    const name = document.createElement("a");
    name.href = cleanSoundCloudUrl(artist.permalink_url);
    name.target = "_blank";
    name.rel = "noreferrer";
    name.textContent = artist.username;
    item.append(name);
    if (artistForm) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "remove-artist";
      remove.setAttribute("aria-label", `Remove ${artist.username}`);
      remove.textContent = "×";
      remove.addEventListener("click", async () => {
        if (!window.confirm(`Remove ${artist.username} and their stored releases?`)) return;
        try {
          await api(`/api/artists/${encodeURIComponent(artist.id)}`, { method: "DELETE" });
          await refreshDashboard();
        } catch (error) {
          setMessage(document.querySelector("#artist-message"), error.message, true);
        }
      });
      item.append(remove);
    }
    artistList.append(item);
  }
}

let loadedReleases = [];
let latestReleaseRequest = 0;

function filterReleases() {
  if (!loadedReleases.length) return;
  const query = monthlyView ? normalizeSearch(monthlySearch.value) : "";
  let matches = 0;
  releaseList.querySelectorAll(".release-card").forEach((card, index) => {
    const release = loadedReleases[index];
    const visible = matchesReleaseType(release, selectedReleaseType) && matchesRelease(release, query);
    card.hidden = !visible;
    if (!visible) return;
    matches++;
    const trackMatch = query && (release.tracks ?? []).some((track) => normalizeSearch(track.title).includes(query));
    const tracks = card.querySelector(".track-list");
    const toggle = card.querySelector(".track-toggle");
    if (trackMatch && tracks?.hidden && toggle) toggle.click();
  });
  releaseList.querySelector(".search-empty").hidden = matches > 0;
}

async function loadReleases() {
  const requestId = ++latestReleaseRequest;
  const requestedMonthlyView = monthlyView;
  const period = document.querySelector("#week").value;
  const sort = document.querySelector("#sort").value;
  let data;
  try {
    data = await api(`/api/releases?${requestedMonthlyView ? "month" : "week"}=${encodeURIComponent(period)}&sort=${sort}&order=${sortOrder}`);
  } catch (error) {
    if (requestId !== latestReleaseRequest) return;
    throw error;
  }
  if (requestId !== latestReleaseRequest) return;
  setMessage(document.querySelector("#release-message"), "");
  const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  if (monthlyView) {
    document.querySelector("#week-caption").textContent = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${data.month_start}T00:00:00.000Z`));
  } else {
    const end = new Date(`${data.week_start}T00:00:00.000Z`);
    end.setUTCDate(end.getUTCDate() + 6);
    document.querySelector("#week-caption").textContent = `${dateFormat.format(new Date(`${data.week_start}T00:00:00.000Z`))} – ${dateFormat.format(end)}`;
  }
  releaseList.replaceChildren();
  loadedReleases = data.releases;
  if (data.releases.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = monthlyView
      ? '<span class="empty-icon" aria-hidden="true">♫</span><h3>A quiet month</h3><p>No releases found for this month. Try another month or add an artist.</p>'
      : '<span class="empty-icon" aria-hidden="true">♫</span><h3>A quiet week</h3><p>No releases found for this week. Try another week or add an artist.</p>';
    releaseList.append(empty);
    return;
  }
  for (const release of data.releases) {
    const card = document.createElement("article");
    card.className = "release-card";
    const cover = document.createElement("a");
    cover.className = "cover";
    const releaseUrl = cleanSoundCloudUrl(release.permalink_url);
    cover.href = releaseUrl;
    cover.target = "_blank";
    cover.rel = "noreferrer";
    if (release.artwork_url) {
      const image = document.createElement("img");
      image.src = release.artwork_url.replace("-large", "-t300x300");
      image.alt = "";
      image.loading = "lazy";
      cover.append(image);
    } else {
      cover.textContent = "♫";
      cover.setAttribute("aria-hidden", "true");
    }
    const detail = document.createElement("div");
    detail.className = "release-detail";
    const titleRow = document.createElement("div");
    titleRow.className = "release-title-row";
    const artist = document.createElement("a");
    artist.className = "release-artist";
    artist.href = cleanSoundCloudUrl(release.artist_url);
    artist.target = "_blank";
    artist.rel = "noreferrer";
    artist.textContent = release.artist_name;
    const separator = document.createElement("span");
    separator.className = "release-separator";
    separator.textContent = " - ";
    const title = document.createElement("a");
    title.className = "release-title";
    title.href = releaseUrl;
    title.target = "_blank";
    title.rel = "noreferrer";
    title.textContent = release.title;
    titleRow.append(artist, separator, title);
    if (release.release_type === "album" && release.tracks?.length) {
      const tracksId = `tracks-${release.id}`;
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "track-toggle";
      toggle.textContent = "+";
      toggle.setAttribute("aria-label", `Show tracks for ${release.title}`);
      toggle.setAttribute("aria-expanded", "false");
      toggle.setAttribute("aria-controls", tracksId);
      titleRow.append(toggle);
    }
    const meta = document.createElement("div");
    meta.className = "release-meta";
    const collectionLabel = release.collection_type === "ep"
      ? "EP"
      : release.collection_type === "compilation"
        ? "Compilation"
        : release.collection_type === "mixtape"
          ? "Mixtape"
          : "Album";
    meta.textContent = `${release.release_type === "album" ? collectionLabel : "Single"} · ${dateFormat.format(new Date(`${release.release_date}T00:00:00.000Z`))}${release.release_type === "album" ? ` · ${release.track_count} tracks` : ""}`;
    detail.append(titleRow, meta);
    const historyButton = document.createElement("button");
    historyButton.type = "button";
    historyButton.className = "history-toggle";
    historyButton.textContent = "View play history";
    historyButton.setAttribute("aria-label", `View play history for ${release.title}`);
    historyButton.setAttribute("aria-expanded", "false");
    const historyId = `history-${release.id}`;
    historyButton.setAttribute("aria-controls", historyId);
    detail.append(historyButton);
    const plays = document.createElement("div");
    plays.className = "plays";
    const count = document.createElement("strong");
    count.textContent = Number(release.playback_count).toLocaleString();
    const label = document.createElement("span");
    label.textContent = release.release_type === "album" ? "combined plays" : "plays";
    plays.append(count, label);
    card.append(cover, detail, plays);
    const history = document.createElement("div");
    history.className = "play-history";
    history.id = historyId;
    history.hidden = true;
    card.append(history);
    let historyLoaded = false;
    async function toggleHistory() {
      const expanded = historyButton.getAttribute("aria-expanded") !== "true";
      historyButton.setAttribute("aria-expanded", String(expanded));
      historyButton.textContent = expanded ? "Hide play history" : "View play history";
      historyButton.setAttribute("aria-label", `${expanded ? "Hide" : "View"} play history for ${release.title}`);
      history.hidden = !expanded;
      if (!expanded || historyLoaded) return;
      history.textContent = "Loading play history…";
      try {
        const data = await api(`/api/releases/${encodeURIComponent(release.id)}/play-history`);
        renderPlayHistory(history, data.snapshots);
        historyLoaded = true;
      } catch {
        history.textContent = "Could not load play history. Close and reopen to try again.";
      }
    }
    historyButton.addEventListener("click", toggleHistory);
    card.addEventListener("click", (event) => {
      if (event.target.closest("a, button, .play-history, .track-list")) return;
      toggleHistory();
    });
    if (release.release_type === "album" && release.tracks?.length) {
      const tracks = document.createElement("div");
      tracks.className = "track-list";
      tracks.id = `tracks-${release.id}`;
      tracks.hidden = true;
      for (const track of release.tracks) {
        const row = document.createElement("div");
        row.className = "track-row";
        const trackTitle = document.createElement("a");
        trackTitle.href = cleanSoundCloudUrl(track.permalink_url);
        trackTitle.target = "_blank";
        trackTitle.rel = "noreferrer";
        trackTitle.textContent = track.title;
        const trackPlays = document.createElement("span");
        trackPlays.textContent = `${Number(track.playback_count).toLocaleString()} plays`;
        row.append(trackTitle, trackPlays);
        tracks.append(row);
      }
      const toggle = titleRow.querySelector(".track-toggle");
      toggle.addEventListener("click", () => {
        const expanded = toggle.getAttribute("aria-expanded") !== "true";
        toggle.setAttribute("aria-expanded", String(expanded));
        toggle.setAttribute("aria-label", `${expanded ? "Hide" : "Show"} tracks for ${release.title}`);
        toggle.textContent = expanded ? "-" : "+";
        tracks.hidden = !expanded;
      });
      card.append(tracks);
    }
    releaseList.append(card);
  }
  const empty = document.createElement("div");
  empty.className = "empty-state search-empty";
  empty.setAttribute("role", "status");
  empty.hidden = true;
  empty.innerHTML = '<h3>No matching releases</h3><p>Try changing the filters or search.</p>';
  releaseList.append(empty);
  filterReleases();
}

async function refreshDashboard() {
  setMessage(document.querySelector("#artist-message"), "");
  setMessage(document.querySelector("#release-message"), "");
  await Promise.all([loadArtists(), loadReleases()]);
}

async function loadLeaderboardNavigation() {
  const navigation = document.querySelector("[data-leaderboard-nav]");
  if (!navigation) return;
  try {
    const status = await api("/api/leaderboard/status");
    navigation.hidden = !status.ready;
  } catch (error) {
    console.error("Could not check statistics availability:", error);
  }
}

if (artistForm) {
  artistForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = document.querySelector("#profiles");
    const profiles = input.value.split(/\r?\n/).map((profile) => profile.trim()).filter(Boolean);
    const button = artistForm.querySelector("button");
    button.disabled = true;
    const message = document.querySelector("#artist-message");
    const resultsList = document.querySelector("#artist-results");
    setMessage(message, `Processing ${profiles.length} profile${profiles.length === 1 ? "" : "s"} one at a time…`);
    resultsList.replaceChildren();
    try {
      const result = await api("/api/artists", {
        method: "POST",
        body: JSON.stringify({ profiles }),
      });
      const releasesFound = result.results.reduce(
        (total, item) => total + (item.success ? item.releases_found : 0),
        0,
      );
      const deferredProfiles = result.results.filter(
        (item) => item.success && item.release_sync_deferred,
      ).length;
      setMessage(
        message,
        `Processed ${result.processed} artist${result.processed === 1 ? "" : "s"}; found ${releasesFound} recent releases. ${deferredProfiles} waiting for more than 100 followers. ${result.failed} failed.`,
        result.failed > 0,
      );
      for (const item of result.results) {
        if (item.success) continue;
        const failure = document.createElement("li");
        failure.textContent = `${item.profile}: ${item.error}`;
        resultsList.append(failure);
      }
      if (result.failed === 0) input.value = "";
      await refreshDashboard();
    } catch (error) {
      setMessage(message, error.message, true);
    } finally {
      button.disabled = false;
    }
  });
}

document.querySelector("#admin-logout")?.addEventListener("click", async () => {
  try {
    await api("/api/admin/logout", { method: "POST" });
    window.location.assign("/admin/login");
  } catch (error) {
    setMessage(document.querySelector("#admin-message"), error.message, true);
  }
});

document.querySelector("#week").addEventListener("change", loadReleases);
monthlySearch.addEventListener("input", filterReleases);
releaseType.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-release-type]");
  if (!button || !releaseType.contains(button)) return;
  selectedReleaseType = button.dataset.releaseType;
  releaseType.querySelectorAll("button[data-release-type]").forEach((item) => {
    item.setAttribute("aria-pressed", String(item === button));
  });
  filterReleases();
});
document.querySelector("#sort").addEventListener("change", loadReleases);
document.querySelector("#order").addEventListener("click", (event) => {
  sortOrder = sortOrder === "desc" ? "asc" : "desc";
  event.currentTarget.textContent = sortOrder === "desc" ? "↓" : "↑";
  event.currentTarget.setAttribute("aria-label", `Sort ${sortOrder === "desc" ? "descending" : "ascending"}`);
  loadReleases();
});

setCurrentPeriod();
setupPeriodNavigation(document, window, (view) => {
  selectedPeriods[monthlyView ? "monthly" : "weekly"] = document.querySelector("#week").value;
  monthlyView = view === "monthly";
  setCurrentPeriod();
  loadedReleases = [];
  releaseList.replaceChildren();
  setMessage(document.querySelector("#release-message"), "Loading releases…");
  loadReleases().catch((error) => setMessage(document.querySelector("#release-message"), error.message, true));
});
document.addEventListener("artists:changed", () => {
  refreshDashboard().catch((error) => setMessage(document.querySelector("#artist-message"), error.message, true));
});
loadLeaderboardNavigation();
refreshDashboard().catch((error) => {
  setMessage(document.querySelector("#release-message"), error.message, true);
});
