import { describe, expect, it } from "vitest";
import { detectPlayActivity, inspectNewSnapshot, type DailySnapshot } from "../src/play-activity";

function samples(counts: number[]): DailySnapshot[] {
  return counts.map((playback_count, index) => {
    const day = String(index + 1).padStart(2, "0");
    return { snapshot_day: `2026-12-${day}`, collected_at: `2026-12-${day}T08:00:00.000Z`, playback_count, sample_type: "daily" };
  });
}

describe("play activity detection", () => {
  it("flags a large jump against at least three earlier daily intervals", () => {
    const result = detectPlayActivity(samples([100, 200, 300, 400, 2000]));
    expect(result).toMatchObject({ kind: "jump", previous_count: 400, current_count: 2000, baseline_daily: 100, baseline_intervals: 3 });
    expect(detectPlayActivity(samples([100, 200, 300, 2000]))).toBeNull();
    expect(detectPlayActivity(samples([1, 2, 3, 4, 20]))).toBeNull();
  });

  it("normalizes for actual collection time and rejects gaps or historical samples", () => {
    const points = samples([100, 200, 300, 400, 1100]);
    points[4].collected_at = "2026-12-05T14:00:00.000Z";
    expect(detectPlayActivity(points)?.kind).toBe("jump");
    points[4].collected_at = "2026-12-05T15:00:00.000Z";
    expect(detectPlayActivity(points)).toBeNull();
    points[4].collected_at = "2026-12-05T08:00:00.000Z";
    points[3].sample_type = "historical";
    expect(detectPlayActivity(points)).toBeNull();
    points[3].sample_type = "daily";
    points[3].snapshot_day = "2026-12-02";
    expect(detectPlayActivity(points)).toBeNull();
  });

  it("flags substantial decreases without requiring a baseline", () => {
    expect(detectPlayActivity(samples([5000, 4000]))).toMatchObject({ kind: "decrease", baseline_daily: null });
    expect(detectPlayActivity(samples([100000, 99000]))).toBeNull();
    expect(detectPlayActivity(samples([1000, 800]))).toBeNull();
  });

  it("backfills recent unprocessed intervals once and preserves the cursor", async () => {
    const rows = samples([100, 200, 300, 400, 2000, 2100]);
    const recorded: Array<{ sql: string; args: unknown[] }> = [];
    let processed: string | null = null;
    const db = {
      prepare(sql: string) {
        let args: unknown[] = [];
        return {
          bind(...values: unknown[]) { args = values; return this; },
          async first() { return processed ? { processed_through: processed } : null; },
          async all() { return { results: rows }; },
          sql, get args() { return args; },
        };
      },
      async batch(statements: Array<{ sql: string; args: unknown[] }>) {
        for (const statement of statements) {
          recorded.push({ sql: statement.sql, args: statement.args });
          if (statement.sql.includes("INSERT INTO play_activity_state")) processed = String(statement.args[1]);
        }
        return [];
      },
    } as unknown as D1Database;
    await inspectNewSnapshot(db, "track:1", "2026-12-06", "2026-12-06T08:00:00Z");
    expect(recorded.filter((s) => s.sql.includes("INSERT OR IGNORE INTO play_activity_flags"))).toHaveLength(1);
    expect(recorded[0].args.slice(0, 3)).toEqual(["track:1", "2026-12-05", "jump"]);
    recorded.length = 0;
    await inspectNewSnapshot(db, "track:1", "2026-12-06", "2026-12-06T08:00:00Z");
    expect(recorded.filter((s) => s.sql.includes("play_activity_flags"))).toHaveLength(0);
  });
});
