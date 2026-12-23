// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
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
} from "../live/contract";
import type { LiveStreamOptions, OpenLiveStream } from "../live/transport";
import { resetLiveTransport, setLiveTransport } from "../live/transport";
import UpstreamDetailPage from "./detail";

const UPSTREAM_ID = "demo-scene-upstream-1";
const UPSTREAM_PATH = `/upstreams/demo-scene-upstream-1/conversations`;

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
    window: latency({ duration_avg_ms: 3_300, ttft_avg_ms: 700, ttfb_avg_ms: 260 }),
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

function detailUpstream() {
  return {
    id: UPSTREAM_ID,
    name: "演示上游",
    kind: "api_key",
    base_url: "https://upstream.invalid/v1",
    auth_style: "bearer",
    enabled: true,
    tier: "standard",
    egress_proxy_ids: [],
    egress_selection: "sticky",
    capabilities_revision: 7,
    models: [{ upstream_model_id: "atlas-1", model_id: "demo-scene-atlas", tier: null }],
    created_at: new Date(RECORD_EPOCH - 60_000).toISOString(),
    updated_at: new Date(RECORD_EPOCH - 30_000).toISOString(),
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

function stubFetch(
  handlers: {
    history?: (url: URL) => Response;
    upstreams?: unknown[];
    onRequest?: (url: URL, init?: RequestInit) => Response | undefined;
  } = {},
) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://token-ne.invalid");
      calls.push(`${(init?.method ?? "GET").toUpperCase()} ${url.pathname}${url.search}`);
      const custom = handlers.onRequest?.(url, init);
      if (custom) return custom;
      if (url.pathname === "/api/upstreams")
        return Response.json({
          data: handlers.upstreams ?? [detailUpstream()],
        });
      if (url.pathname === "/api/requests")
        return handlers.history?.(url) ?? Response.json({ data: [], next_cursor: null });
      if (url.pathname === "/api/data-plane-settings")
        return Response.json({ stream_usage_injection: false });
      if (url.pathname === "/api/upstream-providers")
        return Response.json({ version: 1, data: [] });
      if (url.pathname === "/api/downstream-keys") return Response.json({ data: [] });
      if (url.pathname === "/api/features") return Response.json({ data: [] });
      return Response.json({ data: [] });
    }),
  );
  return calls;
}

function renderUpstream(path: string, live: MockLive) {
  setLiveTransport(live.open);
  const router = createMemoryRouter(
    [
      { path: "/live", element: <p>工作集会话列表</p> },
      { path: "/upstreams/:upstream_id", element: <UpstreamDetailPage /> },
      { path: "/upstreams/:upstream_id/:tab", element: <UpstreamDetailPage /> },
    ],
    { initialEntries: [path] },
  );
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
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
  it("opens the upstream named by the URL, keeps 最近 5 分钟 before 今日 and one row one line", async () => {
    const live = upstreamLive();
    stubFetch();
    renderUpstream(UPSTREAM_PATH, live);
    expect(await screen.findByRole("heading", { name: "演示上游" })).toBeTruthy();
    expect(screen.queryByText("工作集会话列表")).toBeNull();
    expect(await screen.findByRole("link", { name: "demo-scene-cache-9" })).toBeTruthy();
    // A direct deep link has no source state, so back returns to the upstream
    // list instead of a conversation or live grid (REQ-LIVE-029).
    const back = screen.getByRole("link", { name: "返回上游列表" });
    expect(back.getAttribute("href")).toBe("/upstreams?presentation=list");
    expect(screen.getByRole("link", { name: "demo-scene-cache-9" }).getAttribute("href")).toBe(
      "/live/conversations/demo-scene-key-2/demo-scene-cache-9",
    );
    expect(latestTopic(live, "live.upstream-detail")?.params).toEqual(
      expect.objectContaining({ upstream_id: UPSTREAM_ID, section: "conversations", limit: 20 }),
    );

    const table = screen.getByRole("table", { name: "上游对话" });
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((cell) => cell.textContent?.trim() ?? "");
    // The 5-minute window is its own column and precedes the selected window.
    const windowHeader = headers.find((header) => header.startsWith("所选窗口"));
    expect(windowHeader).toBeTruthy();
    expect(headers.indexOf(windowHeader ?? "")).toBeGreaterThan(headers.indexOf("最近 5 分钟"));
    const row = within(table).getByRole("link", { name: "demo-scene-cache-9" }).closest("tr");
    const cells = within(row as HTMLElement).getAllByRole("cell");
    const m5 = cells[headers.indexOf("最近 5 分钟")];
    const today = cells[headers.indexOf(windowHeader ?? "")];
    // Each window keeps its own numbers: swapping the two columns cannot pass.
    expect(m5.textContent).toContain("1,200 ms");
    expect(m5.textContent).not.toContain("3,300 ms");
    expect(today.textContent).toContain("3,300 ms");
    expect(today.textContent).not.toContain("1,200 ms");
    // 总耗时 leads, TTFT follows, 上游 TTFB is auxiliary; only the primary
    // value carries the emphasis that says so.
    expect([...m5.querySelectorAll("dt")].map((node) => node.textContent)).toEqual([
      "总耗时",
      "TTFT",
      "上游 TTFB",
    ]);
    const emphasis = [...m5.querySelectorAll("dd")];
    expect(emphasis[0].className).toContain("font-medium");
    expect(emphasis[0].className).toContain("text-sm");
    expect(emphasis[1].className).not.toContain("font-medium");
    expect(emphasis[2].className).toContain("muted");
    // A virtualized row is one fixed line: the long key and the model list are
    // clamped, and the full value stays in the tooltip (SPEC.md:335).
    const key = within(table).getByRole("link", { name: "demo-scene-cache-9" });
    expect(key.className).toContain("block max-w-40 truncate");
    expect(key.getAttribute("title")).toBeNull();
    fireEvent.focus(key);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toBe("demo-scene-cache-9");
    expect(cells[headers.indexOf("模型")].textContent?.trim()).toBe("atlas-1");
  });

  it("addresses 对话 / 模型 / 记录 through the path tab", async () => {
    const live = upstreamLive();
    const calls = stubFetch();
    const router = renderUpstream(`/upstreams/demo-scene-upstream-1/models`, live);
    expect(await screen.findByRole("heading", { name: "模型" })).toBeTruthy();
    expect(await screen.findByText("atlas-1")).toBeTruthy();
    expect(latestTopic(live, "live.upstream-detail")?.params).toEqual(
      expect.objectContaining({ section: "models" }),
    );

    fireEvent.click(screen.getByRole("link", { name: "记录" }));
    expect(await screen.findByRole("heading", { name: "记录" })).toBeTruthy();
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/upstreams/demo-scene-upstream-1/records"),
    );
    await waitFor(() =>
      expect(
        calls.some((call) => call.startsWith("GET /api/requests?")) &&
          calls.some((call) => call.includes(`upstream=${UPSTREAM_ID}`)),
      ).toBe(true),
    );
    expect(latestTopic(live, "live.records")?.params?.filters).toEqual({ upstream: UPSTREAM_ID });

    fireEvent.click(screen.getByRole("link", { name: "路由" }));
    expect(await screen.findByRole("heading", { name: "路由轨迹" })).toBeTruthy();
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/upstreams/demo-scene-upstream-1/route"),
    );
    expect(
      await waitFor(() =>
        expect(
          calls.some((call) =>
            call.startsWith(
              "GET /api/route-traces?upstream_id=demo-scene-upstream-1&scope=terminal&limit=20",
            ),
          ),
        ).toBe(true),
      ),
    ).toBeTruthy();
  });

  it("preserves the selected window when switching detail tabs", async () => {
    const live = upstreamLive();
    stubFetch();
    const router = renderUpstream(
      `/upstreams/demo-scene-upstream-1/conversations?upstream_detail_window=1w`,
      live,
    );
    expect(await screen.findByRole("heading", { name: "演示上游" })).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "模型" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/upstreams/demo-scene-upstream-1/models"),
    );
    expect(new URLSearchParams(router.state.location.search).get("upstream_detail_window")).toBe(
      "1w",
    );
    await waitFor(() =>
      expect(latestTopic(live, "live.upstream-detail")?.params).toEqual(
        expect.objectContaining({ section: "models", window: "1w" }),
      ),
    );
    fireEvent.click(screen.getByRole("link", { name: "查看该上游的记录" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/upstreams/demo-scene-upstream-1/records"),
    );
    expect(new URLSearchParams(router.state.location.search).get("upstream_detail_window")).toBe(
      "1w",
    );
  });

  it("redirects a bare detail URL to the conversations tab and keeps its query", async () => {
    const live = upstreamLive();
    stubFetch();
    const router = renderUpstream(`/upstreams/demo-scene-upstream-1?scope=touched`, live);
    expect(await screen.findByRole("heading", { name: "演示上游" })).toBeTruthy();
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/upstreams/demo-scene-upstream-1/conversations"),
    );
    expect(router.state.location.search).toBe("?scope=touched");
  });

  it("renders the unavailable state for an unknown detail tab", async () => {
    stubFetch();
    renderUpstream(`/upstreams/demo-scene-upstream-1/bogus`, upstreamLive());
    expect(await screen.findByText("上游不可用")).toBeTruthy();
    expect(screen.getByText("该上游详情分区不存在；请从上方分区重新选择。")).toBeTruthy();
  });

  it("opens the settings tab as the full editor and stays there after saving", async () => {
    const live = upstreamLive();
    let savedBody: Record<string, unknown> | undefined;
    stubFetch({
      onRequest: (url, init) => {
        if (url.pathname === `/api/upstreams/${UPSTREAM_ID}` && init?.method === "PUT") {
          savedBody = JSON.parse(String(init.body));
          return Response.json({ ...detailUpstream(), ...savedBody });
        }
        return undefined;
      },
    });
    const router = renderUpstream(`/upstreams/${UPSTREAM_ID}/settings`, live);
    expect(await screen.findByRole("heading", { name: "演示上游" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "模型绑定" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "设置" }).getAttribute("aria-current")).toBe("page");
    expect(router.state.location.pathname).toBe(`/upstreams/${UPSTREAM_ID}/settings`);
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "改名上游" } });
    fireEvent.click(screen.getByRole("button", { name: "保存上游" }));
    await waitFor(() => expect(savedBody).toBeDefined());
    expect(savedBody?.name).toBe("改名上游");
    expect(await screen.findByText("已保存；配置将在下一轮快照生效。")).toBeTruthy();
    expect(router.state.location.pathname).toBe(`/upstreams/${UPSTREAM_ID}/settings`);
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
    renderUpstream("/upstreams/bad%20id/conversations", upstreamLive());
    expect(await screen.findByText("上游不可用")).toBeTruthy();
    expect(screen.getByText("地址里的上游标识无效或缺失。")).toBeTruthy();
  });

  it("renders a bound-but-idle conversation as 0 and — instead of a fabricated metric", async () => {
    // Members of the 5-minute snapshot that took no call in this window still
    // appear; their numbers are the real 0 or an explicit — (REQ-LIVE-028).
    const live = upstreamLive({
      conversations: [
        {
          ...conversationRow(4),
          requests: 0,
          success_requests: 0,
          failure_requests: 0,
          total_tokens: 0,
          cached_input_tokens: 0,
          cost_usd: null,
          last_at: null,
        },
      ],
      metrics: [],
    });
    stubFetch();
    renderUpstream(UPSTREAM_PATH, live);
    const table = await screen.findByRole("table", { name: "上游对话" });
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((cell) => cell.textContent?.trim() ?? "");
    const row = within(table).getByRole("link", { name: "demo-scene-cache-4" }).closest("tr");
    const cells = within(row as HTMLElement).getAllByRole("cell");
    expect(cells[headers.indexOf("请求")].textContent?.replace(/\s+/g, " ")).toBe(
      "0 / 成功 0 · 失败 0",
    );
    expect(cells[headers.indexOf("费用")].textContent).toBe("—");
    expect(cells[headers.indexOf("最近调用")].textContent).toBe("—");
    // No batched metrics row for an idle conversation: 未知, never a zero.
    expect(cells[headers.indexOf("最近 5 分钟")].textContent).toBe("—");
    expect(cells[headers.indexOf("所选窗口（24h）")].textContent).toBe("—");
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

  it("refreshes the page it already holds instead of freezing at the first frame", async () => {
    // The topic re-emits the same current (cursor, limit) with a fresh
    // captured_at every few seconds: the answered page carries the new rows and
    // metrics and must replace the stored one, not be dropped as a duplicate.
    const live = upstreamLive();
    stubFetch();
    renderUpstream(UPSTREAM_PATH, live);
    expect(await screen.findByText("1,200 ms")).toBeTruthy();
    const refreshed = conversationRow(9);
    live.push({
      type: "live",
      topic: "live.upstream-detail",
      cursor: "live.upstream-detail:2",
      payload: {
        captured_at: new Date().toISOString(),
        upstream_id: UPSTREAM_ID,
        section: "conversations",
        limit: 20,
        next_cursor: null,
        has_more: false,
        truncated: 0,
        conversations: [{ ...refreshed, requests: 9, total_tokens: 4_200 }],
        metrics: [metricsFor("conversation", refreshed.key, latency({ duration_avg_ms: 7_700 }))],
      },
    });
    expect(await screen.findByText("7,700 ms")).toBeTruthy();
    expect(screen.queryByText("1,200 ms")).toBeNull();
    // The replacement stays one page: the row is updated, not appended.
    expect(screen.getAllByRole("link", { name: "demo-scene-cache-9" })).toHaveLength(1);
    expect(await screen.findByText("1 行")).toBeTruthy();
    const table = screen.getByRole("table", { name: "上游对话" });
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((cell) => cell.textContent?.trim() ?? "");
    const row = within(table).getByRole("link", { name: "demo-scene-cache-9" }).closest("tr");
    const cells = within(row as HTMLElement).getAllByRole("cell");
    expect(cells[headers.indexOf("请求")].textContent?.replace(/\s+/g, " ")).toBe(
      "9 / 成功 3 · 失败 1",
    );
    expect(cells[headers.indexOf("Token")].textContent).toContain("4,200");
  });

  it("counts only calls that actually landed on this upstream", async () => {
    const live = upstreamLive({ tail: [record(1), record(2, "demo-scene-upstream-2")] });
    stubFetch();
    renderUpstream(`/upstreams/demo-scene-upstream-1/records`, live);
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-1" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "查看实时记录 demo-event-2" })).toBeNull();
    expect(latestTopic(live, "live.records")?.params?.filters).toEqual({ upstream: UPSTREAM_ID });
  });

  it("keeps the record list on the upstream's own filter", async () => {
    const live = upstreamLive({ tail: [record(1)] });
    // A server that honours the filter: without this page's upstream id the
    // history answers with another upstream's row, so a dropped or redirected
    // filter shows in the recorded call and in the row on screen.
    const calls = stubFetch({
      history: (url) =>
        Response.json({
          data: [
            url.searchParams.get("upstream") === UPSTREAM_ID
              ? record(3)
              : record(3, "demo-scene-upstream-2"),
          ],
          next_cursor: null,
        }),
    });
    renderUpstream(`/upstreams/demo-scene-upstream-1/records`, live);
    expect(await screen.findByRole("heading", { name: "记录" })).toBeTruthy();
    // The stored history carries this page's upstream literally.
    await waitFor(() =>
      expect(calls.some((call) => call.startsWith("GET /api/requests?"))).toBe(true),
    );
    const history = calls.find((call) => call.startsWith("GET /api/requests?"));
    const url = new URL(`http://token-ne.invalid${history?.slice("GET ".length) ?? ""}`);
    expect(url.searchParams.get("upstream")).toBe(UPSTREAM_ID);
    expect(url.searchParams.get("limit")).toBe("50");
    // Both halves of the section are addressed by the upstream: the history row
    // the filter admitted plus the tail the subscription matches locally.
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-1" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-3" })).toBeTruthy();
    expect(latestTopic(live, "live.records")?.params?.filters).toEqual({ upstream: UPSTREAM_ID });
  });
});
