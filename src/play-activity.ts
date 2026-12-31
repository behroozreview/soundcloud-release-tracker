export interface DailySnapshot {
  snapshot_day: string;
  playback_count: number;
  collected_at: string;
  sample_type: string;
}

export interface ActivityFlag {
  kind: "jump" | "decrease";
  previous_day: string;
  previous_count: number;
  current_count: number;
  elapsed_hours: number;
  baseline_daily: number | null;
  baseline_intervals: number;
}

// Daily snapshots taken at different times are comparable only over similar intervals.
function interval(previous: DailySnapshot, current: DailySnapshot) {
  if (previous.sample_type !== "daily" || current.sample_type !== "daily") return null;
  if (Date.parse(`${current.snapshot_day}T00:00:00Z`) - Date.parse(`${previous.snapshot_day}T00:00:00Z`) !== 86_400_000) return null;
  const hours = (Date.parse(current.collected_at) - Date.parse(previous.collected_at)) / 3_600_000;
  if (!Number.isFinite(hours) || hours < 18 || hours > 30) return null;
  return { hours, delta: current.playback_count - previous.playback_count };
}

export function detectPlayActivity(snapshots: DailySnapshot[]): ActivityFlag | null {
  if (snapshots.length < 2) return null;
  const previous = snapshots[snapshots.length - 2];
  const current = snapshots[snapshots.length - 1];
  const latest = interval(previous, current);
  if (!latest) return null;
  const base = {
    previous_day: previous.snapshot_day,
    previous_count: previous.playback_count,
    current_count: current.playback_count,
    elapsed_hours: latest.hours,
  };
  // Large downward adjustments are useful context even before a baseline exists.
  if (latest.delta <= -500 && -latest.delta >= previous.playback_count * 0.1) {
    return { ...base, kind: "decrease", baseline_daily: null, baseline_intervals: 0 };
  }
  const rates: number[] = [];
  for (let i = 1; i < snapshots.length - 1; i++) {
    const sample = interval(snapshots[i - 1], snapshots[i]);
    if (sample && sample.delta >= 0) rates.push(sample.delta * 24 / sample.hours);
  }
  if (rates.length < 3) return null;
  rates.sort((a, b) => a - b);
  const middle = Math.floor(rates.length / 2);
  const median = rates.length % 2 ? rates[middle] : (rates[middle - 1] + rates[middle]) / 2;
  const dailyRate = latest.delta * 24 / latest.hours;
  if (latest.delta < 500 || dailyRate < 5 * Math.max(median, 10)) return null;
  return { ...base, kind: "jump", baseline_daily: median, baseline_intervals: rates.length };
}

export async function inspectNewSnapshot(db: D1Database, releaseId: string, snapshotDay: string, detectedAt: string): Promise<void> {
  const state = await db.prepare("SELECT processed_through FROM play_activity_state WHERE release_id = ?")
    .bind(releaseId).first<{ processed_through: string }>();
  const rows = await db.prepare(
    `SELECT snapshot_day, playback_count, collected_at, sample_type FROM release_play_snapshots
     WHERE release_id = ? AND sample_type = 'daily' AND snapshot_day >= date(?, '-27 days') AND snapshot_day <= ?
     ORDER BY snapshot_day ASC`,
  ).bind(releaseId, snapshotDay, snapshotDay).all<DailySnapshot>();
  if (rows.results.at(-1)?.snapshot_day !== snapshotDay) return;
  const statements: D1PreparedStatement[] = [];
  for (let i = 1; i < rows.results.length; i++) {
    const day = rows.results[i].snapshot_day;
    if (state && day <= state.processed_through) continue;
    const flag = detectPlayActivity(rows.results.slice(0, i + 1));
    if (!flag) continue;
    statements.push(db.prepare(
      `INSERT OR IGNORE INTO play_activity_flags
        (release_id, snapshot_day, kind, previous_day, previous_count, current_count, elapsed_hours, baseline_daily, baseline_intervals, detected_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(releaseId, day, flag.kind, flag.previous_day, flag.previous_count, flag.current_count,
      flag.elapsed_hours, flag.baseline_daily, flag.baseline_intervals, detectedAt));
  }
  statements.push(db.prepare(
    `INSERT INTO play_activity_state (release_id, processed_through) VALUES (?, ?)
     ON CONFLICT(release_id) DO UPDATE SET processed_through = excluded.processed_through
     WHERE excluded.processed_through > play_activity_state.processed_through`,
  ).bind(releaseId, snapshotDay));
  await db.batch(statements);
}
