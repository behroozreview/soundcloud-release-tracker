const svgNamespace = "http://www.w3.org/2000/svg";
const dayFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const countFormat = new Intl.NumberFormat();
const axisCountFormat = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

function svgElement(name, attributes = {}) {
  const element = document.createElementNS(svgNamespace, name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
  return element;
}

export function renderPlayHistory(container, snapshots, options = {}) {
  container.replaceChildren();
  const heading = document.createElement("p");
  heading.className = "history-heading";
  heading.textContent = "Play history";
  container.append(heading);

  if (!snapshots.length) {
    const empty = document.createElement("p");
    empty.className = "history-note";
    empty.textContent = "No play history is available. Recording began when this feature was enabled.";
    container.append(empty);
    return;
  }

  const spansYears = snapshots[0].snapshot_day.slice(0, 4) !== snapshots.at(-1).snapshot_day.slice(0, 4);
  const displayFormat = spansYears ? new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : dayFormat;
  const formatDay = (day) => displayFormat.format(new Date(`${day}T00:00:00Z`));
  const note = document.createElement("p");
  note.className = "history-note";
  note.textContent = snapshots.length === 1
    ? "One snapshot recorded. A line will appear after the next recorded scan."
    : "Cumulative plays when scanned. Dashed lines connect historical snapshots; daily gaps are left blank.";
  container.append(note);

  if (snapshots.length > 1) {
    const svg = svgElement("svg", { viewBox: "0 0 360 180", class: "history-chart", role: "img", "aria-label": `Play count history from ${formatDay(snapshots[0].snapshot_day)} to ${formatDay(snapshots.at(-1).snapshot_day)}. See recorded play counts below for details.` });
    const left = 48, right = 348, top = 14, bottom = 142;
    const start = Date.parse(`${snapshots[0].snapshot_day}T00:00:00Z`);
    const end = Date.parse(`${snapshots.at(-1).snapshot_day}T00:00:00Z`);
    const max = Math.max(1, ...snapshots.map((point) => point.playback_count));
    const x = (point) => left + (Date.parse(`${point.snapshot_day}T00:00:00Z`) - start) / Math.max(1, end - start) * (right - left);
    const y = (point) => bottom - (point.playback_count / max) * (bottom - top);
    for (const [value, position] of [[max, top], [0, bottom]]) {
      svg.append(svgElement("line", { x1: left, y1: position, x2: right, y2: position, class: "history-grid" }));
      const label = svgElement("text", { x: left - 8, y: position + 4, "text-anchor": "end", class: "history-axis" });
      label.textContent = axisCountFormat.format(value);
      svg.append(label);
    }
    // Historical points are connected with a dashed line; missing daily points remain gaps.
    for (let i = 1; i < snapshots.length; i++) {
      const previous = snapshots[i - 1], current = snapshots[i];
      const historical = previous.sample_type === "historical" || current.sample_type === "historical";
      if (historical || Date.parse(`${current.snapshot_day}T00:00:00Z`) - Date.parse(`${previous.snapshot_day}T00:00:00Z`) === 86_400_000) {
        const lineClass = current.snapshot_day === options.highlightDay ? "history-line history-line-flagged" : historical ? "history-line history-line-historical" : "history-line";
        svg.append(svgElement("line", { x1: x(previous), y1: y(previous), x2: x(current), y2: y(current), class: lineClass }));
      }
    }
    for (const point of snapshots) {
      const circle = svgElement("circle", { cx: x(point), cy: y(point), r: 4, class: "history-point" });
      const title = svgElement("title");
      title.textContent = `${formatDay(point.snapshot_day)}: ${countFormat.format(point.playback_count)} plays`;
      circle.append(title);
      svg.append(circle);
    }
    for (const [point, anchor] of [[snapshots[0], "start"], [snapshots.at(-1), "end"]]) {
      const label = svgElement("text", { x: x(point), y: 166, "text-anchor": anchor, class: "history-axis" });
      label.textContent = formatDay(point.snapshot_day);
      svg.append(label);
    }
    container.append(svg);
  }

  const details = document.createElement("details");
  details.className = "history-details";
  const summary = document.createElement("summary");
  summary.textContent = "Recorded play counts";
  const list = document.createElement("ul");
  for (const point of snapshots) {
    const item = document.createElement("li");
    item.textContent = `${point.snapshot_day}: ${countFormat.format(point.playback_count)} plays`;
    list.append(item);
  }
  details.append(summary, list);
  container.append(details);
}
