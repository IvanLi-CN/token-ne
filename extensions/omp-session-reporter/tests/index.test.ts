import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

const SESSION = "0193f0c2-7b1a-7c3e-9f00-000000000006";

let settingsRecord: Record<string, unknown> = {};
mock.module("@oh-my-pi/pi-coding-agent", () => ({
  getPluginSettings: async () => settingsRecord,
}));
const { default: tokenNeSessionReporter } = await import("../src/index");

type Handler = (event: unknown, ctx: Record<string, unknown>) => unknown;

interface SentRequest {
  url: string;
  authorization: string | null;
  body: Record<string, unknown>;
}

const originalFetch = globalThis.fetch;
let sent: SentRequest[] = [];
let fetchGate: Promise<void> | null = null;

function makeCtx(overrides: Record<string, unknown> = {}) {
  const intervals: Array<{ fn: () => void; ms: number }> = [];
  const cleared: unknown[] = [];
  const ctx: Record<string, unknown> = {
    cwd: "/work/project",
    sessionManager: { getSessionId: () => SESSION, titleSource: "user" },
    model: { id: "atlas-1", provider: "token-ne" },
    getContextUsage: () => ({ tokens: 1200, limit: 200000 }),
    setInterval: (fn: () => void, ms: number) => {
      intervals.push({ fn, ms });
      return "timer-1";
    },
    clearTimer: (handle: unknown) => {
      cleared.push(handle);
    },
    ...overrides,
  };
  return { ctx, intervals, cleared };
}

function setup() {
  const handlers = new Map<string, Handler>();
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
    },
    getSessionName: () => "Fix login",
    getThinkingLevel: () => "high",
    logger: { debug: () => {} },
  };
  tokenNeSessionReporter(pi as never);
  const invoke = (event: string, ctx: Record<string, unknown>) => {
    const handler = handlers.get(event);
    if (!handler) throw new Error(`missing handler ${event}`);
    return handler({}, ctx);
  };
  return { handlers, invoke };
}

beforeEach(() => {
  settingsRecord = {
    gateway_url: "https://gateway.example.com/",
    system_api_key: "tn_key",
    report_title: true,
    report_cwd: true,
  };
  sent = [];
  fetchGate = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (fetchGate) await fetchGate;
    const headers = new Headers(init?.headers);
    sent.push({
      url: String(input),
      authorization: headers.get("Authorization"),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return new Response(null, { status: 202 });
  }) as typeof fetch;
  delete process.env.TOKENNE_URL;
  delete process.env.TOKENNE_SYSTEM_API_KEY;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.TOKENNE_URL;
  delete process.env.TOKENNE_SYSTEM_API_KEY;
});

describe("token-ne OMP extension handlers", () => {
  test("registers the expected session lifecycle hooks", () => {
    const { handlers } = setup();
    expect([...handlers.keys()]).toEqual([
      "session_start",
      "turn_end",
      "agent_end",
      "session_switch",
      "session_branch",
      "session_shutdown",
    ]);
  });

  test("reads plugin settings and reports active then ended with metadata only", async () => {
    const { invoke } = setup();
    const { ctx, intervals, cleared } = makeCtx();
    await invoke("session_start", ctx);
    expect(intervals).toHaveLength(1);
    expect(intervals[0]?.ms).toBe(30_000);
    await invoke("session_shutdown", ctx);

    expect(cleared).toEqual(["timer-1"]);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.url).toBe("https://gateway.example.com/api/conversation-reports");
    expect(sent[0]?.authorization).toBe("Bearer tn_key");
    expect(sent.map((item) => item.body.status)).toEqual(["active", "ended"]);
    expect(sent[0]?.body.omp_session_id).toBe(SESSION);
    expect(sent[0]?.body.title).toBe("Fix login");
    expect(sent[0]?.body.cwd).toBe("project");
    expect(sent[0]?.body.model).toBe("atlas-1");
    expect(sent[0]?.body.provider).toBe("token-ne");
    expect(sent[0]?.body.metadata).toEqual({ context_used: 1200, context_window: 200000 });
  });

  test("does not start a heartbeat or report when settings are absent", async () => {
    settingsRecord = {};
    const { invoke } = setup();
    const { ctx, intervals } = makeCtx();
    await invoke("session_start", ctx);
    await invoke("session_shutdown", ctx);
    expect(intervals).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  test("skips subagent sessions", async () => {
    const { invoke } = setup();
    const { ctx, intervals } = makeCtx({ agent: { kind: "sub", name: "researcher" } });
    await invoke("session_start", ctx);
    await invoke("turn_end", ctx);
    await invoke("agent_end", ctx);
    await invoke("session_shutdown", ctx);
    expect(intervals).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  test("flushes an ended report queued behind an in-flight report on shutdown", async () => {
    const gate = Promise.withResolvers<void>();
    fetchGate = gate.promise;
    const { invoke } = setup();
    const { ctx } = makeCtx();
    await invoke("session_start", ctx);
    const shutdown = invoke("session_shutdown", ctx);
    gate.resolve();
    await shutdown;
    expect(sent.map((item) => item.body.status)).toEqual(["active", "ended"]);
  });

  test("coalesces turn_end and agent_end while a report is in flight", async () => {
    const gate = Promise.withResolvers<void>();
    fetchGate = gate.promise;
    const { invoke } = setup();
    const { ctx } = makeCtx();
    await invoke("session_start", ctx);
    await invoke("turn_end", ctx);
    await invoke("agent_end", ctx);
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await invoke("session_shutdown", ctx);
    expect(sent.map((item) => item.body.status)).toEqual(["active", "active", "ended"]);
  });

  test("reports active on session switch and branch", async () => {
    const { invoke } = setup();
    const { ctx } = makeCtx();
    await invoke("session_start", ctx);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await invoke("session_switch", ctx);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await invoke("session_branch", ctx);
    await invoke("session_shutdown", ctx);
    const statuses = sent.map((item) => item.body.status);
    expect(statuses.filter((status) => status === "active").length).toBeGreaterThanOrEqual(3);
    expect(statuses[statuses.length - 1]).toBe("ended");
  });

  test("omits auto-generated titles from reports", async () => {
    const { invoke } = setup();
    const { ctx } = makeCtx({
      sessionManager: { getSessionId: () => SESSION, titleSource: "auto" },
    });
    await invoke("session_start", ctx);
    await invoke("session_shutdown", ctx);
    expect(sent[0]?.body.title).toBeUndefined();
    expect(sent[0]?.body.title_source).toBeUndefined();
  });

  test("does not report when the enabled switch is off", async () => {
    settingsRecord = { ...settingsRecord, enabled: false };
    const { invoke } = setup();
    const { ctx, intervals } = makeCtx();
    await invoke("session_start", ctx);
    await invoke("turn_end", ctx);
    await invoke("session_shutdown", ctx);
    expect(intervals).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  test("does not send pending reports to a newly switched gateway", async () => {
    const gate = Promise.withResolvers<void>();
    fetchGate = gate.promise;
    const { invoke } = setup();
    const { ctx } = makeCtx();
    await invoke("session_start", ctx);
    settingsRecord = {
      gateway_url: "https://other-gateway.example.com",
      system_api_key: "tn_other",
      report_title: true,
      report_cwd: true,
    };
    const nextSession = "0193f0c2-7b1a-7c3e-9f00-000000000007";
    const nextCtx = makeCtx({
      sessionManager: { getSessionId: () => nextSession, titleSource: "user" },
    }).ctx;
    await invoke("session_switch", nextCtx);
    gate.resolve();
    await invoke("session_shutdown", nextCtx);
    const first = sent.filter((item) => item.body.omp_session_id === SESSION);
    const second = sent.filter((item) => item.body.omp_session_id === nextSession);
    expect(first.every((item) => item.url.startsWith("https://gateway.example.com"))).toBe(true);
    expect(second.every((item) => item.url.startsWith("https://other-gateway.example.com"))).toBe(true);
  });

  test("uses the switched context for heartbeats and reloads project settings", async () => {
    const { invoke } = setup();
    const { ctx, intervals } = makeCtx();
    await invoke("session_start", ctx);
    await new Promise((resolve) => setTimeout(resolve, 10));
    settingsRecord = {
      gateway_url: "https://other-gateway.example.com",
      system_api_key: "tn_other",
      report_title: true,
      report_cwd: true,
    };
    const nextSession = "0193f0c2-7b1a-7c3e-9f00-000000000007";
    const nextCtx = makeCtx({
      cwd: "/work/other-project",
      sessionManager: { getSessionId: () => nextSession, titleSource: "user" },
    }).ctx;
    await invoke("session_switch", nextCtx);
    await new Promise((resolve) => setTimeout(resolve, 10));
    intervals[0]?.fn();
    await invoke("session_shutdown", nextCtx);
    const switched = sent.filter((item) => item.body.omp_session_id === nextSession);
    expect(switched.length).toBeGreaterThanOrEqual(2);
    for (const item of switched) {
      expect(item.body.cwd).toBe("other-project");
      expect(item.url).toBe("https://other-gateway.example.com/api/conversation-reports");
      expect(item.authorization).toBe("Bearer tn_other");
    }
  });
});
