import { afterEach, describe, expect, it, vi } from "vitest";
import { cachedStatistics } from "../src/statistics-cache";

function database() {
  const rows = new Map<string, string>();
  const db = {
    prepare(sql: string) {
      let params: unknown[] = [];
      return {
        bind(...values: unknown[]) { params = values; return this; },
        async first() {
          const key = String(params[0]);
          if (sql.includes("RETURNING value")) {
            const existing = rows.get(key);
            if (existing && Number.parseInt(existing, 10) > Number(params[2])) return null;
            rows.set(key, String(params[1]));
            return { value: params[1] };
          }
          const value = rows.get(key);
          return value === undefined ? null : { value };
        },
        async run() {
          const key = String(params[0]);
          if (sql.startsWith("INSERT") && (!sql.includes("WHERE EXISTS") || rows.get(String(params[2])) === params[3])) rows.set(key, String(params[1]));
          if (sql.startsWith("DELETE") && rows.get(key) === params[1]) rows.delete(key);
          return { meta: { changes: 1 } };
        },
      };
    },
  } as unknown as D1Database;
  return { db, rows };
}

afterEach(() => vi.useRealTimers());

describe("statistics snapshots", () => {
  it("reuses snapshots for seven days and refreshes them at expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T00:00:00Z"));
    const { db } = database();
    const calculate = vi.fn(async () => ["2026"]);
    const first = await cachedStatistics(db, "years", calculate);
    expect(await cachedStatistics(db, "years", calculate)).toEqual(first);
    expect(calculate).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2027-01-02T23:59:59Z"));
    expect(await cachedStatistics(db, "years", calculate)).toEqual(first);
    expect(calculate).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2027-01-03T00:00:00Z"));
    expect((await cachedStatistics(db, "years", calculate)).updatedAt).toBeGreaterThan(first.updatedAt);
    expect(calculate).toHaveBeenCalledTimes(2);
  });

  it("serves the old snapshot to concurrent visitors while refreshing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T00:00:00Z"));
    const { db } = database();
    const first = await cachedStatistics(db, "songs:all", async () => ["old"]);
    vi.setSystemTime(new Date("2027-01-03T00:00:00Z"));
    let finish!: (value: string[]) => void;
    const pending = cachedStatistics(db, "songs:all", () => new Promise<string[]>((resolve) => { finish = resolve; }));
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    const duplicate = vi.fn(async () => ["duplicate"]);
    expect(await cachedStatistics(db, "songs:all", duplicate)).toEqual(first);
    expect(duplicate).not.toHaveBeenCalled();
    finish(["new"]);
    expect((await pending).value).toEqual(["new"]);
  });

  it("does not let an expired refresh overwrite a newer snapshot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T00:00:00Z"));
    const { db } = database();
    let finish!: (value: string[]) => void;
    const oldRefresh = cachedStatistics(db, "years", () => new Promise<string[]>((resolve) => { finish = resolve; }));
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    vi.setSystemTime(new Date("2026-12-27T00:03:00Z"));
    await cachedStatistics(db, "years", async () => ["new"]);
    finish(["old"]);
    await oldRefresh;
    const calculate = vi.fn(async () => ["unexpected"]);
    expect((await cachedStatistics(db, "years", calculate)).value).toEqual(["new"]);
    expect(calculate).not.toHaveBeenCalled();
  });
});
