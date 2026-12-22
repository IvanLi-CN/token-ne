// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoLiveTransport } from "../../demo/mock/live";
import { installMockTransport } from "../../demo/mock/transport";
import { createDemoRuntime } from "../../demo/runtime";
import { createQueryClient } from "../../lib/query-client";
import type { RouteTraceRequest } from "../route-trace/api";
import type { LiveConversation, LiveFrame, LiveRecord, LiveTopicSpec } from "./contract";
import ConversationDetailPage, {
  conversationRoute,
  mergeConversationTraces,
  normalizePromptCacheKey,
} from "./conversation-detail";
import type { LiveStreamOptions, OpenLiveStream } from "./transport";
import { resetLiveTransport, setLiveTransport } from "./transport";

const DOWNSTREAM_KEY_ID = "demo-key-1";
const PROMPT_CACHE_KEY = "demo-cache-9";
const CONVERSATION_PATH = `/live/conversations/${DOWNSTREAM_KEY_ID}/${PROMPT_CACHE_KEY}`;
/** The same conversation, opened on the records section. */
const RECORDS_PATH = `${CONVERSATION_PATH}?section=records`;

/** One clock for the whole file, so page 1 and page 2 share a timeline. */
const RECORD_EPOCH = Date.now();

function record(index: number, overrides: Partial<LiveRecord> = {}): LiveRecord {
  return {
    event_id: `demo-event-${index}`,
    request_id: `demo-record-${index}`,
    occurred_at: new Date(RECORD_EPOCH - index * 1_000).toISOString(),
    requested_model: "atlas-1",
    resolved_model: "atlas-1",
    upstream_id: "demo-upstream-1",
    upstream_name: "演示上游",
    downstream_key_id: DOWNSTREAM_KEY_ID,
    downstream_key_name: "演示 Key",
    prompt_cache_key: PROMPT_CACHE_KEY,
    source: "demo-core-1",
    http_status: 200,
    outcome: "success",
    attempt_count: 1,
    ttft_ms: 120,
    duration_ms: 900,
    total_tokens: 300,
    cost_usd: 0.0006,
    ...overrides,
  };
}

function conversation(): LiveConversation {
  return {
    key: `${DOWNSTREAM_KEY_ID}|${PROMPT_CACHE_KEY}`,
    downstream_key_id: DOWNSTREAM_KEY_ID,
    prompt_cache_key: PROMPT_CACHE_KEY,
    models: ["atlas-1"],
    requests: 3,
    success_requests: 3,
    failure_requests: 0,
    total_tokens: 900,
    cost_usd: 0.0018,
    first_at: new Date(Date.now() - 60_000).toISOString(),
    last_at: new Date().toISOString(),
    affinity: [
      {
        model: "atlas-1",
        effective_upstream_id: "demo-upstream-1",
        effective_upstream_name: "演示上游",
        source: "exact",
        generation: 4,
      },
    ],
  };
}

interface MockLive {
  open: OpenLiveStream;
  calls: LiveStreamOptions[];
  push: (frame: LiveFrame) => void;
}

function mockLive(handler: (spec: LiveTopicSpec) => unknown | null): MockLive {
  const calls: LiveStreamOptions[] = [];
  let current: LiveStreamOptions | null = null;
  const open: OpenLiveStream = (options) => {
    calls.push(options);
    current = options;
    queueMicrotask(() => {
      options.onOpen?.();
      for (const spec of options.topics) {
        const payload = handler(spec);
        if (payload === null) continue;
        options.onFrame({
          type: "snapshot",
          topic: spec.name,
          cursor: `${spec.name}:1`,
          payload,
        });
      }
    });
    return { close() {} };
  };
  return {
    open,
    calls,
    push(frame) {
      current?.onFrame(frame);
    },
  };
}

function conversationLive(
  conversations: LiveConversation[],
  tail: LiveRecord[] = [],
  options: { hasMore?: boolean; workingSetTruncated?: boolean } = {},
): MockLive {
  return mockLive((spec) => {
    if (spec.name === "live.conversations")
      return {
        captured_at: new Date().toISOString(),
        has_more: options.hasMore ?? false,
        working_set_truncated: options.workingSetTruncated ?? false,
        conversations,
      };
    if (spec.name === "live.records") return { records: tail, next_cursor: null };
    if (spec.name === "live.upstreams")
      return {
        upstreams: [
          {
            id: "demo-upstream-1",
            name: "演示上游",
            enabled: true,
            bound_models: 1,
            windows: {
              m5: { requests: 1, success: 1, failure: 0 },
              h1: { requests: 2, success: 2, failure: 0 },
            },
          },
        ],
      };
    return null;
  });
}

interface HttpHandlers {
  keys?: Array<{ id: string }>;
  affinity?: (pathname: string, init?: RequestInit) => Response | undefined;
  conversation?: (pathname: string) => Response | undefined;
  history?: (url: URL) => Response;
  features?: unknown[];
}

function stubFetch(handlers: HttpHandlers = {}) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://token-ne.invalid");
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push(`${method} ${url.pathname}${url.search}`);
      if (url.pathname === "/api/downstream-keys")
        return Response.json({ data: handlers.keys ?? [{ id: DOWNSTREAM_KEY_ID }] });
      if (url.pathname.startsWith("/api/conversations/") && handlers.conversation) {
        return (
          handlers.conversation(url.pathname) ??
          Response.json(
            { error: { code: "not_found", message: "conversation not found" } },
            { status: 404 },
          )
        );
      }
      if (url.pathname.startsWith("/api/affinity-bindings/")) {
        if (url.pathname.endsWith("/requests"))
          return handlers.history?.(url) ?? Response.json({ records: [], next_cursor: null });
        return (
          handlers.affinity?.(url.pathname, init) ??
          Response.json(
            { error: { code: "not_found", message: "conversation affinity not found" } },
            { status: 404 },
          )
        );
      }
      if (url.pathname === "/api/features")
        return Response.json({
          data: handlers.features ?? [{ key: "routing.conversation_affinity", enabled: true }],
        });
      if (url.pathname.startsWith("/api/upstreams"))
        return Response.json({
          data: [{ id: "demo-upstream-1", name: "演示上游", enabled: true }],
        });
      return Response.json({ data: [] });
    }),
  );
  return calls;
}

function renderConversation(path: string, live: MockLive) {
  setLiveTransport(live.open);
  return render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={createQueryClient()}>
        <Routes>
          <Route path="/live" element={<p>工作集会话列表</p>} />
          <Route
            path="/live/conversations/:downstream_key_id/:prompt_cache_key"
            element={<ConversationDetailPage />}
          />
        </Routes>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  resetLiveTransport();
  vi.unstubAllGlobals();
});

describe("conversation route key", () => {
  it("accepts the normalized key and rejects everything else", () => {
    expect(conversationRoute(DOWNSTREAM_KEY_ID, PROMPT_CACHE_KEY)).toEqual({
      key: { downstream_key_id: DOWNSTREAM_KEY_ID, prompt_cache_key: PROMPT_CACHE_KEY },
      unavailable: null,
    });
    expect(conversationRoute(DOWNSTREAM_KEY_ID, "demo-cache-9 ").key).toBeNull();
    expect(conversationRoute(DOWNSTREAM_KEY_ID, "  ").key).toBeNull();
    expect(conversationRoute("bad id", PROMPT_CACHE_KEY).key).toBeNull();
    expect(conversationRoute(undefined, PROMPT_CACHE_KEY).key).toBeNull();
    expect(conversationRoute(DOWNSTREAM_KEY_ID, undefined).key).toBeNull();
    expect(conversationRoute(DOWNSTREAM_KEY_ID, "..").key).toBeNull();
    expect(conversationRoute(DOWNSTREAM_KEY_ID, "x".repeat(300)).key).toBeNull();
    expect(normalizePromptCacheKey(`${"x".repeat(300)}`)).toHaveLength(256);
    expect(normalizePromptCacheKey("  spaced  ")).toBe("spaced");
    expect(normalizePromptCacheKey("   ")).toBeNull();
  });
});

describe("conversation trace merge", () => {
  it("merges unseen history rows once while keeping the traced row unique", () => {
    const traced: RouteTraceRequest = {
      request_id: "traced-1",
      event_id: "event-traced-1",
      occurred_at: new Date(RECORD_EPOCH).toISOString(),
      outcome: "success",
      trace_source: "recorded",
      attempts: [],
      route_trace: null,
    };
    const duplicate = record(1, { request_id: "traced-1" });
    const withoutAttempts = record(3, { attempt_count: 0 });
    const merged = mergeConversationTraces([traced], [duplicate, withoutAttempts]);
    expect(merged.filter((row) => row.request_id === "traced-1")).toHaveLength(1);
    const missing = merged.find((row) => row.request_id === withoutAttempts.request_id);
    expect(missing?.trace_source).toBe("missing");
    expect(missing?.attempts).toEqual([]);
  });
});

describe("conversation detail page", () => {
  it("opens the entity named by the URL and never falls back to the list", async () => {
    const calls = stubFetch({
      affinity: () =>
        Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 3,
          fallback: null,
          bindings: [],
        }),
      history: () => Response.json({ records: [record(1), record(2)], next_cursor: null }),
    });
    renderConversation(RECORDS_PATH, conversationLive([conversation()]));
    expect(await screen.findByRole("heading", { name: "会话详情" })).toBeTruthy();
    expect((await screen.findAllByText(PROMPT_CACHE_KEY)).length).toBeGreaterThan(0);
    expect(screen.queryByText("工作集会话列表")).toBeNull();
    expect(await screen.findByText("在工作集中")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "查看实时记录 demo-event-2" })).toBeTruthy();
    expect(
      calls.some((call) =>
        call.includes(
          `GET /api/affinity-bindings/${DOWNSTREAM_KEY_ID}/${PROMPT_CACHE_KEY}/requests`,
        ),
      ),
    ).toBe(true);
  });

  it("groups the page into URL-addressable sections", async () => {
    stubFetch({
      affinity: () =>
        Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 0,
          fallback: null,
          bindings: [],
        }),
    });
    renderConversation(CONVERSATION_PATH, conversationLive([]));
    // The default section is the affinity one, and the tab names the state.
    expect(await screen.findByText("会话亲和")).toBeTruthy();
    expect(screen.queryByText("调用记录")).toBeNull();
    expect(screen.getByRole("link", { name: "亲和" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "记录" }).getAttribute("aria-current")).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "记录" }));
    expect(await screen.findByText("调用记录")).toBeTruthy();
    expect(screen.queryByText("会话亲和")).toBeNull();
    expect(screen.getByRole("link", { name: "记录" }).getAttribute("aria-current")).toBe("page");
  });

  it("uses conv_window without reading the workspace window", async () => {
    const calls = stubFetch({
      affinity: () =>
        Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 0,
          fallback: null,
          bindings: [],
          usage: {
            window: "1w",
            requests: 7,
            success_requests: 7,
            failure_requests: 0,
            total_tokens: 700,
            input_tokens: 400,
            cached_input_tokens: 100,
            cached_input_tokens_paired: 100,
            input_tokens_paired: 400,
            cache_write_tokens: 0,
            output_tokens: 300,
            reasoning_tokens: 0,
            cost_usd: 0.01,
            cost_known_requests: 7,
            first_at: new Date().toISOString(),
            last_at: new Date().toISOString(),
            models: ["atlas-1"],
          },
        }),
    });
    renderConversation(`${CONVERSATION_PATH}?window=48h&conv_window=1w`, conversationLive([]));
    expect(await screen.findByText("会话亲和")).toBeTruthy();
    await waitFor(() =>
      expect(calls).toContain(
        `GET /api/affinity-bindings/${DOWNSTREAM_KEY_ID}/${PROMPT_CACHE_KEY}?window=1w`,
      ),
    );
    const detailCalls = calls.filter(
      (call) =>
        call.startsWith(`GET /api/affinity-bindings/${DOWNSTREAM_KEY_ID}/${PROMPT_CACHE_KEY}`) &&
        !call.includes("/requests"),
    );
    expect(detailCalls).toHaveLength(1);
    expect(detailCalls[0]).not.toContain("window=48h");
    expect((await screen.findByText("请求")).closest("div")?.textContent).toContain("7");
    const recordsLink = screen.getByRole("link", { name: "记录" }).getAttribute("href") ?? "";
    expect(recordsLink).toContain("window=48h");
    expect(recordsLink).toContain("conv_window=1w");
  });

  it("renders the unavailable state for a malformed address instead of a list", async () => {
    const calls = stubFetch();
    renderConversation(
      `/live/conversations/${DOWNSTREAM_KEY_ID}/${PROMPT_CACHE_KEY}%20`,
      conversationLive([conversation()]),
    );
    expect(await screen.findByText("会话不可用")).toBeTruthy();
    expect(screen.getByText(/归一化后的 prompt 缓存 Key/)).toBeTruthy();
    expect(calls.some((call) => call.includes("/requests"))).toBe(false);
    expect(screen.queryByText("工作集会话列表")).toBeNull();
  });

  it("merges matching active rows while excluding unknown ones from the scoped count", async () => {
    const live = mockLive((spec) => {
      if (spec.name === "live.active")
        return {
          captured_at: new Date().toISOString(),
          overflow: 0,
          records: [
            {
              request_id: "req-unknown",
              instance_id: "demo-core-1",
              downstream_key_id: DOWNSTREAM_KEY_ID,
              prompt_cache_key: PROMPT_CACHE_KEY,
              phase: "requesting",
              started_at: new Date().toISOString(),
              unknown: true,
            },
            {
              request_id: "req-active",
              instance_id: "demo-core-1",
              downstream_key_id: DOWNSTREAM_KEY_ID,
              prompt_cache_key: PROMPT_CACHE_KEY,
              phase: "responding",
              started_at: new Date().toISOString(),
            },
          ],
        };
      if (spec.name === "live.records") return { records: [], next_cursor: null };
      if (spec.name === "live.conversations")
        return {
          captured_at: new Date().toISOString(),
          has_more: false,
          working_set_truncated: false,
          conversations: [],
        };
      return null;
    });
    stubFetch({
      affinity: () =>
        Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 0,
          fallback: null,
          bindings: [],
        }),
      history: () => Response.json({ records: [], next_cursor: null }),
    });
    renderConversation(RECORDS_PATH, live);
    expect(await screen.findByText(/历史 0 · 尾部 0 · 在途 1/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /查看在途请求 req-active/ })).toBeTruthy();
  });

  it("renders the unavailable state when the affinity detail 404s the key", async () => {
    // The key's existence is the affinity detail's own answer: its default
    // handler here replies 404 for a key that no longer exists.
    const calls = stubFetch({ keys: [{ id: "demo-key-2" }] });
    renderConversation(CONVERSATION_PATH, conversationLive([conversation()]));
    expect(await screen.findByText("该下游 Key 不存在或已删除，无法定位这个会话。")).toBeTruthy();
    expect(screen.getByText("会话不可用")).toBeTruthy();
    expect(calls).toContain(`GET /api/affinity-bindings/${DOWNSTREAM_KEY_ID}/${PROMPT_CACHE_KEY}`);
    expect(calls.some((call) => call.startsWith("GET /api/downstream-keys"))).toBe(false);
    expect(screen.queryByText("工作集会话列表")).toBeNull();
  });

  it("resolves an archived key that the key list no longer returns", async () => {
    // The keys directory excludes archived rows, so it cannot decide existence;
    // the affinity endpoints check the key without that filter.
    const calls = stubFetch({
      keys: [{ id: "demo-key-2" }],
      affinity: () =>
        Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 2,
          fallback: null,
          bindings: [],
        }),
    });
    renderConversation(CONVERSATION_PATH, conversationLive([conversation()]));
    expect(await screen.findByText("会话亲和")).toBeTruthy();
    expect(screen.queryByText("会话不可用")).toBeNull();
    expect(screen.queryByText("该下游 Key 不存在或已删除，无法定位这个会话。")).toBeNull();
    // The directory is never consulted, so an archived key cannot be rejected.
    expect(calls.some((call) => call.startsWith("GET /api/downstream-keys"))).toBe(false);
  });

  it("appends older history pages without duplicating a row", async () => {
    stubFetch({
      affinity: () =>
        Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 3,
          fallback: null,
          bindings: [],
        }),
      history: (url) =>
        url.searchParams.get("cursor") === null
          ? Response.json({ records: [record(1), record(2)], next_cursor: "cursor-1" })
          : Response.json({ records: [record(2), record(3)], next_cursor: null }),
    });
    renderConversation(RECORDS_PATH, conversationLive([]));
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-1" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "加载更早" }));
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-3" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "查看实时记录 demo-event-2" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "查看实时记录 demo-event-1" })).toHaveLength(1);
    expect(screen.getByText(/已到最早/)).toBeTruthy();
    // The merged list keeps the server's `occurred_at DESC` order.
    expect(
      screen
        .getAllByRole("button", { name: /查看实时记录/ })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual([
      "查看实时记录 demo-event-1",
      "查看实时记录 demo-event-2",
      "查看实时记录 demo-event-3",
    ]);
  });

  it("admits a capped tail and keeps one row per event", async () => {
    stubFetch({
      affinity: () =>
        Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 3,
          fallback: null,
          bindings: [],
        }),
      history: () => Response.json({ records: [record(1)], next_cursor: null }),
    });
    const live = conversationLive([]);
    renderConversation(RECORDS_PATH, live);
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-1" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "100" }));
    await waitFor(() =>
      expect(
        live.calls.at(-1)?.topics.find((topic) => topic.name === "live.records")?.params?.limit,
      ).toBe(100),
    );
    live.push({
      type: "live",
      topic: "live.records",
      cursor: "live.records:2",
      payload: {
        records: Array.from({ length: 120 }, (_, index) =>
          record(index, { event_id: `tail-event-${index}`, request_id: `demo-record-${index}` }),
        ),
        next_cursor: null,
      },
    });
    // The engine keeps the newest 100 rows, so the tail is a sample.
    expect(await screen.findByText(/可能不完整/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "查看实时记录 tail-event-0" })).toHaveLength(1);
    // `demo-record-1` is both stored and live as two different events: sharing
    // the request_id drops neither of them (REQ-LIVE-027).
    expect(screen.getAllByRole("button", { name: "查看实时记录 tail-event-1" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "查看实时记录 demo-event-1" })).toHaveLength(1);
  });

  it("keys the merged rows by event, so one request_id can carry two", async () => {
    stubFetch({
      affinity: () =>
        Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 3,
          fallback: null,
          bindings: [],
        }),
      history: () => Response.json({ records: [record(1)], next_cursor: null }),
    });
    const live = conversationLive([]);
    renderConversation(RECORDS_PATH, live);
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-1" })).toBeTruthy();
    // The same event, re-delivered by the tail with fresher fields.
    live.push({
      type: "live",
      topic: "live.records",
      cursor: "live.records:2",
      payload: {
        records: [record(1, { http_status: 502, outcome: "upstream_error" })],
        next_cursor: null,
      },
    });
    // One event stays one row, and the tail's copy is the one shown.
    const stored = await screen.findByRole("button", { name: "查看实时记录 demo-event-1" });
    expect(await within(stored.closest("tr") as HTMLElement).findByText(/上游错误/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /查看实时记录/ })).toHaveLength(1);
    // A second event under the same request_id is a row of its own.
    live.push({
      type: "live",
      topic: "live.records",
      cursor: "live.records:3",
      payload: {
        records: [record(2, { event_id: "tail-event-1", request_id: "demo-record-1" })],
        next_cursor: null,
      },
    });
    expect(await screen.findByRole("button", { name: "查看实时记录 tail-event-1" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /查看实时记录/ })).toHaveLength(2);
  });

  it("sorts a whole-second row after a later fractional one", async () => {
    // RFC3339Nano omits a zero fraction, so the raw strings compare `…:00Z`
    // above `…:00.5Z`; the instants decide the order (REQ-LIVE-027).
    const instant = "2026-01-01T00:00:00";
    stubFetch({
      affinity: () =>
        Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 3,
          fallback: null,
          bindings: [],
        }),
      history: () =>
        Response.json({
          records: [
            record(0, { event_id: "event-whole", occurred_at: `${instant}Z` }),
            record(0, { event_id: "event-fractional", occurred_at: `${instant}.500Z` }),
          ],
          next_cursor: null,
        }),
    });
    renderConversation(RECORDS_PATH, conversationLive([]));
    expect(
      await screen.findByRole("button", { name: "查看实时记录 event-fractional" }),
    ).toBeTruthy();
    expect(
      screen
        .getAllByRole("button", { name: /查看实时记录/ })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["查看实时记录 event-fractional", "查看实时记录 event-whole"]);
  });

  it("shows 待分配 when the conversation has no epoch row", async () => {
    stubFetch({
      affinity: () =>
        Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 0,
          fallback: null,
          bindings: [],
        }),
      history: () => Response.json({ records: [], next_cursor: null }),
    });
    renderConversation(CONVERSATION_PATH, conversationLive([]));
    expect((await screen.findAllByText(/待分配/)).length).toBeGreaterThan(0);
    expect(screen.getByText("已离开工作集")).toBeTruthy();
    expect(screen.queryByText("首末调用")).toBeNull();
  });

  it("renders gateway facts for a persistent conversation without OMP metadata", async () => {
    stubFetch({
      affinity: () =>
        Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 0,
          fallback: null,
          bindings: [],
        }),
      history: () => Response.json({ records: [], next_cursor: null }),
      conversation: () =>
        Response.json({
          key: `${DOWNSTREAM_KEY_ID}|${PROMPT_CACHE_KEY}`,
          downstream_key_id: DOWNSTREAM_KEY_ID,
          prompt_cache_key: PROMPT_CACHE_KEY,
          session_key: PROMPT_CACHE_KEY,
          source: "gateway",
          status: "active",
          status_inferred: true,
          models: ["atlas-1"],
          model: "atlas-1",
          requests: 3,
          success_requests: 3,
          failure_requests: 0,
          total_tokens: 900,
          cost_usd: 0.0018,
          first_at: new Date(Date.now() - 60_000).toISOString(),
          last_at: new Date().toISOString(),
          metadata_linkage: "none",
          omp: null,
          affinity: [],
        }),
    });
    renderConversation(CONVERSATION_PATH, conversationLive([]));
    expect(await screen.findByText("网关状态")).toBeTruthy();
    expect(screen.getByText("网关累计")).toBeTruthy();
    expect(screen.getByText(/3 次请求/)).toBeTruthy();
  });

  it("reports the working set as unknown when its snapshot is capped", async () => {
    stubFetch({
      affinity: () =>
        Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 0,
          fallback: null,
          bindings: [],
        }),
      history: () => Response.json({ records: [], next_cursor: null }),
    });
    renderConversation(CONVERSATION_PATH, conversationLive([], [], { hasMore: true }));
    expect((await screen.findAllByText("未知")).length).toBeGreaterThan(0);
    expect(screen.queryByText("已离开工作集")).toBeNull();
  });

  it("reports the working set as unknown when the tick read was cut", async () => {
    stubFetch({
      affinity: () =>
        Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 0,
          fallback: null,
          bindings: [],
        }),
      history: () => Response.json({ records: [], next_cursor: null }),
    });
    renderConversation(CONVERSATION_PATH, conversationLive([], [], { workingSetTruncated: true }));
    expect((await screen.findAllByText("未知")).length).toBeGreaterThan(0);
    expect(screen.queryByText("已离开工作集")).toBeNull();
  });

  it("keeps the raw prompt cache key out of everything but the addressed path", async () => {
    const promptCacheKey = "demo cache/9";
    const encoded = encodeURIComponent(promptCacheKey);
    const calls = stubFetch({
      affinity: () =>
        Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 2,
          fallback: null,
          bindings: [],
        }),
      history: () => Response.json({ records: [record(1)], next_cursor: "cursor-1" }),
    });
    const live = conversationLive([]);
    renderConversation(`/live/conversations/${DOWNSTREAM_KEY_ID}/${encoded}?section=records`, live);
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-1" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "加载更早" }));
    await waitFor(() => expect(calls.some((call) => call.includes("cursor=cursor-1"))).toBe(true));
    const historyCalls = calls.filter((call) => call.includes("/api/affinity-bindings/"));
    expect(historyCalls.length).toBeGreaterThan(1);
    for (const call of historyCalls) {
      const [method, target] = call.split(" ");
      expect(method).toBe("GET");
      expect(target?.startsWith(`/api/affinity-bindings/${DOWNSTREAM_KEY_ID}/${encoded}`)).toBe(
        true,
      );
      expect(target).not.toContain(promptCacheKey);
      const url = new URL(target ?? "http://token-ne.invalid", "http://token-ne.invalid");
      for (const [name, value] of url.searchParams) {
        expect(["cursor", "limit", "window"]).toContain(name);
        expect(value).not.toContain(promptCacheKey);
      }
    }
    // The tail filters server-side by downstream key: the raw prompt cache key
    // never reaches a subscription parameter (REQ-LIVE-027).
    const topics = live.calls.at(-1)?.topics ?? [];
    expect(topics.length).toBeGreaterThan(0);
    for (const spec of topics) expect(JSON.stringify(spec)).not.toContain(promptCacheKey);
    expect(calls.filter((call) => call.includes(promptCacheKey)).length).toBe(0);
  });

  it("writes through the affinity API on a directly opened URL", async () => {
    let reset = 0;
    const calls = stubFetch({
      affinity: (pathname, init) => {
        if (init?.method === "POST" && pathname.endsWith("/reset")) {
          reset += 1;
          return Response.json({
            downstream_key_id: DOWNSTREAM_KEY_ID,
            epoch: 6,
            fallback: null,
            bindings: [],
          });
        }
        return Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 5,
          fallback: {
            upstream_id: "demo-upstream-1",
            upstream_name: "演示上游",
            updated_at: new Date().toISOString(),
          },
          bindings: [],
        });
      },
      history: () => Response.json({ records: [], next_cursor: null }),
    });
    renderConversation(CONVERSATION_PATH, conversationLive([]));
    expect(await screen.findByText("会话亲和")).toBeTruthy();
    expect(await screen.findByText("人工")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重置会话" }));
    const confirm = (await screen.findAllByRole("button", { name: "重置" })).at(-1);
    if (!confirm) throw new Error("missing 重置 confirmation");
    fireEvent.click(confirm);
    await waitFor(() => expect(reset).toBe(1));
    expect(calls).toContain(
      `POST /api/affinity-bindings/${DOWNSTREAM_KEY_ID}/${PROMPT_CACHE_KEY}/reset`,
    );
  });

  it("disables every write operation when conversation affinity is off", async () => {
    stubFetch({
      features: [{ key: "routing.conversation_affinity", enabled: false }],
      affinity: () =>
        Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 5,
          fallback: {
            upstream_id: "demo-upstream-1",
            upstream_name: "演示上游",
            updated_at: new Date().toISOString(),
          },
          bindings: [],
        }),
      history: () => Response.json({ records: [], next_cursor: null }),
    });
    renderConversation(CONVERSATION_PATH, conversationLive([]));
    expect(await screen.findByText("会话亲和已关闭")).toBeTruthy();
    expect((screen.getByRole("button", { name: "绑定到上游" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole("button", { name: "清除 fallback" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((screen.getByRole("button", { name: "重置会话" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("sends no DELETE until the clear-fallback confirmation is accepted", async () => {
    let clears = 0;
    const calls = stubFetch({
      affinity: (pathname, init) => {
        if (init?.method === "DELETE" && pathname.endsWith("/fallback")) {
          clears += 1;
          return Response.json({
            downstream_key_id: DOWNSTREAM_KEY_ID,
            epoch: 6,
            fallback: null,
            bindings: [],
          });
        }
        return Response.json({
          downstream_key_id: DOWNSTREAM_KEY_ID,
          epoch: 5,
          fallback: {
            upstream_id: "demo-upstream-1",
            upstream_name: "演示上游",
            updated_at: new Date().toISOString(),
          },
          bindings: [],
        });
      },
      history: () => Response.json({ records: [], next_cursor: null }),
    });
    renderConversation(CONVERSATION_PATH, conversationLive([]));
    expect(await screen.findByText("人工")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "清除 fallback" }));
    // Opening the confirmation is not consent: nothing is written yet.
    expect(clears).toBe(0);
    expect(calls.some((call) => call.startsWith("DELETE "))).toBe(false);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "清除 fallback" }));
    await waitFor(() => expect(clears).toBe(1));
    expect(calls).toContain(
      `DELETE /api/affinity-bindings/${DOWNSTREAM_KEY_ID}/${PROMPT_CACHE_KEY}/fallback`,
    );
  });

  it("renders a demo conversation's whole history instead of collapsing it by id", async () => {
    const runtime = createDemoRuntime("live-conversation");
    const restore = installMockTransport(runtime.state);
    try {
      setLiveTransport(createDemoLiveTransport(runtime));
      render(
        <MemoryRouter
          initialEntries={[
            `/live/conversations/demo-scene-key-1/demo-scene-cache-2?section=records`,
          ]}
        >
          <QueryClientProvider client={createQueryClient()}>
            <Routes>
              <Route path="/live" element={<p>工作集会话列表</p>} />
              <Route
                path="/live/conversations/:downstream_key_id/:prompt_cache_key"
                element={<ConversationDetailPage />}
              />
            </Routes>
          </QueryClientProvider>
        </MemoryRouter>,
      );
      // The demo history holds 30 rows for this conversation; a request id
      // shared by three of them would leave only three rendered after the merge.
      const rows = await screen.findAllByRole(
        "button",
        { name: /查看实时记录/ },
        { timeout: 5000 },
      );
      expect(rows.length).toBeGreaterThan(3);
    } finally {
      restore();
    }
  });
});
