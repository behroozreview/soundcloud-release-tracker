const artistForm = document.querySelector("#artist-form");
const artistList = document.querySelector("#artist-list");
const releaseList = document.querySelector("#releases");
const syncButton = document.querySelector("#sync-now");
let sortOrder = "desc";

function setMessage(element, text, isError = false) {
  element.textContent = text;
  element.classList.toggle("error", isError);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || "Request failed.");
    error.retryAfterSeconds =
      result.retry_after_seconds || (response.status === 429 ? 60 : undefined);
    throw error;
  }
  return result;
}

function mondayFor(date) {
  const monday = new Date(`${date}T00:00:00.000Z`);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return monday.toISOString().slice(0, 10);
}

function setCurrentWeek() {
  document.querySelector("#week").value = mondayFor(new Date().toISOString().slice(0, 10));
}

async function loadArtists() {
  const artists = await api("/api/artists");
  document.querySelector("#artist-count").textContent =
    `${artists.length} ${artists.length === 1 ? "artist" : "artists"}`;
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
    name.href = artist.permalink_url;
    name.target = "_blank";
    name.rel = "noreferrer";
    name.textContent = artist.username;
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
    item.append(name, remove);
    artistList.append(item);
  }
}

async function loadReleases() {
  const week = document.querySelector("#week").value;
  const sort = document.querySelector("#sort").value;
  const data = await api(
    `/api/releases?week=${encodeURIComponent(week)}&sort=${sort}&order=${sortOrder}`,
  );
  const end = new Date(`${data.week_start}T00:00:00.000Z`);
  end.setUTCDate(end.getUTCDate() + 6);
  const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  document.querySelector("#week-caption").textContent =
    `${dateFormat.format(new Date(`${data.week_start}T00:00:00.000Z`))} – ${dateFormat.format(end)}`;
  releaseList.replaceChildren();
  if (data.releases.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = '<span class="empty-icon" aria-hidden="true">♫</span><h3>A quiet week</h3><p>No releases found for this week. Try another week or add an artist.</p>';
    releaseList.append(empty);
    return;
  }
  for (const release of data.releases) {
    const card = document.createElement("article");
    card.className = "release-card";
    const cover = document.createElement("a");
    cover.className = "cover";
    cover.href = release.permalink_url;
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
    const title = document.createElement("a");
    title.className = "release-title";
    title.href = release.permalink_url;
    title.target = "_blank";
    title.rel = "noreferrer";
    title.textContent = release.title;
    const artist = document.createElement("a");
    artist.className = "release-artist";
    artist.href = release.artist_url;
    artist.target = "_blank";
    artist.rel = "noreferrer";
    artist.textContent = release.artist_name;
    const meta = document.createElement("div");
    meta.className = "release-meta";
    meta.textContent = `${release.release_type === "album" ? "Album" : "Single"} · ${dateFormat.format(new Date(`${release.release_date}T00:00:00.000Z`))}${release.release_type === "album" ? ` · ${release.track_count} tracks` : ""}`;
    detail.append(title, artist, meta);
    const plays = document.createElement("div");
    plays.className = "plays";
    const count = document.createElement("strong");
    count.textContent = Number(release.playback_count).toLocaleString();
    const label = document.createElement("span");
    label.textContent = release.release_type === "album" ? "combined plays" : "plays";
    plays.append(count, label);
    card.append(cover, detail, plays);
    releaseList.append(card);
  }
}

async function refreshDashboard() {
  setMessage(document.querySelector("#artist-message"), "");
  setMessage(document.querySelector("#release-message"), "");
  await Promise.all([loadArtists(), loadReleases()]);
}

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
    setMessage(
      message,
      `Processed ${result.processed} artist${result.processed === 1 ? "" : "s"}; found ${releasesFound} recent releases. ${result.failed} failed.`,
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

syncButton.addEventListener("click", async () => {
  const message = document.querySelector("#sync-message");
  const resultsList = document.querySelector("#sync-results");
  syncButton.disabled = true;
  resultsList.replaceChildren();
  setMessage(message, "Syncing all tracked artists…");
  let cursor = "";
  let retryCount = 0;
  const outcomes = new Map();
  try {
    let hasMore = true;
    while (hasMore) {
      let result;
      try {
        result = await api(`/api/sync?after=${encodeURIComponent(cursor)}`, { method: "POST" });
      } catch (error) {
        if (!error.retryAfterSeconds || retryCount >= 5) throw error;
        retryCount += 1;
        setMessage(message, `SoundCloud rate limited the sync. Retrying in ${error.retryAfterSeconds} seconds…`);
        await new Promise((resolve) => setTimeout(resolve, error.retryAfterSeconds * 1000));
        continue;
      }
      for (const artist of result.results) {
        outcomes.set(artist.artist_id, artist);
      }
      if (result.retry_after_seconds) {
        if (retryCount >= 5) throw new Error("Sync paused after repeated SoundCloud rate limits. Try again later.");
        retryCount += 1;
        setMessage(message, `SoundCloud rate limited the sync. Retrying in ${result.retry_after_seconds} seconds…`);
        await new Promise((resolve) => setTimeout(resolve, result.retry_after_seconds * 1000));
      } else {
        retryCount = 0;
      }
      cursor = result.next_cursor;
      hasMore = result.has_more;
      setMessage(
        message,
        `Synced ${[...outcomes.values()].filter((item) => item.success).length} of ${result.total} artists so far…`,
      );
    }

    const synced = [...outcomes.values()].filter((item) => item.success).length;
    const failed = outcomes.size - synced;
    const releasesFound = [...outcomes.values()].reduce(
      (total, item) => total + (item.success ? item.releases_found || 0 : 0),
      0,
    );
    for (const artist of outcomes.values()) {
      if (artist.success) continue;
      const failure = document.createElement("li");
      failure.textContent = `${artist.username}: ${artist.error}`;
      resultsList.append(failure);
    }
    setMessage(
      message,
      synced + failed === 0
        ? "There are no artists to sync yet."
        : `Synced ${synced} artists; found ${releasesFound} recent releases. ${failed} failed.`,
      failed > 0,
    );
    if (failed === 0) resultsList.replaceChildren();
    await refreshDashboard();
  } catch (error) {
    setMessage(message, error.message, true);
  } finally {
    syncButton.disabled = false;
  }
});

document.querySelector("#week").addEventListener("change", loadReleases);
document.querySelector("#sort").addEventListener("change", loadReleases);
document.querySelector("#order").addEventListener("click", (event) => {
  sortOrder = sortOrder === "desc" ? "asc" : "desc";
  event.currentTarget.textContent = sortOrder === "desc" ? "↓" : "↑";
  event.currentTarget.setAttribute("aria-label", `Sort ${sortOrder === "desc" ? "descending" : "ascending"}`);
  loadReleases();
});

setCurrentWeek();
refreshDashboard().catch((error) => {
  setMessage(document.querySelector("#release-message"), error.message, true);
});
