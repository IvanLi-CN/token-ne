import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

const SESSION = "0193f0c2-7b1a-7c3e-9f00-000000000006";

let settingsRecord: Record<string, unknown> = {};
let settingsGate: Promise<void> | null = null;
let settingsCwds: string[] = [];
mock.module("@oh-my-pi/pi-coding-agent/extensibility/plugins", () => ({
  getPluginSettings: async (_name: string, cwd: string) => {
    settingsCwds.push(cwd);
    if (settingsGate) await settingsGate;
    return settingsRecord;
  },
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
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimer: (handle: unknown) => {
      cleared.push(handle);
      clearTimeout(handle as ReturnType<typeof setTimeout>);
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
  settingsGate = null;
  settingsCwds = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal;
    const abortError = () => new DOMException("The operation was aborted.", "AbortError");
    if (signal?.aborted) throw abortError();
    if (fetchGate) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(abortError());
        signal?.addEventListener("abort", onAbort, { once: true });
        fetchGate!.then(
          () => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          },
          (error) => reject(error),
        );
      });
    }
    if (signal?.aborted) throw abortError();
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

    expect(settingsCwds).toContain("/work/project");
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

  test("sends an ended report on shutdown even when an active report is in flight", async () => {
    const gate = Promise.withResolvers<void>();
    fetchGate = gate.promise;
    const { invoke } = setup();
    const { ctx } = makeCtx();
    await invoke("session_start", ctx);
    const shutdown = invoke("session_shutdown", ctx);
    gate.resolve();
    await shutdown;
    // Closing the queue aborts the in-flight active report; the ended report
    // is sent directly and must still reach the gateway.
    expect(sent.map((item) => item.body.status)).toEqual(["ended"]);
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
    await new Promise((resolve) => setTimeout(resolve, 10));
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
    await invoke("turn_end", ctx);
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
    await new Promise((resolve) => setTimeout(resolve, 10));
    await invoke("session_shutdown", nextCtx);
    const first = sent.filter((item) => item.body.omp_session_id === SESSION);
    const second = sent.filter((item) => item.body.omp_session_id === nextSession);
    expect(first.length).toBeGreaterThanOrEqual(2);
    expect(second.length).toBeGreaterThanOrEqual(1);
    expect(first.every((item) => item.url.startsWith("https://gateway.example.com"))).toBe(true);
    expect(second.every((item) => item.url.startsWith("https://other-gateway.example.com"))).toBe(true);
  });

  test("ignores events while settings load during a session switch", async () => {
    const { invoke } = setup();
    const { ctx } = makeCtx();
    await invoke("session_start", ctx);
    settingsRecord = {
      gateway_url: "https://other-gateway.example.com",
      system_api_key: "tn_other",
      report_title: true,
      report_cwd: true,
    };
    const gate = Promise.withResolvers<void>();
    settingsGate = gate.promise;
    const nextSession = "0193f0c2-7b1a-7c3e-9f00-000000000008";
    const nextCtx = makeCtx({
      sessionManager: { getSessionId: () => nextSession, titleSource: "user" },
    }).ctx;
    const before = sent.length;
    const switching = invoke("session_switch", nextCtx);
    // Old-session events arriving while the switch is pending must not reach
    // the old queue even though the old session id still matches sessionId.
    await invoke("turn_end", ctx);
    await invoke("agent_end", ctx);
    gate.resolve();
    await switching;
    await invoke("session_shutdown", nextCtx);
    expect(sent.slice(before).some((item) => item.body.omp_session_id === SESSION)).toBe(false);
    const switched = sent.filter((item) => item.body.omp_session_id === nextSession);
    expect(switched.length).toBeGreaterThanOrEqual(1);
    for (const item of switched) {
      expect(item.url).toBe("https://other-gateway.example.com/api/conversation-reports");
      expect(item.authorization).toBe("Bearer tn_other");
    }
  });

  test("drains the previous queue when switching to a disabled session", async () => {
    const gate = Promise.withResolvers<void>();
    fetchGate = gate.promise;
    const { invoke } = setup();
    const { ctx } = makeCtx();
    await invoke("session_start", ctx);
    await invoke("turn_end", ctx);
    settingsRecord = { enabled: false };
    const nextSession = "0193f0c2-7b1a-7c3e-9f00-000000000009";
    const nextCtx = makeCtx({
      sessionManager: { getSessionId: () => nextSession, titleSource: "user" },
    }).ctx;
    await invoke("session_switch", nextCtx);
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await invoke("session_shutdown", nextCtx);
    const previous = sent.filter((item) => item.body.omp_session_id === SESSION);
    const disabled = sent.filter((item) => item.body.omp_session_id === nextSession);
    expect(previous.length).toBeGreaterThanOrEqual(2);
    expect(previous.every((item) => item.url.startsWith("https://gateway.example.com"))).toBe(true);
    expect(disabled).toHaveLength(0);
  });

  test("uses the switched context for heartbeats and reloads project settings", async () => {
    const { invoke } = setup();
    const { ctx, cleared } = makeCtx();
    await invoke("session_start", ctx);
    await new Promise((resolve) => setTimeout(resolve, 10));
    settingsRecord = {
      gateway_url: "https://other-gateway.example.com",
      system_api_key: "tn_other",
      report_title: true,
      report_cwd: true,
    };
    const nextSession = "0193f0c2-7b1a-7c3e-9f00-000000000007";
    const next = makeCtx({
      cwd: "/work/other-project",
      sessionManager: { getSessionId: () => nextSession, titleSource: "user" },
    });
    const nextCtx = next.ctx;
    await invoke("session_switch", nextCtx);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cleared).toEqual(["timer-1"]);
    expect(next.intervals).toHaveLength(1);
    next.intervals[0]?.fn();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await invoke("session_shutdown", nextCtx);
    expect(settingsCwds).toContain("/work/project");
    expect(settingsCwds).toContain("/work/other-project");
    const switched = sent.filter((item) => item.body.omp_session_id === nextSession);
    expect(switched.filter((item) => item.body.status === "active").length).toBeGreaterThanOrEqual(2);
    for (const item of switched) {
      expect(item.body.cwd).toBe("other-project");
      expect(item.url).toBe("https://other-gateway.example.com/api/conversation-reports");
      expect(item.authorization).toBe("Bearer tn_other");
    }
  });

  test("serializes overlapping switches so the latest session wins", async () => {
    const { invoke } = setup();
    const { ctx } = makeCtx();
    await invoke("session_start", ctx);
    const before = sent.length;
    const gate = Promise.withResolvers<void>();
    settingsGate = gate.promise;
    const firstSession = "0193f0c2-7b1a-7c3e-9f00-000000000007";
    const secondSession = "0193f0c2-7b1a-7c3e-9f00-000000000008";
    const firstCtx = makeCtx({
      sessionManager: { getSessionId: () => firstSession, titleSource: "user" },
    }).ctx;
    const secondCtx = makeCtx({
      sessionManager: { getSessionId: () => secondSession, titleSource: "user" },
    }).ctx;
    const firstSwitch = invoke("session_switch", firstCtx);
    const secondSwitch = invoke("session_switch", secondCtx);
    gate.resolve();
    await Promise.all([firstSwitch, secondSwitch]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await invoke("session_shutdown", secondCtx);
    const after = sent.slice(before);
    expect(after.some((item) => item.body.omp_session_id === firstSession)).toBe(false);
    expect(after.some((item) => item.body.omp_session_id === secondSession)).toBe(true);
  });

  test("does not start a heartbeat when shutdown wins a pending activation", async () => {
    const { invoke } = setup();
    const { ctx, cleared } = makeCtx();
    await invoke("session_start", ctx);
    const gate = Promise.withResolvers<void>();
    settingsGate = gate.promise;
    const next = makeCtx({
      sessionManager: {
        getSessionId: () => "0193f0c2-7b1a-7c3e-9f00-000000000009",
        titleSource: "user",
      },
    });
    const switching = invoke("session_switch", next.ctx);
    const shutdown = invoke("session_shutdown", next.ctx);
    gate.resolve();
    await Promise.all([switching, shutdown]);
    expect(next.intervals).toHaveLength(0);
    expect(cleared).toContain("timer-1");
  });

  test("defers the switched active report until OMP restores the session context", async () => {
    const { invoke } = setup();
    const { ctx } = makeCtx();
    await invoke("session_start", ctx);
    const nextSession = "0193f0c2-7b1a-7c3e-9f00-00000000000d";
    const next = makeCtx({
      sessionManager: { getSessionId: () => nextSession, titleSource: "user" },
      model: { id: "old-model", provider: "token-ne" },
    });
    const before = sent.length;
    await invoke("session_switch", next.ctx);
    expect(
      sent.slice(before).some((item) => item.body.omp_session_id === nextSession),
    ).toBe(false);
    next.ctx.model = { id: "restored-model", provider: "token-ne" };
    await new Promise((resolve) => setTimeout(resolve, 10));
    const switched = sent.slice(before).filter((item) => item.body.omp_session_id === nextSession);
    expect(switched).toHaveLength(1);
    expect(switched[0]?.body.model).toBe("restored-model");
    await invoke("session_shutdown", next.ctx);
  });

  test("defers branch reports the same way as switch", async () => {
    const { invoke } = setup();
    const { ctx } = makeCtx();
    await invoke("session_start", ctx);
    const nextSession = "0193f0c2-7b1a-7c3e-9f00-00000000000e";
    const next = makeCtx({
      sessionManager: { getSessionId: () => nextSession, titleSource: "user" },
      model: { id: "old-model", provider: "token-ne" },
    });
    const before = sent.length;
    await invoke("session_branch", next.ctx);
    expect(
      sent.slice(before).some((item) => item.body.omp_session_id === nextSession),
    ).toBe(false);
    next.ctx.model = { id: "restored-model", provider: "token-ne" };
    await new Promise((resolve) => setTimeout(resolve, 10));
    const switched = sent.slice(before).filter((item) => item.body.omp_session_id === nextSession);
    expect(switched).toHaveLength(1);
    expect(switched[0]?.body.model).toBe("restored-model");
    await invoke("session_shutdown", next.ctx);
  });

  test("falls back to environment settings when shutdown settings load exceeds its budget", async () => {
    const { invoke } = setup();
    const { ctx } = makeCtx();
    await invoke("session_start", ctx);
    process.env.TOKENNE_URL = "https://env.example.com";
    process.env.TOKENNE_SYSTEM_API_KEY = "tn_env";
    const gate = Promise.withResolvers<void>();
    settingsGate = gate.promise;
    const nextSession = "0193f0c2-7b1a-7c3e-9f00-00000000000f";
    const nextCtx = makeCtx({
      sessionManager: { getSessionId: () => nextSession, titleSource: "user" },
    }).ctx;
    const switching = invoke("session_switch", nextCtx);
    const started = Date.now();
    await invoke("session_shutdown", nextCtx);
    const elapsed = Date.now() - started;
    gate.resolve();
    await switching;
    expect(elapsed).toBeGreaterThanOrEqual(350);
    expect(elapsed).toBeLessThan(1000);
    const ended = sent.filter(
      (item) => item.body.omp_session_id === nextSession && item.body.status === "ended",
    );
    expect(ended).toHaveLength(1);
    expect(ended[0]?.url).toBe("https://env.example.com/api/conversation-reports");
    expect(ended[0]?.authorization).toBe("Bearer tn_env");
  });

  test("bounds the shutdown ended report to its abort budget", async () => {
    const { invoke } = setup();
    const { ctx } = makeCtx();
    await invoke("session_start", ctx);
    const nextSession = "0193f0c2-7b1a-7c3e-9f00-000000000010";
    const nextCtx = makeCtx({
      sessionManager: { getSessionId: () => nextSession, titleSource: "user" },
    }).ctx;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(new DOMException("The operation was aborted.", "AbortError"));
          return;
        }
        signal?.addEventListener(
          "abort",
          () => reject(new DOMException("The operation was aborted.", "AbortError")),
          { once: true },
        );
      })) as typeof fetch;
    const started = Date.now();
    await invoke("session_shutdown", nextCtx);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(1400);
    expect(elapsed).toBeLessThan(2500);
  });

  test("falls back to session manager cwd and header title source", async () => {
    const { invoke } = setup();
    const { ctx } = makeCtx({
      cwd: undefined,
      sessionManager: {
        getSessionId: () => SESSION,
        getCwd: () => "/work/from-session",
        getHeader: () => ({ titleSource: "user" }),
      },
    });
    await invoke("session_start", ctx);
    await invoke("session_shutdown", ctx);
    expect(sent[0]?.body.cwd).toBe("from-session");
    expect(sent[0]?.body.title).toBe("Fix login");
  });

  test("uses the shutdown session settings when an activation is still pending", async () => {
    const { invoke } = setup();
    const { ctx } = makeCtx();
    await invoke("session_start", ctx);
    settingsRecord = {
      gateway_url: "https://other-gateway.example.com",
      system_api_key: "tn_other",
      report_title: true,
      report_cwd: true,
    };
    const gate = Promise.withResolvers<void>();
    settingsGate = gate.promise;
    const nextSession = "0193f0c2-7b1a-7c3e-9f00-00000000000a";
    const nextCtx = makeCtx({
      sessionManager: { getSessionId: () => nextSession, titleSource: "user" },
    }).ctx;
    const switching = invoke("session_switch", nextCtx);
    const shutdown = invoke("session_shutdown", nextCtx);
    gate.resolve();
    await Promise.all([switching, shutdown]);
    const ended = sent.filter(
      (item) => item.body.omp_session_id === nextSession && item.body.status === "ended",
    );
    expect(ended).toHaveLength(1);
    expect(ended[0]?.url).toBe("https://other-gateway.example.com/api/conversation-reports");
    expect(ended[0]?.authorization).toBe("Bearer tn_other");
  });

  test("ignores stale turn events from a previous session", async () => {
    const { invoke } = setup();
    const { ctx } = makeCtx();
    await invoke("session_start", ctx);
    const nextSession = "0193f0c2-7b1a-7c3e-9f00-00000000000b";
    const nextCtx = makeCtx({
      sessionManager: { getSessionId: () => nextSession, titleSource: "user" },
    }).ctx;
    await invoke("session_switch", nextCtx);
    const before = sent.length;
    await invoke("turn_end", ctx);
    await invoke("agent_end", ctx);
    expect(sent.slice(before).some((item) => item.body.omp_session_id === SESSION)).toBe(false);
  });

  test("preserves started_at when switching back to an existing session", async () => {
    const { invoke } = setup();
    const { ctx } = makeCtx();
    await invoke("session_start", ctx);
    const firstStarted = sent[0]?.body.started_at;
    const nextSession = "0193f0c2-7b1a-7c3e-9f00-00000000000c";
    const nextCtx = makeCtx({
      sessionManager: { getSessionId: () => nextSession, titleSource: "user" },
    }).ctx;
    await invoke("session_switch", nextCtx);
    await invoke("session_switch", ctx);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const back = sent.filter((item) => item.body.omp_session_id === SESSION);
    expect(back.length).toBeGreaterThanOrEqual(2);
    expect(back[back.length - 1]?.body.started_at).toBe(firstStarted);
  });
});
