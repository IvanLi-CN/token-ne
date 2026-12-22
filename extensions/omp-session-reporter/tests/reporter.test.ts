import { describe, expect, test } from "bun:test";
import {
  buildReport,
  createReportQueue,
  normalizeOrigin,
  sendReport,
  settingsFromRecord,
  type ConversationReportBody,
} from "../src/reporter";

const SESSION = "0193f0c2-7b1a-7c3e-9f00-000000000006";

describe("settingsFromRecord", () => {
  test("normalizes origin and applies privacy defaults", () => {
    const settings = settingsFromRecord({
      gateway_url: "https://token.example.com/",
      system_api_key: "tn_secret",
    });
    expect(settings.gatewayUrl).toBe("https://token.example.com");
    expect(settings.systemApiKey).toBe("tn_secret");
    expect(settings.enabled).toBe(true);
    expect(settings.reportTitle).toBe(false);
    expect(settings.reportCwd).toBe(true);
  });

  test("falls back to environment variables and rejects non-http origins", () => {
    const settings = settingsFromRecord({ gateway_url: "javascript:alert(1)" }, {
      TOKENNE_URL: "  https://env.example.com  ",
      TOKENNE_SYSTEM_API_KEY: "  tn_env  ",
    });
    expect(settings.gatewayUrl).toBe("https://env.example.com");
    expect(settings.systemApiKey).toBe("tn_env");
    expect(normalizeOrigin("file:///tmp")).toBe("");
  });

  test("prefers valid plugin settings over environment values", () => {
    const settings = settingsFromRecord(
      { gateway_url: "https://plugin.example.com", system_api_key: "tn_plugin" },
      { TOKENNE_URL: "https://env.example.com", TOKENNE_SYSTEM_API_KEY: "tn_env" },
    );
    expect(settings.gatewayUrl).toBe("https://plugin.example.com");
    expect(settings.systemApiKey).toBe("tn_plugin");
  });
});

describe("buildReport", () => {
  const settings = settingsFromRecord({
    gateway_url: "https://token.example.com",
    system_api_key: "k",
    report_title: true,
    report_cwd: true,
  });

  test("keeps only metadata fields and strips directories to their basename", () => {
    const body = buildReport(
      {
        sessionId: SESSION.toUpperCase(),
        title: "Fix login",
        titleSource: "user",
        cwd: "/Users/ivan/work/token-ne",
        model: "claude-sonnet",
        provider: "anthropic",
        status: "active",
        startedAt: "2026-12-21T10:00:00.000Z",
        lastActivityAt: "2026-12-21T10:01:00.000Z",
        agentKind: "main",
        metadata: { context_used: 1200, prompt: "secret", extra: "drop" },
      },
      settings,
    );
    expect(body?.omp_session_id).toBe(SESSION);
    expect(body?.cwd).toBe("token-ne");
    expect(body?.project_label).toBe("token-ne");
    expect(body?.title).toBe("Fix login");
    expect(body?.title_source).toBe("user");
    expect(body?.metadata).toEqual({ context_used: 1200 });
    expect(JSON.stringify(body)).not.toContain("/Users/ivan");
    expect(JSON.stringify(body)).not.toContain("secret");
  });

  test("omits title and cwd when privacy switches are off", () => {
    const privateSettings = settingsFromRecord({
      gateway_url: "https://token.example.com",
      report_cwd: false,
    });
    const body = buildReport(
      {
        sessionId: SESSION,
        title: "secret title",
        titleSource: "user",
        cwd: "/work/project",
        status: "idle",
      },
      privateSettings,
    );
    expect(body?.title).toBeUndefined();
    expect(body?.cwd).toBeUndefined();
    expect(body?.project_label).toBeUndefined();
  });

  test("omits auto-generated titles even when title reporting is enabled", () => {
    const body = buildReport(
      { sessionId: SESSION, title: "Auto summary", titleSource: "auto", status: "active" },
      settings,
    );
    expect(body?.title).toBeUndefined();
    expect(body?.title_source).toBeUndefined();
  });

  test("strips control characters and truncates long user titles to the server limit", () => {
    const long = `Fix\u0000 login\n${'x'.repeat(600)}`;
    const body = buildReport(
      { sessionId: SESSION, title: long, titleSource: "user", status: "active" },
      settings,
    );
    expect(body?.title?.length).toBe(512);
    expect(body?.title?.includes("\u0000")).toBe(false);
    expect(body?.title?.includes("\n")).toBe(false);
    expect(body?.title?.startsWith("Fix login")).toBe(true);
  });

  test("respects the enabled master switch", () => {
    const disabled = settingsFromRecord({
      enabled: false,
      gateway_url: "https://token.example.com",
      system_api_key: "k",
      report_title: true,
      report_cwd: true,
    });
    expect(buildReport({ sessionId: SESSION, title: "Fix login", titleSource: "user", status: "active" }, disabled)).toBeNull();
  });

  test("rejects non-UUID session ids", () => {
    expect(buildReport({ sessionId: "not-a-uuid", status: "active" }, settings)).toBeNull();
  });
});

describe("createReportQueue", () => {
  test("retries a failed send and drains on flush", async () => {
    const sent: ConversationReportBody[] = [];
    let failures = 1;
    const queue = createReportQueue({
      maxPending: 4,
      sleep: async () => {},
      send: async (body) => {
        if (failures > 0) {
          failures--;
          throw new Error("temporary");
        }
        sent.push(body);
      },
    });
    const first = { omp_session_id: SESSION, client_name: "omp", client_version: "0.1.0", status: "active" } as const;
    queue.enqueue(first);
    await queue.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.status).toBe("active");
    queue.close();
  });

  test("supersedes queued reports for the same session while one is in flight", async () => {
    const gate = Promise.withResolvers<void>();
    const sent: ConversationReportBody[] = [];
    const queue = createReportQueue({
      maxPending: 4,
      sleep: async () => {},
      send: async (body) => {
        if (sent.length === 0) await gate.promise;
        sent.push(body);
      },
    });
    const first = { omp_session_id: SESSION, client_name: "omp", client_version: "0.1.0", status: "active" } as const;
    queue.enqueue(first);
    queue.enqueue({ ...first, status: "idle" } as ConversationReportBody);
    queue.enqueue({ ...first, status: "ended" } as ConversationReportBody);
    gate.resolve();
    await queue.flush();
    expect(sent.map((item) => item.status)).toEqual(["active", "ended"]);
    queue.close();
  });

  test("close aborts an in-flight send and stops retries", async () => {
    let calls = 0;
    const started = Promise.withResolvers<void>();
    const queue = createReportQueue({
      maxPending: 4,
      sleep: async () => {},
      send: async (_body, signal) => {
        calls++;
        started.resolve();
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    });
    const first = { omp_session_id: SESSION, client_name: "omp", client_version: "0.1.0", status: "active" } as const;
    queue.enqueue(first);
    await started.promise;
    queue.close();
    await queue.flush();
    expect(calls).toBe(1);
  });

  test("close cancels a pending retry backoff", async () => {
    let calls = 0;
    const queue = createReportQueue({
      maxPending: 4,
      retryDelayMs: () => 10_000,
      send: async () => {
        calls++;
        throw new Error("temporary");
      },
    });
    queue.enqueue({
      omp_session_id: SESSION,
      client_name: "omp",
      client_version: "0.1.0",
      status: "active",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    queue.close();
    await Promise.race([
      queue.flush(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("flush hung")), 100)),
    ]);
    expect(calls).toBe(1);
  });

  test("close cancels a custom sleep backoff", async () => {
    let calls = 0;
    const queue = createReportQueue({
      maxPending: 4,
      retryDelayMs: () => 10_000,
      sleep: () => new Promise<void>(() => {}),
      send: async () => {
        calls++;
        throw new Error("temporary");
      },
    });
    queue.enqueue({
      omp_session_id: SESSION,
      client_name: "omp",
      client_version: "0.1.0",
      status: "active",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    queue.close();
    await Promise.race([
      queue.flush(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("flush hung")), 100)),
    ]);
    expect(calls).toBe(1);
  });

  test("drops a report after three failed attempts and continues with the next", async () => {
    let calls = 0;
    const sent: ConversationReportBody[] = [];
    const queue = createReportQueue({
      maxPending: 4,
      retryDelayMs: () => 0,
      sleep: async () => {},
      send: async (body) => {
        calls++;
        if (body.status === "active") throw new Error("permanent");
        sent.push(body);
      },
    });
    queue.enqueue({
      omp_session_id: SESSION,
      client_name: "omp",
      client_version: "0.1.0",
      status: "active",
    });
    queue.enqueue({
      omp_session_id: SESSION,
      client_name: "omp",
      client_version: "0.1.0",
      status: "idle",
    });
    await queue.flush();
    expect(calls).toBe(4);
    expect(sent.map((item) => item.status)).toEqual(["idle"]);
    queue.close();
  });
});

describe("sendReport", () => {
  const body: ConversationReportBody = {
    omp_session_id: SESSION,
    client_name: "omp",
    client_version: "0.1.0",
    status: "active",
  };

  test("throws on non-2xx responses", async () => {
    await expect(
      sendReport(
        "https://gateway.example.com",
        "tn_key",
        body,
        (async () => new Response(null, { status: 500 })) as typeof fetch,
      ),
    ).rejects.toThrow("HTTP 500");
  });

  test("honors a pre-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      sendReport(
        "https://gateway.example.com",
        "tn_key",
        body,
        (async (_input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.signal?.aborted) {
            throw new DOMException("The operation was aborted.", "AbortError");
          }
          return new Response(null, { status: 202 });
        }) as typeof fetch,
        controller.signal,
      ),
    ).rejects.toThrow();
  });

  test("aborts a stalled request at the configured timeout", async () => {
    const started = Date.now();
    await expect(
      sendReport(
        "https://gateway.example.com",
        "tn_key",
        body,
        ((_input: RequestInfo | URL, init?: RequestInit) =>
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
          })) as typeof fetch,
        undefined,
        10,
      ),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(500);
  });
});
