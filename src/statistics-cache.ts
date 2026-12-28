const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LEASE_MS = 2 * 60 * 1000;
const PREFIX = "statistics_cache:v1:";

interface CachedValue<T> {
  updatedAt: number;
  value: T;
}

export class StatisticsCacheBusy extends Error {}

async function readCache<T>(db: D1Database, key: string): Promise<CachedValue<T> | null> {
  const row = await db.prepare("SELECT value FROM sync_state WHERE key = ?").bind(PREFIX + key).first<{ value: string }>();
  if (!row) return null;
  try {
    const cached = JSON.parse(row.value) as CachedValue<T>;
    return cached && Number.isFinite(cached.updatedAt) && cached.value !== undefined ? cached : null;
  } catch {
    return null;
  }
}

// Store shared snapshots in D1 so visitors in different regions reuse the same result.
export async function cachedStatistics<T>(db: D1Database, key: string, calculate: () => Promise<T>): Promise<CachedValue<T>> {
  const cached = await readCache<T>(db, key);
  const now = Date.now();
  if (cached && cached.updatedAt <= now && now - cached.updatedAt < CACHE_TTL_MS) return cached;

  const leaseKey = `${PREFIX}lease:${key}`;
  const lease = `${now + LEASE_MS}:${crypto.randomUUID()}`;
  const claim = await db.prepare(
    `INSERT INTO sync_state (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value
     WHERE CAST(sync_state.value AS INTEGER) <= ? RETURNING value`,
  ).bind(leaseKey, lease, now).first<{ value: string }>();
  if (!claim) {
    if (cached) return cached;
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const current = await readCache<T>(db, key);
      if (current) return current;
    }
    throw new StatisticsCacheBusy("Statistics are being prepared. Please try again shortly.");
  }
  try {
    // Another request may have finished between the first read and claiming the lease.
    const latest = await readCache<T>(db, key);
    if (latest && latest.updatedAt <= Date.now() && Date.now() - latest.updatedAt < CACHE_TTL_MS) return latest;
    const value = await calculate();
    const result = { updatedAt: Date.now(), value };
    await db.prepare(
      `INSERT INTO sync_state (key, value)
       SELECT ?, ? WHERE EXISTS (SELECT 1 FROM sync_state WHERE key = ? AND value = ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).bind(PREFIX + key, JSON.stringify(result), leaseKey, lease).run();
    return result;
  } catch (error) {
    if (cached) {
      console.error("Statistics refresh failed; serving the previous snapshot:", error);
      return cached;
    }
    throw error;
  } finally {
    await db.prepare("DELETE FROM sync_state WHERE key = ? AND value = ?").bind(leaseKey, lease).run();
  }
}
