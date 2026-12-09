// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mainSections, pageTitleFor } from "../../app/system-nav";
import { createQueryClient } from "../../lib/query-client";
import type { DownstreamKey } from "../keys/api";
import type { Upstream } from "../upstreams/api";
import type { LiveFrame, LiveRecord, LiveTopicName } from "./contract";
import LivePage from "./page";
import type { LiveStreamOptions, OpenLiveStream } from "./transport";
import { resetLiveTransport, setLiveTransport } from "./transport";

function record(index: number): LiveRecord {
  return {
    event_id: `demo-event-${index}`,
    request_id: `demo-record-${index}`,
    occurred_at: new Date(Date.now() - index * 5_000).toISOString(),
    endpoint: "/v1/chat/completions",
    requested_model: "atlas-1",
    resolved_model: "atlas-1",
    upstream_model: "atlas-1",
    upstream_id: "demo-upstream-1",
    upstream_name: "演示上游",
    downstream_key_id: "demo-key-1",
    prompt_cache_key: `demo-cache-${index}`,
    source: "demo-core-1",
    egress_mode: "direct",
    http_status: 200,
    outcome: "success",
    attempt_count: 1,
    ttft_ms: 180,
    duration_ms: 1_200,
    total_tokens: 420,
    input_tokens: 240,
    cached_input_tokens: 100,
    output_tokens: 180,
    cost_usd: 0.0009,
  };
}

function basePayloads(): Partial<Record<LiveTopicName, unknown>> {
  // One tick feeds both topics, so their `captured_at` must agree
  // (contracts/live-events.md:43).
  const capturedAt = new Date().toISOString();
  return {
    "live.summary": {
      range: "today",
      totals: {
        requests: 1840,
        success_requests: 1760,
        failure_requests: 80,
        success_rate: 0.956,
        total_tokens: 240_000,
        input_tokens: 140_000,
        cached_input_tokens: 60_000,
        output_tokens: 100_000,
        cost_usd: 0.92,
        cost_known_requests: 1700,
        cost_unknown_requests: 140,
        p50_ttft_ms: 210,
        p95_ttft_ms: 950,
        p50_latency_ms: 1_400,
        p95_latency_ms: 5_200,
        avg_attempts: 1.06,
      },
      rates: { tpm: 8_400, spend_per_min: 0.4 },
      active: { inflight: 2, queued: 0, parallel_conversations: 2 },
      comparisons: {
        requests: 0.04,
        total_tokens: null,
        cost_usd: 0.02,
        p95_ttft_ms: null,
        p95_latency_ms: 0.08,
      },
    },
    "live.active": {
      captured_at: new Date().toISOString(),
      overflow: 0,
      records: [
        {
          request_id: "demo-active-1",
          instance_id: "demo-core-1",
          resolved_model: "atlas-1",
          phase: "responding",
          started_at: new Date(Date.now() - 12_000).toISOString(),
          ttft_ms: 180,
          attempt_count: 1,
        },
      ],
    },
    "live.records": { records: [record(0), record(1)], next_cursor: null },
    "live.conversations": {
      conversations: [
        {
          key: "demo-key-1|demo-cache-0",
          downstream_key_id: "demo-key-1",
          prompt_cache_key: "demo-cache-0",
          models: ["atlas-1"],
          requests: 2,
          success_requests: 2,
          failure_requests: 0,
          total_tokens: 840,
          cost_usd: 0.0018,
          first_at: new Date(Date.now() - 60_000).toISOString(),
          last_at: new Date().toISOString(),
          recent: [record(0)],
          sparkline: [{ bucket: new Date().toISOString(), requests: 2 }],
          affinity: [
            {
              model: "atlas-1",
              effective_upstream_id: "demo-upstream-1",
              effective_upstream_name: "演示上游",
              source: "exact",
              generation: 4,
            },
          ],
        },
      ],
      has_more: false,
      captured_at: capturedAt,
    },
    "live.models": {
      models: [
        {
          model: "atlas-1",
          requests: 120,
          tpm: 8_400,
          streaming_requests: 90,
          avg_response_ms: 1_200,
          avg_ttft_ms: 210,
          wall_clock_ms: 60_000,
          cumulative_ms: 144_000,
          parallelism: 3,
        },
      ],
    },
    "live.errors": {
      scope: "service",
      total_failures: 80,
      actionable_failure_rate: 0.75,
      attempt_count: 92,
      rewritten_count: 12,
      top: [
        { reason: "upstream_http_error", count: 60 },
        { reason: "upstream_timeout", count: 20 },
      ],
    },
    "live.routing": {
      decisions: [
        {
          at: new Date().toISOString(),
          request_id: "demo-record-0",
          model: "atlas-1",
          upstream_id: "demo-upstream-1",
          upstream_name: "演示上游",
          upstream_model: "atlas-1",
          attempt: 1,
          retry_reason: null,
          status_rewritten_from: null,
          egress_mode: "direct",
          result: "success",
          candidates: [
            {
              upstream_id: "demo-upstream-1",
              upstream_name: "演示上游",
              upstream_model: "atlas-1",
              state: "available",
              selected: true,
              reason: null,
            },
            {
              upstream_id: "demo-upstream-2",
              upstream_model: "atlas-1",
              state: "proxy_unavailable",
              selected: false,
              reason: "proxy_unavailable",
            },
          ],
        },
      ],
      lanes: [
        {
          model: "atlas-1",
          upstream_id: "demo-upstream-1",
          upstream_name: "演示上游",
          upstream_model: "atlas-1",
          decisions: 1,
          successes: 1,
          failures: 0,
          first_at: new Date().toISOString(),
          last_at: new Date().toISOString(),
        },
      ],
    },
    "live.egress": {
      profiles: [
        {
          id: "demo-proxy-1",
          name: "演示代理",
          runtime_state: "ready",
          effective_enabled: true,
          bound_upstreams: 1,
          last_test: { ok: true, at: new Date().toISOString() },
          last_error: null,
          affected_upstreams: [],
          windows: {
            m5: { direct: 1, proxy: 12 },
            h1: { direct: 3, proxy: 140 },
            h24: { direct: 9, proxy: 2_600 },
          },
          trend: [],
        },
      ],
    },
    "live.system": {
      last_event_at: new Date().toISOString(),
      ingest_lag_ms: 240,
      spool: {
        attached: true,
        unacked_events: 3,
        bytes: 2_048,
        oldest_unacked_at: new Date(Date.now() - 20_000).toISOString(),
      },
      instances: [
        {
          instance_id: "demo-core-1",
          state: "running",
          weight: 100,
          inflight: 2,
          config_revision: 12,
          heartbeat_age_ms: 1_500,
          live_supported: true,
          spool_attached: true,
        },
      ],
      connection: { status: "live", last_message_at: new Date().toISOString(), skipped: 0 },
      active_overflow: 0,
    },
    "live.upstreams": {
      upstreams: [
        {
          id: "demo-upstream-1",
          name: "演示上游",
          enabled: true,
          egress_proxy_id: "demo-proxy-1",
          runtime_state: "ready",
          bound_models: 2,
          windows: {
            m5: { requests: 12, success: 11, failure: 1 },
            h1: { requests: 140, success: 131, failure: 9 },
          },
          affinity_conversations: 3,
          affinity_models: ["atlas-1"],
          affinity_targets: [
            {
              model: "atlas-1",
              effective_upstream_id: "demo-upstream-1",
              effective_upstream_name: "演示上游",
              conversation_count: 3,
            },
          ],
          last_error: "upstream_http_error",
          last_test: { ok: true, at: new Date().toISOString(), error_class: null },
        },
      ],
      captured_at: capturedAt,
    },
    "live.timeseries": {
      metric: "requests",
      points: Array.from({ length: 24 * 6 }, (_, index) => ({
        bucket: new Date(Date.now() - (24 * 6 - index) * 10 * 60_000).toISOString(),
        requests: 10 + (index % 7),
        total_tokens: 4_200 + index,
        cost_usd: 0.01,
        upload_bytes: 20_480,
        download_bytes: 819_200,
      })),
    },
  };
}

interface MockTransport {
  open: OpenLiveStream;
  calls: LiveStreamOptions[];
  push: (frame: LiveFrame) => void;
}

function mockTransport(
  payloads: Partial<Record<LiveTopicName, unknown>>,
  unavailable: string[] = [],
): MockTransport {
  const calls: LiveStreamOptions[] = [];
  let current: LiveStreamOptions | null = null;
  const open: OpenLiveStream = (options) => {
    calls.push(options);
    current = options;
    queueMicrotask(() => {
      options.onOpen?.();
      for (const spec of options.topics) {
        if (unavailable.includes(spec.name)) {
          options.onFrame({
            type: "unavailable",
            topic: spec.name,
            cursor: `${spec.name}:0`,
            payload: {},
            error_code: "unavailable",
            message: "该 topic 不可用",
          });
          continue;
        }
        if (spec.name in payloads)
          options.onFrame({
            type: "snapshot",
            topic: spec.name,
            cursor: `${spec.name}:1`,
            payload: payloads[spec.name],
          });
      }
    });
    return { close() {} };
  };
  return {
    open,
    calls,
    push(frame: LiveFrame) {
      current?.onFrame(frame);
    },
  };
}

function demoUpstream(id: string, name: string): Upstream {
  return {
    id,
    name,
    kind: "api_key",
    base_url: "https://upstream.invalid/v1",
    auth_style: "bearer",
    enabled: true,
    models: [],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

function renderLivePage(
  transport: MockTransport,
  entryOrAffinity: string | string[] | ((method: string, url: string) => Response) = "/live",
  lists?: { upstreams?: Upstream[]; keys?: DownstreamKey[]; models?: Array<{ model_id: string }> },
) {
  const affinity = typeof entryOrAffinity === "function" ? entryOrAffinity : undefined;
  const initialEntry = typeof entryOrAffinity === "function" ? "/live" : entryOrAffinity;
  const entries = Array.isArray(initialEntry) ? initialEntry : [initialEntry];
  window.history.replaceState(null, "", entries[entries.length - 1]);
  setLiveTransport(transport.open);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/affinity-bindings"))
        return (
          affinity?.(method, url) ??
          Response.json(
            { error: { code: "not_found", message: "conversation affinity not found" } },
            { status: 404 },
          )
        );
      if (url.includes("/api/upstreams") || url.includes("/api/egress-proxies"))
        return Response.json({
          data: url.includes("/api/upstreams") ? (lists?.upstreams ?? []) : [],
        });
      if (url.includes("/api/downstream-keys")) return Response.json({ data: lists?.keys ?? [] });
      if (url.includes("/api/models")) return Response.json({ data: lists?.models ?? [] });
      return Response.json({ data: [] });
    }),
  );
  // The detail pages are separate routes: a card navigates to them instead of
  // opening a component-local dialog (REQ-LIVE-025/027). The router is returned
  // so a case can read the address bar the page shares its state through.
  const router = createMemoryRouter(
    [
      { path: "/live", element: <LivePage /> },
      {
        path: "/live/conversations/:downstream_key_id/:prompt_cache_key",
        element: <p>会话详情页</p>,
      },
      { path: "/live/upstreams/:upstream_id", element: <p>上游详情页</p> },
    ],
    { initialEntries: entries },
  );
  return {
    router,
    ...render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
  };
}

afterEach(() => {
  cleanup();
  resetLiveTransport();
  vi.unstubAllGlobals();
});

describe("live navigation", () => {
  it("places 实时 after 总览 and titles the page", () => {
    expect(mainSections.slice(0, 3).map((section) => section.label)).toEqual([
      "总览",
      "实时",
      "统计",
    ]);
    expect(mainSections.find((section) => section.label === "实时")?.to).toBe("/live");
    expect(pageTitleFor("/live")).toBe("实时");
  });
});

describe("live page", () => {
  it("keeps the primary view short and exposes secondary views", async () => {
    const transport = mockTransport(basePayloads());
    renderLivePage(transport);
    expect(await screen.findByText("1,840")).toBeTruthy();
    for (const title of ["今日 KPI", "活动图与在途时间线", "工作集", "实时记录"])
      expect(screen.getByRole("heading", { name: title })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "模型性能" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "分析" }));
    for (const title of ["模型性能", "错误原因", "热图"])
      expect(await screen.findByRole("heading", { name: title })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "运行态" }));
    for (const title of ["数据新鲜度", "路由与尝试", "出站代理运行态", "核心状态"])
      expect(await screen.findByRole("heading", { name: title })).toBeTruthy();
    expect(screen.queryByText("加载中")).toBeNull();
    expect(screen.getAllByText("实时").length).toBeGreaterThan(0);
  });

  it("shows one delegated tooltip for heatmap cells without native titles", async () => {
    const transport = mockTransport(basePayloads());
    const { container } = renderLivePage(transport);
    await screen.findByText("1,840");
    fireEvent.click(screen.getByRole("tab", { name: "分析" }));
    await screen.findByRole("heading", { name: "热图" });
    const cell = container.querySelector<HTMLElement>(".heatmap-grid td[data-tip]");
    expect(cell).not.toBeNull();
    expect(container.querySelectorAll(".heatmap-grid td[title]").length).toBe(0);
    if (!cell) throw new Error("heatmap cell is missing its tooltip label");

    fireEvent.pointerOver(cell, { pointerType: "mouse" });
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toBe(cell.dataset.tip);
    expect(screen.getAllByRole("tooltip")).toHaveLength(1);
  });

  it("freezes the list on pause, counts new records and keeps them after resume", async () => {
    const transport = mockTransport(basePayloads());
    renderLivePage(transport);
    await screen.findByText("1,840");
    fireEvent.click(screen.getByRole("tab", { name: "记录" }));
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    act(() => {
      transport.push({
        type: "live",
        topic: "live.records",
        cursor: "records:2",
        payload: { records: [record(2), record(3)] },
      });
    });
    expect(await screen.findByText("已暂停 · 新增 2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-2" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "查看实时记录 demo-event-3" })).toBeTruthy();
  });

  it("shows in-flight rows by default and persists terminal-only in the URL", async () => {
    const transport = mockTransport(basePayloads());
    const { router } = renderLivePage(transport);
    await screen.findByText("1,840");
    fireEvent.click(screen.getByRole("tab", { name: "记录" }));

    expect(await screen.findByLabelText("查看在途请求 demo-active-1")).toBeTruthy();
    expect(screen.queryByText(/新增 \d+ 条实时请求/)).toBeNull();
    expect(screen.getByRole("button", { name: "仅终态" }).getAttribute("aria-pressed")).toBe(
      "false",
    );

    fireEvent.click(screen.getByRole("button", { name: "仅终态" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "仅终态" }).getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
    expect(router.state.location.search).toContain("terminal_only=1");
    expect(screen.queryByLabelText("查看在途请求 demo-active-1")).toBeNull();
    expect(await screen.findByLabelText("查看实时记录 demo-event-0")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "仅终态" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "仅终态" }).getAttribute("aria-pressed")).toBe(
        "false",
      ),
    );
    expect(router.state.location.search).not.toContain("terminal_only=1");
    expect(await screen.findByLabelText("查看在途请求 demo-active-1")).toBeTruthy();
    expect(screen.queryByText(/新增 \d+ 条实时请求/)).toBeNull();
  });

  it("restores terminal-only from the URL on first render", async () => {
    const transport = mockTransport(basePayloads());
    renderLivePage(transport, "/live?view=records&terminal_only=1");

    expect(
      (await screen.findByRole("button", { name: "仅终态" })).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(await screen.findByLabelText("查看实时记录 demo-event-0")).toBeTruthy();
    expect(screen.queryByLabelText("查看在途请求 demo-active-1")).toBeNull();
  });

  it("resubscribes with record filters", async () => {
    const transport = mockTransport(basePayloads());
    renderLivePage(transport, undefined, { models: [{ model_id: "atlas-1" }] });
    await screen.findByText("1,840");
    fireEvent.click(screen.getByRole("tab", { name: "记录" }));
    // 模型筛选也是带面板内搜索的下拉。
    fireEvent.click(await screen.findByRole("combobox", { name: "模型" }));
    fireEvent.click(await screen.findByRole("option", { name: "atlas-1" }));
    fireEvent.click(screen.getByRole("button", { name: "应用筛选" }));
    await waitFor(() => expect(transport.calls.length).toBeGreaterThan(1));
    const latest = transport.calls[transport.calls.length - 1];
    const records = latest.topics.find((topic) => topic.name === "live.records");
    expect(records?.params).toEqual(
      expect.objectContaining({
        limit: 50,
        filters: expect.objectContaining({ model: "atlas-1" }),
      }),
    );
  });

  it("记录筛选的上游与下游 Key 是可搜索下拉，提交的是记录 ID", async () => {
    const transport = mockTransport(basePayloads());
    const upstream: Upstream = {
      id: "demo-scene-upstream-2",
      name: "Orion 备用上游",
      kind: "api_key",
      base_url: "https://upstream.invalid/v1",
      auth_style: "bearer",
      enabled: true,
      models: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    const key: DownstreamKey = {
      id: "demo-scene-key-2",
      name: "demo-scene-review",
      key_prefix: "tne_demo_scene_rev_b81c",
      enabled: true,
      allowed_models: ["*"],
      max_inflight: 8,
      created_at: new Date().toISOString(),
    };
    const otherKey: DownstreamKey = {
      id: "demo-scene-key-9",
      name: "demo-scene-other",
      key_prefix: "tne_demo_other_zzzz",
      enabled: true,
      allowed_models: ["*"],
      max_inflight: 8,
      created_at: new Date().toISOString(),
    };
    renderLivePage(transport, undefined, { upstreams: [upstream], keys: [key, otherKey] });
    await screen.findByText("1,840");
    fireEvent.click(screen.getByRole("tab", { name: "记录" }));
    // 用 key 值（key_prefix）搜索，命中的是 demo-scene-review。
    const keyField = await screen.findByRole("combobox", { name: "下游 Key" });
    fireEvent.click(keyField);
    // 选项来自 /api/downstream-keys：等两份 key 都加载出来再搜，
    // 空值项（全部 Key）从一开始就在，不能拿它当加载完成的信号。
    await screen.findByRole("option", { name: /demo-scene-other/ });
    expect(screen.getAllByRole("option")).toHaveLength(3);
    fireEvent.change(screen.getByLabelText("搜索名称、ID 或 key 值"), {
      target: { value: "tne_demo_scene_rev" },
    });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    fireEvent.click(await screen.findByRole("option", { name: /demo-scene-review/ }));
    expect(keyField.textContent).toBe("demo-scene-review");
    const upstreamField = screen.getByRole("combobox", { name: "上游" });
    fireEvent.click(upstreamField);
    fireEvent.click(await screen.findByRole("option", { name: /Orion 备用上游/ }));
    expect(upstreamField.textContent).toBe("Orion 备用上游");
    fireEvent.click(screen.getByRole("button", { name: "应用筛选" }));
    await waitFor(() => expect(transport.calls.length).toBeGreaterThan(1));
    const latest = transport.calls[transport.calls.length - 1];
    const records = latest.topics.find((topic) => topic.name === "live.records");
    expect(records?.params).toEqual(
      expect.objectContaining({
        filters: expect.objectContaining({
          downstream_key: "demo-scene-key-2",
          upstream: "demo-scene-upstream-2",
        }),
      }),
    );
  });

  it("shows empty states instead of fabricated charts", async () => {
    const payloads = basePayloads();
    payloads["live.summary"] = {
      totals: {
        requests: 0,
        success_requests: 0,
        failure_requests: 0,
        cost_usd: 0,
        total_tokens: 0,
      },
      rates: { tpm: 0, spend_per_min: 0 },
      active: { inflight: 0, queued: 0, parallel_conversations: 0 },
    };
    payloads["live.records"] = { records: [], next_cursor: null };
    payloads["live.conversations"] = { conversations: [], has_more: false };
    payloads["live.models"] = { models: [] };
    payloads["live.errors"] = {
      scope: "service",
      total_failures: 0,
      actionable_failure_rate: null,
      top: [],
    };
    payloads["live.routing"] = { decisions: [] };
    payloads["live.egress"] = { profiles: [] };
    payloads["live.active"] = { records: [] };
    payloads["live.timeseries"] = { points: [] };
    const transport = mockTransport(payloads);
    renderLivePage(transport);
    expect(
      await screen.findByText("当前范围没有请求；新的终态事件到达后会绘制活动图。"),
    ).toBeTruthy();
    expect(screen.getByText("当前筛选没有实时记录")).toBeTruthy();
    expect(screen.getByText("当前没有实时会话")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "运行态" }));
    expect(await screen.findByText("尚无出站代理档案")).toBeTruthy();
  });

  it("marks a detached usage spool instead of showing an empty one", async () => {
    const base = basePayloads();
    const system = base["live.system"] as {
      spool: Record<string, unknown>;
      instances: Array<Record<string, unknown>>;
    };
    const transport = mockTransport({
      ...base,
      "live.system": {
        ...system,
        spool: { ...system.spool, attached: false },
        instances: system.instances.map((instance) => ({ ...instance, spool_attached: false })),
      },
    });
    renderLivePage(transport);
    expect((await screen.findAllByText("未挂载")).length).toBeGreaterThan(0);
  });

  it("keeps other regions updating when one topic is unavailable", async () => {
    const transport = mockTransport(basePayloads(), ["live.errors"]);
    renderLivePage(transport);
    expect(await screen.findByText("1,840")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "今日 KPI" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "分析" }));
    expect(await screen.findByText("该数据区域暂不可用")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "重试该区域" }).length).toBeGreaterThan(0);
    expect(screen.getByRole("heading", { name: "模型性能" })).toBeTruthy();
  });

  it("renders routing candidates, lanes and upstream usage aggregates", async () => {
    const transport = mockTransport(basePayloads());
    renderLivePage(transport);
    await screen.findByText("1,840");
    fireEvent.click(screen.getByRole("tab", { name: "运行态" }));
    expect(await screen.findByText(/演示上游 · 可用/)).toBeTruthy();
    expect(screen.getByText(/代理不可用/)).toBeTruthy();
    expect(screen.getByText(/决策 1 · 成功 1 · 失败 0/)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "会话" }));
    expect(await screen.findByText("demo-cache-0")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "上游" }));
    expect(await screen.findByText("演示上游")).toBeTruthy();
    expect(screen.getByText(/12 次 · 成功 11 · 失败 1/)).toBeTruthy();
    // The affinity counter names the conversations and their models; the value
    // and its model list sit in separate nodes, so read the fact row whole.
    expect(screen.getByText("亲和对话").parentElement?.textContent).toContain("3 · atlas-1");
    expect(screen.getByText(/140 次 · 成功 131 · 失败 9/)).toBeTruthy();
    expect(screen.getAllByText(/通过/).length).toBeGreaterThan(0);
    // The card opens the upstream detail page instead of filtering records in
    // place, so its label names the destination (REQ-LIVE-025).
    fireEvent.click(screen.getByRole("button", { name: "打开上游 演示上游 详情" }));
    expect(await screen.findByText("上游详情页")).toBeTruthy();
  });

  // The routing decision opens its own drawer, and its only way out is the
  // request page. It used to point at the removed `/requests?model=` filter, so
  // this pins the deep link and the context the drawer keeps.
  it("opens the routing decision drawer with its request deep link", async () => {
    const transport = mockTransport(basePayloads());
    renderLivePage(transport);
    await screen.findByText("1,840");
    fireEvent.click(screen.getByRole("tab", { name: "运行态" }));
    fireEvent.click(await screen.findByRole("button", { name: "查看路由决策 demo-record-0" }));
    const drawer = await screen.findByRole("dialog");
    expect(within(drawer).getByRole("heading", { name: "路由决策" })).toBeTruthy();
    // The decision's own context survives in the drawer.
    expect(within(drawer).getByText("候选上游")).toBeTruthy();
    expect(
      within(drawer).getByRole("link", { name: "在“请求”页继续查看" }).getAttribute("href"),
    ).toBe("/requests?request=demo-record-0");
  });

  it("shows an unavailable affinity counter as unknown instead of zero", async () => {
    const payloads = basePayloads();
    const upstreams = payloads["live.upstreams"] as { upstreams: Array<Record<string, unknown>> };
    upstreams.upstreams[0] = {
      ...upstreams.upstreams[0],
      affinity_conversations: null,
      affinity_models: null,
      affinity_targets: null,
    };
    renderLivePage(mockTransport(payloads));
    await screen.findByText("1,840");
    fireEvent.click(screen.getByRole("tab", { name: "会话" }));
    fireEvent.click(screen.getByRole("button", { name: "上游" }));
    expect(await screen.findByText("演示上游")).toBeTruthy();
    const facts = screen.getByText("亲和对话").parentElement;
    expect(facts?.textContent).toContain("未知");
    expect(screen.queryByText(/^0 · /)).toBeNull();
  });

  it("shows unknown inflight for cores the hub cannot poll", async () => {
    const payloads = basePayloads();
    const system = payloads["live.system"] as Record<string, unknown> & {
      instances: Array<Record<string, unknown>>;
    };
    system.instances = [
      {
        instance_id: "core-running",
        state: "running",
        weight: 100,
        inflight: 3,
        live_supported: true,
        config_revision: 12,
        heartbeat_age_ms: 1_000,
        spool_attached: true,
      },
      {
        instance_id: "core-old",
        state: "running",
        weight: 100,
        inflight: 0,
        live_supported: false,
        config_revision: 11,
        heartbeat_age_ms: 1_000,
        spool_attached: true,
      },
      {
        instance_id: "core-draining",
        state: "draining",
        weight: 0,
        inflight: 0,
        live_supported: true,
        config_revision: 13,
        heartbeat_age_ms: 1_000,
        spool_attached: true,
      },
      {
        instance_id: "core-unknown",
        state: "unknown",
        weight: 100,
        inflight: 0,
        live_supported: true,
        config_revision: 14,
        heartbeat_age_ms: 9_000,
        spool_attached: true,
      },
    ];
    renderLivePage(mockTransport(payloads));
    await screen.findByText("1,840");
    fireEvent.click(screen.getByRole("tab", { name: "运行态" }));

    const freshness = (await screen.findByRole("heading", { name: "数据新鲜度" })).closest(
      "section",
    );
    expect(freshness).not.toBeNull();
    const freshnessView = within(freshness as HTMLElement);
    for (const id of ["core-old", "core-draining", "core-unknown"]) {
      const row = freshnessView.getByText(id).nextElementSibling;
      expect(row?.textContent).toContain("在途 未知");
    }
    expect(freshnessView.getByText("core-running").nextElementSibling?.textContent).toContain(
      "在途 3",
    );

    const cores = (await screen.findByRole("heading", { name: "核心状态" })).closest("section");
    expect(cores).not.toBeNull();
    const coresView = within(cores as HTMLElement);
    for (const id of ["core-old", "core-draining", "core-unknown"]) {
      const card = coresView.getByText(id).closest("article");
      expect(card).not.toBeNull();
      expect(within(card as HTMLElement).getByText("在途").parentElement?.textContent).toContain(
        "未知",
      );
    }
    const runningCard = coresView.getByText("core-running").closest("article");
    expect(runningCard).not.toBeNull();
    expect(
      within(runningCard as HTMLElement).getByText("在途").parentElement?.textContent,
    ).toContain("3");
  });

  it("opens a metadata-only record drawer", async () => {
    const transport = mockTransport(basePayloads());
    renderLivePage(transport);
    await screen.findByText("1,840");
    fireEvent.click(screen.getByRole("button", { name: "查看实时记录 demo-event-0" }));
    expect(await screen.findByRole("heading", { name: "实时记录详情" })).toBeTruthy();
    expect(screen.getByText("端点")).toBeTruthy();
    expect(screen.getByText("/v1/chat/completions")).toBeTruthy();
    expect(document.querySelector("pre")).toBeNull();
    expect(document.querySelector("textarea")).toBeNull();
    expect(screen.getByRole("link", { name: "在“请求”页查看" }).getAttribute("href")).toBe(
      "/requests?request=demo-record-0",
    );
  });

  it("keeps the card's affinity chips and deep-links the affinity action", async () => {
    const transport = mockTransport(basePayloads());
    renderLivePage(transport);
    await screen.findByText("1,840");
    const conversations = transport.calls[0]?.topics.find(
      (topic) => topic.name === "live.conversations",
    );
    expect(conversations?.params?.sort).toBe("last_invocation");
    fireEvent.click(screen.getByRole("tab", { name: "会话" }));
    // The card carries the affinity chip only: neither the downstream key nor
    // the model list belongs on its main information line.
    const chips = await screen.findByRole("button", { name: "各模型的有效亲和目标" });
    expect(chips.querySelector(".upstream-chip-label")?.textContent).toBe("演示上游");
    expect(chips.querySelector(".affinity-chip")?.getAttribute("title")).toBeNull();
    expect(chips.querySelector(".affinity-chip .sr-only")?.textContent).toBe("atlas-1 · 演示上游");
    expect(screen.queryByText(/下游 Key demo-key-1/)).toBeNull();
    // 亲和 is a page, not a dialog: the panel lives on the addressable detail
    // page, so a refresh or a shared link restores the same view (REQ-LIVE-029).
    fireEvent.click(screen.getByRole("button", { name: "更多会话操作" }));
    fireEvent.click(await screen.findByRole("button", { name: "亲和" }));
    expect(await screen.findByText("会话详情页")).toBeTruthy();
  });

  it("restores a shared URL's records filters, sort and windows", async () => {
    const transport = mockTransport(basePayloads());
    const { router } = renderLivePage(
      transport,
      "/live?view=records&status=failed&upstream=demo-upstream-1&sort=cost&kpi_range=yesterday&error_scope=client&routing_window=6h",
      { upstreams: [demoUpstream("demo-upstream-1", "演示上游")] },
    );
    // A copied link must open the same filtered list, not just the same tab.
    expect(await screen.findByRole("button", { name: "查看实时记录 demo-event-0" })).toBeTruthy();
    const topics = transport.calls[0]?.topics ?? [];
    expect(topics.find((topic) => topic.name === "live.records")?.params).toEqual(
      expect.objectContaining({
        limit: 50,
        filters: expect.objectContaining({ status: "failed", upstream: "demo-upstream-1" }),
      }),
    );
    expect(topics.find((topic) => topic.name === "live.conversations")?.params).toEqual(
      expect.objectContaining({ sort: "cost" }),
    );
    expect(topics.find((topic) => topic.name === "live.summary")?.params).toEqual(
      expect.objectContaining({ range: "yesterday" }),
    );
    expect(topics.find((topic) => topic.name === "live.errors")?.params).toEqual(
      expect.objectContaining({ scope: "client" }),
    );
    expect(topics.find((topic) => topic.name === "live.routing")?.params).toEqual(
      expect.objectContaining({ window: "6h" }),
    );
    // The controls read the same state back out of the address bar.
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "上游" }).textContent).toContain("演示上游"),
    );
    expect(
      document.querySelector<HTMLInputElement>('input[type="hidden"][name="status"]')?.value,
    ).toBe("failed");

    // A default value is written as absent, so the URL stays clean.
    fireEvent.click(screen.getByRole("tab", { name: "概览" }));
    await waitFor(() =>
      expect(new URLSearchParams(router.state.location.search).get("view")).toBeNull(),
    );
    const shared = new URLSearchParams(router.state.location.search);
    for (const key of ["upstream", "status", "sort", "kpi_range", "error_scope", "routing_window"])
      expect(shared.get(key), key).not.toBeNull();
    // The conversation sort is the URL's, too.
    fireEvent.click(screen.getByRole("tab", { name: "会话" }));
    expect((await screen.findByLabelText("会话排序")).textContent).toBe("费用");
    fireEvent.click(screen.getByRole("tab", { name: "记录" }));

    // Applying a filter writes it back, keeping the rest of the shared state.
    fireEvent.change(screen.getByLabelText("来源"), { target: { value: "gateway" } });
    fireEvent.click(screen.getByRole("button", { name: "应用筛选" }));
    await waitFor(() =>
      expect(new URLSearchParams(router.state.location.search).get("source")).toBe("gateway"),
    );
    const applied = new URLSearchParams(router.state.location.search);
    expect(applied.get("status")).toBe("failed");
    expect(applied.get("upstream")).toBe("demo-upstream-1");
    expect(applied.get("sort")).toBe("cost");
    await waitFor(() => {
      const records = transport.calls.at(-1)?.topics.find((topic) => topic.name === "live.records");
      expect(records?.params).toEqual(
        expect.objectContaining({ filters: expect.objectContaining({ source: "gateway" }) }),
      );
    });

    // Clearing the form drops every filter key from the URL.
    fireEvent.click(screen.getByRole("button", { name: "清空" }));
    await waitFor(() =>
      expect(new URLSearchParams(router.state.location.search).get("status")).toBeNull(),
    );
    const cleared = new URLSearchParams(router.state.location.search);
    for (const key of ["model", "resolved_model", "upstream", "status", "downstream_key", "source"])
      expect(cleared.get(key), key).toBeNull();
  });

  it("restores the filtered records list on Back and Forward", async () => {
    const transport = mockTransport(basePayloads());
    const { router } = renderLivePage(
      transport,
      ["/live?view=records&status=failed&upstream=demo-upstream-1", "/live"],
      { upstreams: [demoUpstream("demo-upstream-1", "演示上游")] },
    );
    expect(await screen.findByText("1,840")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "记录" }).getAttribute("aria-selected")).toBe("false");
    // Back lands on the shared, filtered URL: the page reads it again instead
    // of keeping the mount-time view in component state.
    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "记录" }).getAttribute("aria-selected")).toBe("true"),
    );
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "上游" }).textContent).toContain("演示上游"),
    );
    await waitFor(() => {
      const records = transport.calls.at(-1)?.topics.find((topic) => topic.name === "live.records");
      expect(records?.params).toEqual(
        expect.objectContaining({
          filters: expect.objectContaining({ status: "failed", upstream: "demo-upstream-1" }),
        }),
      );
    });
    // Forward returns to the clean default URL.
    await act(async () => {
      await router.navigate(1);
    });
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "概览" }).getAttribute("aria-selected")).toBe("true"),
    );
    expect(new URLSearchParams(router.state.location.search).get("view")).toBeNull();
    await waitFor(() => {
      const records = transport.calls.at(-1)?.topics.find((topic) => topic.name === "live.records");
      expect(records?.params).toEqual(
        expect.objectContaining({ filters: expect.objectContaining({ status: "", upstream: "" }) }),
      );
    });
  });

  it("leaves the missing conversation unnamed when the working set is capped", async () => {
    const base = basePayloads();
    const conversations = base["live.conversations"] as { captured_at: string };
    const transport = mockTransport({
      ...base,
      // `has_more` says the payload is incomplete while the conversation the
      // viewer came for is absent: today the page shows the empty state and
      // claims nothing about the missing row.
      "live.conversations": {
        conversations: [],
        has_more: true,
        captured_at: conversations.captured_at,
      },
    });
    renderLivePage(transport);
    await screen.findByText("1,840");
    fireEvent.click(screen.getByRole("tab", { name: "会话" }));
    expect(await screen.findByText("当前没有实时会话")).toBeTruthy();
    // No partial list is implied over an empty one.
    expect(screen.queryByText(/继续加载/)).toBeNull();
  });
});
