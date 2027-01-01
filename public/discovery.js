import { cleanSoundCloudUrl } from "./soundcloud-url.js";

const list = document.querySelector("#discovery-list");
const message = document.querySelector("#discovery-message");
const status = document.querySelector("#discovery-status");
const scan = document.querySelector("#discovery-scan");
const assess = document.querySelector("#discovery-assess");

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { ...(options.method && options.method !== "GET" ? { "Content-Type": "application/json" } : {}), ...options.headers },
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Request failed.");
  return result;
}

function showMessage(text, isError = false) {
  message.textContent = text;
  message.classList.toggle("error", isError);
}

async function loadCandidates() {
  const data = await api("/api/admin/discovery");
  assess.hidden = !data.ai_available;
  status.textContent = `${data.last_run ? `Last discovery scan: ${data.last_run} UTC.` : "Discovery runs daily; you can also start it once per day."} ${data.awaiting_verification} profiles await verification. ${data.ai_available ? "AI assessments are estimates and may be wrong." : `AI review is paused. ${data.ai_pause_reason || "The free plan could not be verified."}`}`;
  list.replaceChildren();
  if (!data.candidates.length) {
    const empty = document.createElement("p");
    empty.className = "discovery-details";
    empty.textContent = "No suggestions to review yet.";
    list.append(empty);
    return;
  }
  for (const candidate of data.candidates) {
    const item = document.createElement("article");
    item.className = "discovery-item";
    const info = document.createElement("div");
    info.className = "discovery-info";
    const name = document.createElement("a");
    name.className = "discovery-name";
    name.href = cleanSoundCloudUrl(candidate.permalink_url);
    name.target = "_blank";
    name.rel = "noreferrer";
    name.textContent = candidate.username;
    const details = document.createElement("p");
    details.className = "discovery-details";
    const followers = candidate.followers_count == null ? "Follower count unavailable" : `${Number(candidate.followers_count).toLocaleString()} followers`;
    const criteria = candidate.criteria_exempt
      ? "Suggested before current criteria"
      : `20+ public tracks · Recent release: ${candidate.recent_track_date} · Checked: ${candidate.eligibility_verified_at.slice(0, 10)} UTC`;
    details.textContent = `${followers} · ${criteria} · Related to ${candidate.sources.join(", ") || "a tracked artist"}`;
    info.append(name, details);
    if (candidate.description) {
      const description = document.createElement("p");
      description.className = "discovery-details discovery-description";
      description.textContent = candidate.description;
      info.append(description);
    }
    if (candidate.sample_title && candidate.sample_url) {
      const sample = document.createElement("p");
      sample.className = "discovery-details";
      sample.append("Recent track: ");
      const link = document.createElement("a");
      link.href = cleanSoundCloudUrl(candidate.sample_url);
      link.target = "_blank";
      link.rel = "noreferrer";
      link.textContent = candidate.sample_title;
      sample.append(link);
      info.append(sample);
    }
    if (candidate.ai_assessment && candidate.ai_reason) {
      const assessment = document.createElement("p");
      assessment.className = "discovery-details";
      assessment.textContent = `AI: ${candidate.ai_assessment} — ${candidate.ai_reason}`;
      info.append(assessment);
    }
    const actions = document.createElement("div");
    actions.className = "discovery-actions";
    for (const [action, label] of [["add", "Add"], ["dismiss", "Dismiss"]]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `discovery-action${action === "add" ? " discovery-add" : ""}`;
      button.textContent = label;
      button.addEventListener("click", async () => {
        for (const child of actions.children) child.disabled = true;
        showMessage("");
        try {
          const result = await api(`/api/admin/discovery/${encodeURIComponent(candidate.id)}/${action}`, { method: "POST" });
          if (action === "add") {
            document.dispatchEvent(new Event("artists:changed"));
            showMessage(result.release_sync_deferred ? "Artist added; releases will be collected after the follower threshold is met." : "Artist added to the watchlist.");
          }
          await loadCandidates();
        } catch (error) {
          showMessage(error.message, true);
          for (const child of actions.children) child.disabled = false;
        }
      });
      actions.append(button);
    }
    item.append(info, actions);
    list.append(item);
  }
}

scan.addEventListener("click", async () => {
  scan.disabled = true;
  showMessage("Finding related artists…");
  try {
    const result = await api("/api/admin/discovery/scan", { method: "POST" });
    showMessage(result.reason || `Checked ${result.scanned} artists and found ${result.candidates} possible matches. They will appear after verification.`);
    await loadCandidates();
  } catch (error) {
    showMessage(error.message, true);
  } finally {
    scan.disabled = false;
  }
});

assess.addEventListener("click", async () => {
  assess.disabled = true;
  showMessage("Reviewing suggestions…");
  try {
    const result = await api("/api/admin/discovery/assess", { method: "POST" });
    const summary = result.assessed ? `Reviewed ${result.assessed} suggestions with AI.` : "No suggestions were reviewed.";
    showMessage(result.reason ? `${summary} ${result.reason}` : summary);
    await loadCandidates();
  } catch (error) {
    showMessage(error.message, true);
  } finally {
    assess.disabled = false;
  }
});

loadCandidates().catch((error) => showMessage(error.message, true));
