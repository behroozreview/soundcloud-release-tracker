export function normalizeSearch(value) {
  return String(value ?? "").normalize("NFKC").toLowerCase().trim();
}

export function matchesRelease(release, query) {
  const search = normalizeSearch(query);
  if (!search) return true;
  const fields = [release.artist_name, release.title, ...(release.tracks ?? []).map((track) => track.title)];
  return fields.some((field) => normalizeSearch(field).includes(search));
}

export function matchesReleaseType(release, type) {
  return type === "all" || (type === "single" && release.release_type === "single") ||
    (type === "collection" && release.release_type === "album");
}
