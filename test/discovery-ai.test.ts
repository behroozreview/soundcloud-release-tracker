import { afterEach, describe, expect, it, vi } from "vitest";
import { assessDiscoveryCandidates, canUseDiscoveryAi, inspectDiscoveryAi } from "../src/discovery-ai";

const account = "a".repeat(32);
const ai = { run: vi.fn() } as unknown as Ai;
const db = { prepare: vi.fn(() => { throw new Error("Database must not be accessed"); }) } as unknown as D1Database;
const env = {
  DB: db,
  AI: ai,
  DISCOVERY_BILLING_READ_TOKEN: "read-only-token",
  DISCOVERY_CLOUDFLARE_ACCOUNT_ID: account,
  DISCOVERY_FREE_PLAN_CONFIRMED: "true",
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("discovery AI free-plan safeguard", () => {
  it("never invokes AI when the billing token is missing", async () => {
    expect(await assessDiscoveryCandidates({ ...env, DISCOVERY_BILLING_READ_TOKEN: undefined })).toEqual({ assessed: 0, reason: expect.stringContaining("paused") });
    expect(await inspectDiscoveryAi({ ...env, DISCOVERY_BILLING_READ_TOKEN: undefined })).toEqual({
      available: false, reason: "The billing-read token is not configured.",
    });
    expect(ai.run).not.toHaveBeenCalled();
  });

  it("rejects paid Workers subscriptions even on a later page", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const page = new URL(String(input)).searchParams.get("page");
      return Response.json({ success: true, result: page === "1" ? [{ rate_plan: { id: "OTHER" } }] : [{ rate_plan: { id: "WORKERS_PAID" } }], result_info: { page: Number(page), per_page: 1, count: 1, total_count: 2 } });
    }));
    expect(await assessDiscoveryCandidates(env)).toEqual({ assessed: 0, reason: expect.stringContaining("paused") });
    expect(ai.run).not.toHaveBeenCalled();
    expect((await inspectDiscoveryAi(env)).reason).toContain("paid or unrecognized");
  });

  it("fails closed when billing access is denied or malformed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 403 })));
    expect(await canUseDiscoveryAi(env)).toBe(false);
    expect(await inspectDiscoveryAi(env)).toEqual({ available: false, reason: expect.stringContaining("HTTP 403") });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true, result: [] })));
    expect(await canUseDiscoveryAi(env)).toBe(false);
    expect(await inspectDiscoveryAi(env)).toEqual({ available: false, reason: expect.stringContaining("did not return pagination metadata") });
  });

  it("identifies a mismatched page count without revealing billing data", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true,
      result: [{ rate_plan: { id: "PRIVATE_PLAN_NAME" } }],
      result_info: { page: 1, per_page: 50, count: 0, total_count: 1 },
    })));
    const status = await inspectDiscoveryAi(env);
    expect(status.available).toBe(false);
    expect(status.reason).toContain("page count does not match");
    expect(status.reason).not.toContain("PRIVATE_PLAN_NAME");
    expect(ai.run).not.toHaveBeenCalled();
  });

  it("reports only numeric billing error codes without exposing the response body", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ errors: [
      { code: 1234, message: "read-only-token" }, { code: "read-only-token" },
    ] }, { status: 400 })));
    const status = await inspectDiscoveryAi(env);
    expect(status.available).toBe(false);
    expect(status.reason).toContain("HTTP 400 (error 1234)");
    expect(status.reason).not.toContain("read-only-token");
    expect(ai.run).not.toHaveBeenCalled();
  });

  it("accepts a complete free-plan subscription response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true, result: [{ rate_plan: { id: "WORKERS_FREE" } }], result_info: { page: 1, per_page: 50, count: 1, total_count: 1 } })));
    expect(await canUseDiscoveryAi(env)).toBe(true);
  });

  it("accepts an explicitly empty subscription list on the confirmed free account", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true, result: [], result_info: { page: 1, per_page: 50, count: 0, total_count: 0 } })));
    expect(await canUseDiscoveryAi(env)).toBe(true);
  });

  it("checks every page when the billing API omits the total count", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const page = Number(new URL(String(input)).searchParams.get("page"));
      return Response.json({ success: true, result: page === 1 ? [{ id: "first", rate_plan: { id: "OTHER" } }] : [], result_info: { page, per_page: 1, count: page === 1 ? 1 : 0 } });
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await canUseDiscoveryAi(env)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects a paid plan on a later page without a total count", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const page = Number(new URL(String(input)).searchParams.get("page"));
      return Response.json({ success: true, result: [{ id: String(page), rate_plan: { id: page === 1 ? "OTHER" : "WORKERS_PAID" } }], result_info: { page, per_page: 1, count: 1 } });
    }));
    expect(await assessDiscoveryCandidates(env)).toEqual({ assessed: 0, reason: expect.stringContaining("paused") });
    expect(ai.run).not.toHaveBeenCalled();
  });

  it("fails closed on repeated pages or an invalid total count", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const page = Number(new URL(String(input)).searchParams.get("page"));
      return Response.json({ success: true, result: [{ id: "same", rate_plan: { id: "OTHER" } }], result_info: { page, per_page: 1, count: 1 } });
    }));
    expect((await inspectDiscoveryAi(env)).reason).toContain("repeated subscription identifiers");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true, result: [], result_info: { page: 1, per_page: 50, count: 0, total_count: -1 } })));
    expect((await inspectDiscoveryAi(env)).reason).toContain("valid total subscription count");
    expect(ai.run).not.toHaveBeenCalled();
  });

  it("accepts Cloudflare chat completions and does not impose a daily attempt cap", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true, result: [], result_info: { page: 1, per_page: 50, count: 0, total_count: 0 } })));
    const saved: unknown[][] = [];
    const realDb = {
      prepare: (sql: string) => {
        if (sql.includes("discovery_ai_attempts")) throw new Error("An app-level daily cap must not be used");
        const statement = {
          bindings: [] as unknown[],
          bind(...values: unknown[]) { statement.bindings = values; return statement; },
          all: async () => ({ results: Array.from({ length: 7 }, (_, index) => ({ id: String(index), username: "artist", description: "Persian rap" })) }),
          run: async () => { if (sql.startsWith("UPDATE discovery_candidates")) saved.push(statement.bindings); return { meta: { changes: 1 } }; },
        };
        return statement;
      },
    } as unknown as D1Database;
    const model = { run: vi.fn(async () => ({ choices: [{ message: { content: JSON.stringify({ assessment: "likely relevant", reason: "The profile mentions Persian rap." }) } }] })) } as unknown as Ai;
    expect(await assessDiscoveryCandidates({ ...env, DB: realDb, AI: model })).toEqual({ assessed: 7 });
    expect(model.run).toHaveBeenCalledTimes(7);
    expect(model.run).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ chat_template_kwargs: { enable_thinking: false } }));
    expect(saved).toHaveLength(7);
    expect(saved[0]).toEqual(["likely relevant", "The profile mentions Persian rap.", "0"]);
  });

  it("reports an invalid model response instead of claiming a daily limit", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true, result: [], result_info: { page: 1, per_page: 50, count: 0, total_count: 0 } })));
    const realDb = { prepare: () => ({ all: async () => ({ results: [{ id: "1", username: "artist", description: null }] }) }) } as unknown as D1Database;
    const model = { run: vi.fn(async () => ({ choices: [{ message: { content: "invalid JSON" } }] })) } as unknown as Ai;
    expect(await assessDiscoveryCandidates({ ...env, DB: realDb, AI: model })).toEqual({ assessed: 0, reason: expect.stringContaining("invalid review") });
  });

  it("reports a truncated response without exposing model output", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true, result: [], result_info: { page: 1, per_page: 50, count: 0, total_count: 0 } })));
    const realDb = { prepare: () => ({ all: async () => ({ results: [{ id: "1", username: "artist", description: null }] }) }) } as unknown as D1Database;
    const model = { run: vi.fn(async () => ({ choices: [{ finish_reason: "length", message: { content: "sensitive partial text" } }] })) } as unknown as Ai;
    const result = await assessDiscoveryCandidates({ ...env, DB: realDb, AI: model });
    expect(result.reason).toContain("output limit");
    expect(result.reason).not.toContain("sensitive");
  });
});
