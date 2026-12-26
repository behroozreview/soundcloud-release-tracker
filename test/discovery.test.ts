import { beforeEach, describe, expect, it, vi } from "vitest";
import { runDiscovery } from "../src/discovery";
import { fetchRelatedArtists, getAccessToken } from "../src/soundcloud";

vi.mock("../src/soundcloud", () => ({
  getAccessToken: vi.fn(),
  fetchRelatedArtists: vi.fn(),
  SoundCloudError: class extends Error { status = 500; },
}));

beforeEach(() => vi.clearAllMocks());

describe("related artist discovery", () => {
  it("deduplicates tracked profiles, retains multiple sources, and runs at most once per day", async () => {
    const artists = [
      { id: "soundcloud:users:1", name: "Seed One", permalink_url: "https://soundcloud.com/one" },
      { id: "soundcloud:users:2", name: "Seed Two", permalink_url: "https://soundcloud.com/two" },
    ];
    const state = new Map<string, string>();
    const candidates = new Map<string, { status: string }>();
    const sources = new Set<string>();
    const candidate = { id: "soundcloud:users:3", name: "New", username: "New", permalink_url: "https://soundcloud.com/new?utm_source=x", avatar_url: null, description: "Artist" };
    vi.mocked(getAccessToken).mockResolvedValue("token");
    vi.mocked(fetchRelatedArtists).mockImplementation(async (id) => id === artists[0].id
      ? [candidate, { ...candidate, id: artists[1].id }, { ...candidate, id: "soundcloud:users:99", permalink_url: "https://soundcloud.com/two?utm_medium=api" }]
      : [candidate]);
    const db = {
      prepare: (sql: string) => {
        const statement = {
          bindings: [] as unknown[],
          bind(...values: unknown[]) { statement.bindings = values; return statement; },
          first: async () => {
            const key = sql.match(/key = '([^']+)'/)?.[1];
            return key && state.has(key) ? { value: state.get(key) } : null;
          },
          all: async () => ({ results: sql.includes("FROM artists") ? artists : [] }),
          run: async () => {
            if (sql.includes("INSERT INTO discovery_candidates")) {
              const id = String(statement.bindings[0]);
              if (!candidates.has(id)) candidates.set(id, { status: "pending" });
            }
            if (sql.includes("INSERT OR IGNORE INTO discovery_sources")) sources.add(`${statement.bindings[0]}:${statement.bindings[1]}`);
            if (sql.includes("INSERT INTO sync_state")) {
              const key = sql.match(/VALUES \('([^']+)'/)?.[1];
              if (key) state.set(key, String(statement.bindings[0]));
            }
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
      batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
        const result = [];
        for (const statement of statements) result.push(await statement.run());
        return result;
      },
    } as unknown as D1Database;
    const env = { DB: db, SOUNDCLOUD_CLIENT_ID: "id", SOUNDCLOUD_CLIENT_SECRET: "secret" };
    expect(await runDiscovery(env)).toEqual({ scanned: 2, candidates: 1, assessed: 0 });
    expect([...candidates.keys()]).toEqual([candidate.id]);
    expect(sources.size).toBe(2);
    expect(await runDiscovery(env)).toMatchObject({ scanned: 0, reason: "Discovery has already run today." });
    expect(fetchRelatedArtists).toHaveBeenCalledTimes(2);
  });
});
