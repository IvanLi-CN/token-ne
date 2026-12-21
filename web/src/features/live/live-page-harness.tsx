import { QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import type { DownstreamKey } from "../keys/api";
import type { Upstream } from "../upstreams/api";
import type { LiveFrame, LiveRecord, LiveTopicName } from "./contract";
import { LiveView } from "./page";
import { UpstreamLiveSection } from "./panels-performance";
import type { LiveStreamOptions, OpenLiveStream } from "./transport";
import { setLiveTransport } from "./transport";
import { LiveWorkspace } from "./workspace";

export function basePayloads(): Partial<Record<LiveTopicName, unknown>> {
  // One tick feeds both topics, so their `captured_at` must agree
  // (contracts/live-events.md:43).
  const capturedAt = new Date().toISOString();
  const now = Date.now();
  return {
    "live.summary": {
      window: "24h",
      timezone: "Asia/Shanghai",
      bounds: {
        from: new Date(now - 24 * 60 * 60 * 1000).toISOString(),
        to: new Date(now).toISOString(),
      },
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
          egress_proxies: [
            { id: "demo-proxy-1", name: "演示出站", runtime_state: "ready", effective: true },
          ],
          bound_models: 2,
          windows: {
            m5: { requests: 12, success: 11, failure: 1 },
            h1: { requests: 140, success: 131, failure: 9 },
          },
          usage: {
            requests: 120,
            success: 112,
            failure: 8,
            total_tokens: 2_400_000,
            input_tokens: 1_600_000,
            cached_input_tokens: 1_100_000,
            output_tokens: 800_000,
            cost_usd: 12.4,
            failure_cost_usd: 0.42,
            m5_requests: 12,
            m5_total_tokens: 38_000,
            m5_cost_usd: 0.21,
            ttft_avg_ms: 620,
            ttfb_avg_ms: 140,
          },
          inflight: { queued: 1, requesting: 1, responding: 2, unknown: 0, total: 4 },
          recent: [
            {
              event_id: "demo-call-1",
              request_id: "demo-call-request-1",
              occurred_at: capturedAt,
              endpoint: "/v1/chat/completions",
              requested_model: "atlas-1",
              resolved_model: "atlas-1",
              upstream_model: "atlas-1",
              outcome: "success",
              http_status: 200,
              ttft_ms: 200,
              duration_ms: 900,
              prompt_cache_key: "demo-scene-cache-1",
              downstream_key_id: "demo-key-1",
              downstream_key_name: "演示 Key",
              total_tokens: 400,
              input_tokens: 320,
              cached_input_tokens: 176,
              cost_usd: 0.01,
              error_class: null,
              error_code: null,
            },
          ],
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
    "live.heatmap": {
      metric: "requests",
      interval: "5m",
      points: Array.from({ length: 24 * 6 }, (_, index) => ({
        bucket: new Date(now - (24 * 6 - index) * 10 * 60_000).toISOString(),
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

export function record(index: number): LiveRecord {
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

export function mockTransport(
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

export function demoUpstream(id: string, name: string): Upstream {
  return {
    id,
    name,
    kind: "api_key",
    base_url: "https://upstream.invalid/v1",
    auth_style: "bearer",
    enabled: true,
    egress_proxy_ids: [],
    egress_selection: "sticky",
    models: [],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

export function renderLivePage(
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
  const page = (view: "overview" | "conversations" | "records" | "insights" | "operations") => (
    <LiveView view={view} />
  );
  const router = createMemoryRouter(
    [
      {
        Component: LiveWorkspace,
        children: [
          { path: "/live", element: page("overview") },
          { path: "/live/sessions", element: page("conversations") },
          { path: "/live/records", element: page("records") },
          { path: "/live/analytics", element: page("insights") },
          { path: "/live/operations", element: page("operations") },
          { path: "/upstreams", element: <UpstreamLiveSection /> },
          {
            path: "/live/conversations/:downstream_key_id/:prompt_cache_key",
            element: <p>会话详情页</p>,
          },
          { path: "/upstreams/:upstream_id", element: <p>上游详情页</p> },
          { path: "/upstreams/:upstream_id/:tab", element: <p>上游详情页</p> },
        ],
      },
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
