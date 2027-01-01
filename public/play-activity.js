import { renderPlayHistory } from "./play-history.js";
import { cleanSoundCloudUrl } from "./soundcloud-url.js";

const list = document.querySelector("#play-activity-list");
const message = document.querySelector("#play-activity-message");
const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

async function api(path, options = {}) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Request failed.");
  return data;
}

function showMessage(text, isError = false) {
  message.textContent = text;
  message.classList.toggle("error", isError);
}

async function loadFlags() {
  const { flags } = await api("/api/admin/play-activity");
  list.replaceChildren();
  if (!flags.length) {
    const empty = document.createElement("p");
    empty.className = "discovery-details";
    empty.textContent = "No unusual activity awaiting review in the past 28 days.";
    list.append(empty);
    return;
  }
  for (const flag of flags) {
    const item = document.createElement("article");
    item.className = "discovery-item";
    const info = document.createElement("div");
    info.className = "discovery-info";
    const name = document.createElement("a");
    name.className = "discovery-name";
    name.href = cleanSoundCloudUrl(flag.permalink_url);
    name.target = "_blank";
    name.rel = "noreferrer";
    name.textContent = `${flag.artist_name} – ${flag.title}`;
    const details = document.createElement("p");
    details.className = "discovery-details";
    const difference = flag.current_count - flag.previous_count;
    const delta = `${difference >= 0 ? "+" : "−"}${numberFormat.format(Math.abs(difference))}`;
    const baseline = flag.baseline_daily === null ? "" : ` · Earlier median: ${numberFormat.format(flag.baseline_daily)} plays/day across ${flag.baseline_intervals} intervals`;
    details.textContent = `${flag.kind === "jump" ? "Unusual increase" : "Count decrease"}: ${delta} plays over ${flag.elapsed_hours.toFixed(1)} hours (${flag.previous_day}–${flag.snapshot_day} UTC)${baseline}.`;
    const caveat = document.createElement("p");
    caveat.className = "discovery-details";
    caveat.textContent = flag.release_type === "album" ? "Collection totals can change when track data or the track list changes." : "Play counts can change for many legitimate reasons.";
    const historyDetails = document.createElement("details");
    historyDetails.className = "history-details";
    const summary = document.createElement("summary");
    summary.textContent = "View play history";
    const history = document.createElement("div");
    historyDetails.append(summary, history);
    let loaded = false;
    historyDetails.addEventListener("toggle", async () => {
      if (!historyDetails.open || loaded) return;
      history.textContent = "Loading play history…";
      try {
        const data = await api(`/api/admin/live/releases/${encodeURIComponent(flag.release_id)}/play-history`);
        const end = Date.parse(`${flag.snapshot_day}T00:00:00Z`);
        const snapshots = data.snapshots.filter((snapshot) => snapshot.sample_type === "daily" && Date.parse(`${snapshot.snapshot_day}T00:00:00Z`) >= end - 27 * 86_400_000 && snapshot.snapshot_day <= flag.snapshot_day);
        renderPlayHistory(history, snapshots, { highlightDay: flag.snapshot_day });
        loaded = true;
      } catch (error) { history.textContent = error.message || "Could not load play history."; }
    });
    info.append(name, details, caveat, historyDetails);
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "discovery-action";
    dismiss.textContent = "Dismiss";
    dismiss.addEventListener("click", async () => {
      dismiss.disabled = true;
      try {
        await api("/api/admin/play-activity/dismiss", { method: "POST", headers: { "Content-type": "application/json" }, body: JSON.stringify({ release_id: flag.release_id, snapshot_day: flag.snapshot_day, kind: flag.kind }) });
        showMessage("Activity dismissed.");
        await loadFlags();
      } catch (error) { showMessage(error.message, true); dismiss.disabled = false; }
    });
    item.append(info, dismiss);
    list.append(item);
  }
}
loadFlags().catch((error) => showMessage(error.message, true));
