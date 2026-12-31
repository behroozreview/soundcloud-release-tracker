import { cleanSoundCloudUrl } from "./soundcloud-url.js";
import "./navigation.js";
import { setupReleaseChart } from "./release-chart.js";

const songList = document.querySelector("#leaderboard-songs");
const yearSelect = document.querySelector("#leaderboard-year");
const title = document.querySelector("#leaderboard-title");
const caption = document.querySelector("#leaderboard-caption");
const message = document.querySelector("#leaderboard-message");
const dateFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const updatedFormat = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC",
});

async function api(path) {
  const response = await fetch(path);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Request failed.");
  return result;
}

function setMessage(text, isError = false) {
  message.textContent = text;
  message.classList.toggle("error", isError);
}

function setYearOptions(years, requestedYear) {
  yearSelect.replaceChildren(new Option("All time", "all"));
  if (requestedYear && !years.includes(requestedYear)) {
    yearSelect.add(new Option(requestedYear, requestedYear));
  }
  for (const year of years) yearSelect.add(new Option(year, year));
  yearSelect.value = requestedYear || "all";
}

function renderSongs(songs) {
  songList.replaceChildren();
  if (songs.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = '<span class="empty-icon" aria-hidden="true">♫</span><h3>No songs to rank yet</h3><p>Song counts will appear here as the catalog is collected.</p>';
    songList.append(empty);
    return;
  }

  for (const [index, song] of songs.entries()) {
    const card = document.createElement("article");
    card.className = "release-card leaderboard-card";

    const rank = document.createElement("span");
    rank.className = "leaderboard-rank";
    rank.textContent = String(index + 1).padStart(2, "0");

    const cover = document.createElement("a");
    cover.className = "cover";
    const songUrl = cleanSoundCloudUrl(song.permalink_url);
    cover.href = songUrl;
    cover.target = "_blank";
    cover.rel = "noreferrer";
    if (song.artwork_url) {
      const image = document.createElement("img");
      image.src = song.artwork_url.replace("-large", "-t300x300");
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
    artist.href = cleanSoundCloudUrl(song.artist_url);
    artist.target = "_blank";
    artist.rel = "noreferrer";
    artist.textContent = song.artist_name;
    const separator = document.createElement("span");
    separator.className = "release-separator";
    separator.textContent = " - ";
    const songTitle = document.createElement("a");
    songTitle.className = "release-title";
    songTitle.href = songUrl;
    songTitle.target = "_blank";
    songTitle.rel = "noreferrer";
    songTitle.textContent = song.title;
    titleRow.append(artist, separator, songTitle);

    const meta = document.createElement("div");
    meta.className = "release-meta";
    meta.textContent = dateFormat.format(new Date(`${song.release_date}T00:00:00.000Z`));
    detail.append(titleRow, meta);

    const plays = document.createElement("div");
    plays.className = "plays";
    const count = document.createElement("strong");
    count.textContent = Number(song.playback_count).toLocaleString();
    const label = document.createElement("span");
    label.textContent = "plays";
    plays.append(count, label);
    card.append(rank, cover, detail, plays);
    songList.append(card);
  }
}

async function loadLeaderboard() {
  const requestedYear = new URLSearchParams(window.location.search).get("year");
  const path = requestedYear
    ? `/api/leaderboard?year=${encodeURIComponent(requestedYear)}`
    : "/api/leaderboard";
  setMessage("");
  try {
    const data = await api(path);
    setYearOptions(data.years, data.year);
    title.textContent = data.year ? `${data.year} statistics` : "All-time statistics";
    caption.textContent = data.year
      ? `Ranked by current plays for songs released in ${data.year}.`
      : "Ranked by current SoundCloud plays.";
    if (data.updated_at) caption.textContent += ` Updated ${updatedFormat.format(new Date(data.updated_at))} UTC.`;
    renderSongs(data.songs);
  } catch (error) {
    songList.replaceChildren();
    setMessage(error.message, true);
  }
}

yearSelect.addEventListener("change", () => {
  const query = yearSelect.value === "all" ? "" : `?year=${encodeURIComponent(yearSelect.value)}`;
  window.history.replaceState(null, "", `/stats${query}`);
  loadLeaderboard();
});

setupReleaseChart();
loadLeaderboard();
