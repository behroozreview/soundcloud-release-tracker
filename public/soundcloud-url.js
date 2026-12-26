export function cleanSoundCloudUrl(value) {
  try {
    const url = new URL(value);
    if (url.hostname !== "soundcloud.com" && !url.hostname.endsWith(".soundcloud.com")) return value;
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith("utm_")) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return value;
  }
}
