const svgNamespace = "http://www.w3.org/2000/svg";
const numberFormat = new Intl.NumberFormat();
const compactFormat = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const updatedFormat = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC",
});

export function buildReleaseSeries(points, year) {
  const counts = new Map(points.map(({ period, count }) => [period, Number(count)]));
  if (year !== null) {
    return Array.from({ length: 12 }, (_, index) => {
      const period = `${year}-${String(index + 1).padStart(2, "0")}`;
      return { period, count: counts.get(period) || 0 };
    });
  }
  const years = [...counts.keys()].filter((period) => /^\d{4}$/.test(period)).map(Number).sort((a, b) => a - b);
  if (!years.length) return [];
  return Array.from({ length: years[years.length - 1] - years[0] + 1 }, (_, index) => {
    const period = String(years[0] + index);
    return { period, count: counts.get(period) || 0 };
  });
}

function svgElement(tag, attributes = {}) {
  const element = document.createElementNS(svgNamespace, tag);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
  return element;
}

function monthLabel(period) {
  return new Intl.DateTimeFormat(undefined, { month: "short", timeZone: "UTC" })
    .format(new Date(`${period}-01T00:00:00Z`));
}

export function setupReleaseChart() {
  const chart = document.querySelector("#release-chart");
  const title = document.querySelector("#release-chart-title");
  const caption = document.querySelector("#release-chart-caption");
  const back = document.querySelector("#release-chart-back");
  const message = document.querySelector("#release-chart-message");
  let requestVersion = 0;

  function render(points, year) {
    chart.replaceChildren();
    const series = buildReleaseSeries(points, year);
    if (!series.length) {
      chart.textContent = "No releases to chart yet.";
      return;
    }
    const width = Math.max(600, series.length * 60 + 70);
    const left = 54;
    const right = 16;
    const plotWidth = width - left - right;
    const top = 14;
    const bottom = 154;
    const maximum = Math.max(1, ...series.map((point) => point.count));
    const step = plotWidth / series.length;
    const x = (index) => left + (index + 0.5) * step;
    const y = (count) => bottom - count / maximum * (bottom - top);
    const wrapper = document.createElement("div");
    wrapper.className = "release-chart-inner";
    wrapper.style.width = `${width}px`;
    const svg = svgElement("svg", { viewBox: `0 0 ${width} 165`, role: "img", "aria-label": year === null ? "Releases per year. Select a year below for monthly counts." : `Releases per month in ${year}.` });
    for (const fraction of [0, 0.5, 1]) {
      const value = maximum * fraction;
      const line = svgElement("line", { x1: left, x2: width - right, y1: y(value), y2: y(value), class: "release-chart-grid" });
      const label = svgElement("text", { x: left - 8, y: y(value) + 4, "text-anchor": "end", class: "release-chart-tick" });
      label.textContent = compactFormat.format(value);
      svg.append(line, label);
    }
    svg.append(svgElement("polyline", { points: series.map((point, index) => `${x(index)},${y(point.count)}`).join(" "), class: "release-chart-line" }));
    const labels = document.createElement("div");
    labels.className = "release-chart-labels";
    labels.style.paddingLeft = `${left}px`;
    labels.style.paddingRight = `${right}px`;
    labels.style.gridTemplateColumns = `repeat(${series.length}, 1fr)`;
    for (const [index, point] of series.entries()) {
      const name = year === null ? point.period : monthLabel(point.period);
      const description = `${name}: ${numberFormat.format(point.count)} releases`;
      const circle = svgElement("circle", { cx: x(index), cy: y(point.count), r: 4, class: year === null ? "release-chart-point is-selectable" : "release-chart-point" });
      const tooltip = svgElement("title");
      tooltip.textContent = description;
      circle.append(tooltip);
      if (year === null) circle.addEventListener("click", () => load(point.period));
      svg.append(circle);
      const label = document.createElement(year === null ? "button" : "span");
      const periodName = document.createElement("span");
      periodName.textContent = name;
      const count = document.createElement("strong");
      count.textContent = numberFormat.format(point.count);
      label.append(periodName, count);
      if (year === null) {
        label.type = "button";
        label.setAttribute("aria-label", `${description}. Show monthly breakdown.`);
        label.addEventListener("click", () => load(point.period));
      } else {
        label.title = description;
        label.setAttribute("aria-label", description);
      }
      labels.append(label);
    }
    wrapper.append(svg, labels);
    chart.append(wrapper);
    chart.scrollLeft = year === null ? chart.scrollWidth : 0;
  }

  async function load(year = null) {
    const version = ++requestVersion;
    title.textContent = year === null ? "Releases by year" : `Releases by month in ${year}`;
    caption.textContent = year === null
      ? "Singles and collections count as one release each. Select a year to see its months."
      : "Singles and collections count as one release each.";
    back.hidden = year === null;
    chart.replaceChildren();
    message.textContent = "Loading release activity…";
    message.classList.remove("error");
    try {
      const query = year === null ? "" : `?year=${encodeURIComponent(year)}`;
      const response = await fetch(`/api/statistics/release-counts${query}`);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not load release activity.");
      if (version !== requestVersion) return;
      render(result.points, year);
      message.textContent = `Updated ${updatedFormat.format(new Date(result.updated_at))} UTC · Refreshes every 7 days`;
    } catch (error) {
      if (version !== requestVersion) return;
      message.textContent = error.message || "Could not load release activity.";
      message.classList.add("error");
    }
  }
  back.addEventListener("click", () => load());
  load();
}
