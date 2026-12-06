// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import type {
  LiveFrame,
  LiveRecord,
  LiveTopicSpec,
  UpstreamDetailConversation,
  UpstreamDetailLatency,
  UpstreamDetailMetrics,
  UpstreamDetailModel,
} from "./contract";
import type { LiveStreamOptions, OpenLiveStream } from "./transport";
import { resetLiveTransport, setLiveTransport } from "./transport";
import UpstreamDetailPage from "./upstream-detail";

const UPSTREAM_ID = "demo-scene-upstream-1";
const UPSTREAM_PATH = `/live/upstreams/${UPSTREAM_ID}`;

function latency(overrides: Partial<UpstreamDetailLatency> = {}): UpstreamDetailLatency {
  return {
    ttft_avg_ms: 300,
    ttft_p95_ms: 600,
    ttfb_avg_ms: 120,
    ttfb_p95_ms: 240,
    duration_avg_ms: 1_200,
    duration_p95_ms: 2_400,
    ...overrides,
  };
}

function conversationRow(index: number): UpstreamDetailConversation {
  return {
    key: `demo-scene-key-2|demo-scene-cache-${index}`,
    downstream_key_id: "demo-scene-key-2",
    prompt_cache_key: `demo-scene-cache-${index}`,
    models: ["atlas-1"],
    requests: 4,
    success_requests: 3,
    failure_requests: 1,
    total_tokens: 1_200,
    cached_input_tokens: 300,
    cost_usd: 0.002,
    last_at: new Date().toISOString(),
  };
}

function modelRow(index: number): UpstreamDetailModel {
  return {
    model: `atlas-${index}`,
    requests: 3,
    total_tokens: 900,
    cached_input_tokens: 200,
    cost_usd: 0.001,
    last_at: new Date().toISOString(),
  };
}

function metricsFor(
  scope: "conversation" | "model",
  key: string,
  m5 = latency(),
): UpstreamDetailMetrics {
  return {
    scope,
    key,
    m5,
    today: latency({ duration_avg_ms: 3_300, ttft_avg_ms: 700, ttfb_avg_ms: 260 }),
  };
}

/** One clock for the whole file, so pages and tails share a timeline. */
const RECORD_EPOCH = Date.now();

function record(index: number, upstreamId = UPSTREAM_ID): LiveRecord {
  return {
    event_id: `demo-event-${index}`,
    request_id: `demo-request-${index}`,
    occurred_at: new Date(RECORD_EPOCH - index * 1_000).toISOString(),
    requested_model: "atlas-1",
    resolved_model: "atlas-1",
    upstream_id: upstreamId,
    upstream_name: upstreamId === UPSTREAM_ID ? "演示上游" : "另一个上游",
    downstream_key_id: "demo-scene-key-2",
    prompt_cache_key: "demo-scene-cache-9",
    source: "demo-core-1",
    http_status: 200,
    outcome: "success",
    attempt_count: 1,
    duration_ms: 900,
    total_tokens: 300,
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
        options.onFrame({ type: "snapshot", topic: spec.name, cursor: `${spec.name}:1`, payload });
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

interface DetailFixture {
  conversations?: UpstreamDetailConversation[];
  models?: UpstreamDetailModel[];
  metrics?: UpstreamDetailMetrics[];
  tail?: LiveRecord[];
  /** Rows the second page repeats from the first, to prove deduplication. */
  overlap?: number;
}

function upstreamLive(fixture: DetailFixture = {}): MockLive {
  const conversations = fixture.conversations ?? [conversationRow(9)];
  const models = fixture.models ?? [modelRow(1)];
  const metrics = fixture.metrics ?? [
    metricsFor("conversation", conversations[0]?.key ?? ""),
    metricsFor("model", models[0]?.model ?? ""),
  ];
  return mockLive((spec) => {
    if (spec.name === "live.upstream-detail") {
      const params = (spec.params ?? {}) as { section?: string; limit?: number; cursor?: string };
      const section = params.section === "models" ? "models" : "conversations";
      const limit = params.limit ?? 20;
      const offset = Number(params.cursor?.match(/-(\d+)$/)?.[1] ?? 0);
      const all = section === "models" ? models : conversations;
      const start = offset === 0 ? 0 : Math.max(0, offset - (fixture.overlap ?? 0));
      const page = all.slice(start, start + limit);
      const next = offset + limit < all.length ? `demo-scene-cursor-${offset + limit}` : null;
      return {
        captured_at: new Date().toISOString(),
        upstream_id: UPSTREAM_ID,
        section,
        limit,
        next_cursor: next,
        has_more: next !== null,
        truncated: 0,
        [section]: page,
        metrics,
      };
    }
    if (spec.name === "live.records") return { records: fixture.tail ?? [], next_cursor: null };
    return null;
  });
}

function stubFetch(handlers: { history?: (url: URL) => Response; upstreams?: unknown[] } = {}) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://token-ne.invalid");
      calls.push(`${(init?.method ?? "GET").toUpperCase()} ${url.pathname}${url.search}`);
      if (url.pathname === "/api/upstreams")
        return Response.json({
          data: handlers.upstreams ?? [{ id: UPSTREAM_ID, name: "演示上游", enabled: true }],
        });
      if (url.pathname === "/api/requests")
        return handlers.history?.(url) ?? Response.json({ data: [], next_cursor: null });
      if (url.pathname === "/api/downstream-keys") return Response.json({ data: [] });
      if (url.pathname === "/api/features") return Response.json({ data: [] });
      return Response.json({ data: [] });
    }),
  );
  return calls;
}

function renderUpstream(path: string, live: MockLive) {
  setLiveTransport(live.open);
  return render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={createQueryClient()}>
        <Routes>
          <Route path="/live" element={<p>工作集会话列表</p>} />
          <Route path="/live/upstreams/:upstream_id" element={<UpstreamDetailPage />} />
        </Routes>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

function latestTopic(live: MockLive, name: string) {
  return live.calls.at(-1)?.topics.find((topic) => topic.name === name);
}

afterEach(() => {
  cleanup();
  resetLiveTransport();
  vi.unstubAllGlobals();
});

describe("upstream detail page", () => {
  it("opens the upstream named by the URL with metric hierarchy and its own cursor", async () => {
    const live = upstreamLive();
    stubFetch();
    renderUpstream(UPSTREAM_PATH, live);
    expect(await screen.findByRole("heading", { name: "演示上游" })).toBeTruthy();
    expect(screen.queryByText("工作集会话列表")).toBeNull();
    expect(await screen.findByRole("link", { name: "demo-scene-cache-9" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "demo-scene-cache-9" }).getAttribute("href")).toBe(
      "/live/conversations/demo-scene-key-2/demo-scene-cache-9",
    );
    // Duration leads, TTFT follows, upstream TTFB is auxiliary: all three are
    // labelled per window, for the 5-minute and the today block.
    expect(screen.getAllByText("总耗时").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("TTFT").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("上游 TTFB").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText(/1,200 ms/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/3,300 ms/).length).toBeGreaterThan(0);
    expect(latestTopic(live, "live.upstream-detail")?.params).toEqual(
      expect.objectContaining({ upstream_id: UPSTREAM_ID, section: "conversations", limit: 20 }),
    );
  });

  it("addresses 对话 / 模型 / 记录 through the section query", async () => {
    const live = upstreamLive();
    const calls = stubFetch();
    renderUpstream(`${UPSTREAM_PATH}?section=models`, live);
    expect(await screen.findByRole("heading", { name: "模型" })).toBeTruthy();
    expect(await screen.findByText("atlas-1")).toBeTruthy();
    expect(latestTopic(live, "live.upstream-detail")?.params).toEqual(
      expect.objectContaining({ section: "models" }),
    );

    fireEvent.click(screen.getByRole("link", { name: "记录" }));
    expect(await screen.findByRole("heading", { name: "记录" })).toBeTruthy();
    await waitFor(() =>
      expect(
        calls.some((call) => call.startsWith("GET /api/requests?")) &&
          calls.some((call) => call.includes(`upstream=${UPSTREAM_ID}`)),
      ).toBe(true),
    );
    expect(latestTopic(live, "live.records")?.params?.filters).toEqual({ upstream: UPSTREAM_ID });
  });

  it("renders the unavailable state for an unknown upstream id", async () => {
    const live = upstreamLive();
    stubFetch({ upstreams: [{ id: "demo-scene-upstream-9", name: "别的上游", enabled: true }] });
    renderUpstream(UPSTREAM_PATH, live);
    expect(await screen.findByText("上游不可用")).toBeTruthy();
    expect(screen.getByText("该上游不存在或已归档，无法定位这个页面。")).toBeTruthy();
    expect(screen.queryByText("工作集会话列表")).toBeNull();
  });

  it("renders the unavailable state for a malformed upstream id", async () => {
    stubFetch();
    renderUpstream("/live/upstreams/bad%20id", upstreamLive());
    expect(await screen.findByText("上游不可用")).toBeTruthy();
    expect(screen.getByText("地址里的上游标识无效或缺失。")).toBeTruthy();
  });

  it("appends older rows through the section cursor without duplicating one", async () => {
    const live = upstreamLive({
      conversations: Array.from({ length: 25 }, (_, index) => conversationRow(index)),
      overlap: 1,
    });
    stubFetch();
    renderUpstream(UPSTREAM_PATH, live);
    expect(await screen.findByText("20 行")).toBeTruthy();
    expect(screen.getByText("游标加载更早的行")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "加载更早" }));
    // 20 rows plus 5 more, minus the one the second page repeats.
    expect(await screen.findByText("25 行")).toBeTruthy();
    expect(screen.getByText("已到最早")).toBeTruthy();
    expect(latestTopic(live, "live.upstream-detail")?.params).toEqual(
      expect.objectContaining({ cursor: "demo-scene-cursor-20" }),
    );
    // A new page size restarts the section instead of replaying a cursor.
    fireEvent.click(screen.getByRole("button", { name: "50" }));
    expect(await screen.findByText("25 行")).toBeTruthy();
    const restarted = latestTopic(live, "live.upstream-detail")?.params;
    expect(restarted).toEqual(expect.objectContaining({ limit: 50 }));
    expect(restarted).not.toHaveProperty("cursor");
  });

  it("counts only calls that actually landed on this upstream", async () => {
    const live = upstreamLive({ tail: [record(1), record(2, "demo-scene-upstream-2")] });
    stubFetch();
    renderUpstream(`${UPSTREAM_PATH}?section=records`, live);
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-1" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "查看实时记录 demo-event-2" })).toBeNull();
    expect(latestTopic(live, "live.records")?.params?.filters).toEqual({ upstream: UPSTREAM_ID });
  });

  it("keeps the record list on the upstream's own filter", async () => {
    const live = upstreamLive({ tail: [record(1)] });
    stubFetch({
      history: () =>
        Response.json({ data: [record(3, "demo-scene-upstream-2")], next_cursor: null }),
    });
    renderUpstream(`${UPSTREAM_PATH}?section=records`, live);
    expect(await screen.findByRole("heading", { name: "记录" })).toBeTruthy();
    // Both halves of the section are addressed by the upstream: the stored
    // history through the request filter, the tail through the subscription.
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-1" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-3" })).toBeTruthy();
    expect(latestTopic(live, "live.records")?.params?.filters).toEqual({ upstream: UPSTREAM_ID });
  });
});
