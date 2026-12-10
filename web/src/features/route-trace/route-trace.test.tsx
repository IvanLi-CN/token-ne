// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render as renderUI, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient, queryKeys } from "../../lib/query-client";
import type { RouteTraceRequest } from "./api";
import { RouteTraceList } from "./route-trace";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function render(ui: ReactElement, client = createQueryClient()) {
  return renderUI(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

const trace: RouteTraceRequest = {
  request_id: "req-1",
  event_id: "evt-1",
  occurred_at: "2026-12-09T10:00:00Z",
  requested_model: "atlas-1",
  resolved_model: "atlas-1",
  outcome: "success",
  upstream_id: "up-2",
  upstream_name: "备用上游",
  trace_source: "recorded",
  route_trace: {
    requested_model: "atlas-1",
    resolved_model: "atlas-1",
    resolution: {
      rule_id: "rule-1",
      scope: "global",
      position: 3,
      match: "glob",
      decision: {
        code: "affinity_exact_binding",
        selected_candidate_order: 1,
        selected_upstream_id: "up-1",
        selected_upstream_model: "atlas-1",
        tier: "primary",
        binding_source: "automatic",
        binding_generation: 7,
        recent_success: true,
      },
    },
    affinity: {
      source: "exact",
      epoch: 4,
      generation: 7,
      target_upstream_id: "up-1",
      binding_source: "automatic",
      recent_upstreams: ["up-1"],
      hard: false,
      blocked: false,
    },
    candidates: [
      {
        upstream_id: "up-1",
        upstream_model: "atlas-1",
        tier: "primary",
        order: 1,
        state: "available",
        selected: true,
        reason_code: "affinity_exact_binding",
      },
      {
        upstream_id: "up-2",
        upstream_model: "atlas-1",
        tier: "standard",
        order: 2,
        state: "available",
        selected: false,
        reason_code: "no_affinity_binding",
      },
    ],
    excluded: [{ upstream_id: "up-3", upstream_model: "atlas-1", reason: "policy_denied" }],
  },
  attempts: [
    {
      attempt_index: 1,
      upstream_id: "up-1",
      upstream_name: "主上游",
      upstream_model: "atlas-1",
      egress_mode: "direct",
      http_status: 429,
      error_class: "upstream_rate_limited",
      error_code: "rate_limited",
      retry: true,
      terminal: false,
      ttfb_ms: 120,
      duration_ms: 240,
      started_at: "2026-12-09T10:00:00Z",
    },
    {
      attempt_index: 2,
      upstream_id: "up-2",
      upstream_name: "备用上游",
      upstream_model: "atlas-1",
      egress_mode: "proxy",
      http_status: 200,
      retry: false,
      terminal: true,
      ttfb_ms: 300,
      duration_ms: 900,
      started_at: "2026-12-09T10:00:01Z",
    },
  ],
};

describe("RouteTraceList", () => {
  it("keeps each attempt in order and attaches the terminal detail", () => {
    render(<RouteTraceList traces={[trace]} terminalContent={<p>终态失败链</p>} />);
    const attempts = screen
      .getAllByRole("listitem")
      .filter((item) => item.classList.contains("route-trace-attempt"));
    expect(attempts).toHaveLength(2);
    expect(within(attempts[0]).getAllByText("429").length).toBeGreaterThan(0);
    expect(within(attempts[0]).getByText("重试")).toBeTruthy();
    expect(within(attempts[0]).queryByText("终态失败链")).toBeNull();
    expect(within(attempts[1]).getByText("200")).toBeTruthy();
    expect(within(attempts[1]).getByText("终态")).toBeTruthy();
    expect(within(attempts[1]).getByText("终态失败链")).toBeTruthy();
    expect(within(attempts[1]).getByText("候选 #2")).toBeTruthy();
    expect(within(attempts[0]).getByText("upstream_status_retryable")).toBeTruthy();
    expect(within(attempts[0]).getByText("切换到候选 #2")).toBeTruthy();
    expect(screen.getByText("选择依据")).toBeTruthy();
    expect(screen.getAllByText("affinity_exact_binding").length).toBeGreaterThan(0);
    expect(screen.getByText("作用域：全局")).toBeTruthy();
    expect(screen.getByText("匹配：模式匹配")).toBeTruthy();
    expect(screen.getByText("来源：精确绑定")).toBeTruthy();
    expect(screen.getByText("绑定方式：自动")).toBeTruthy();
    expect(screen.getByText("目标：主上游")).toBeTruthy();
    expect(screen.getByText("代际：7")).toBeTruthy();
    expect(screen.getByText("策略拒绝")).toBeTruthy();
  });

  it("shows the empty state instead of an empty list", () => {
    render(<RouteTraceList traces={[]} />);
    expect(screen.getByText("没有记录到路由轨迹。")).toBeTruthy();
  });

  it("prefers the recorded selected candidate over a stale decision order", () => {
    const stale = {
      ...trace,
      route_trace: trace.route_trace
        ? {
            ...trace.route_trace,
            resolution: trace.route_trace.resolution
              ? {
                  ...trace.route_trace.resolution,
                  decision: trace.route_trace.resolution.decision
                    ? { ...trace.route_trace.resolution.decision, selected_candidate_order: 1 }
                    : undefined,
                }
              : undefined,
            candidates: trace.route_trace.candidates.map((candidate) => ({
              ...candidate,
              selected: candidate.upstream_id === "up-2",
            })),
          }
        : null,
    };
    render(<RouteTraceList traces={[stale]} />);
    expect(screen.getAllByText("#2").length).toBeGreaterThan(0);
  });

  it("renders a snapshot whose excluded list is null", () => {
    render(
      <RouteTraceList
        traces={[
          {
            ...trace,
            route_trace: trace.route_trace ? { ...trace.route_trace, excluded: null } : null,
          },
        ]}
      />,
    );
    expect(screen.queryByText("没有记录到路由轨迹。")).toBeNull();
    expect(screen.getAllByText(/主上游/).length).toBeGreaterThan(0);
  });

  it("shows the focus upstream relation", () => {
    render(<RouteTraceList traces={[trace]} focusUpstreamId="up-1" />);
    expect(screen.getByText(/经过 1 次/)).toBeTruthy();
    expect(screen.getByText(/转出/)).toBeTruthy();
  });

  it("keeps a compact decision summary in the request drawer", () => {
    render(<RouteTraceList traces={[trace]} compact />);
    expect(screen.getByText("选择依据：精确绑定命中")).toBeTruthy();
    expect(screen.getAllByText("目标：主上游").length).toBeGreaterThan(0);
    expect(screen.getAllByText("绑定方式：自动").length).toBeGreaterThan(0);
    expect(screen.getByText("无亲和绑定")).toBeTruthy();
    expect(screen.getByText(/重试原因/)).toBeTruthy();
    expect(screen.getByText("upstream_status_retryable")).toBeTruthy();
    expect(screen.getByText(/切换到候选 #2/)).toBeTruthy();
  });

  it("keeps compact terminal content inside the terminal attempt", () => {
    render(<RouteTraceList traces={[trace]} compact terminalContent={<p>失败链</p>} />);
    const attempts = screen
      .getAllByRole("listitem")
      .filter((item) => item.classList.contains("route-trace-attempt"));
    expect(within(attempts[0]).queryByText("失败链")).toBeNull();
    expect(within(attempts[1]).getByText("失败链")).toBeTruthy();
  });

  it("uses the cached directory without requesting names and prefers the attempt label", async () => {
    vi.useFakeTimers();
    const fetchNames = vi.fn();
    vi.stubGlobal("fetch", fetchNames);
    const client = createQueryClient();
    client.setQueryData(queryKeys.upstreams, [
      { id: "up-1", name: "主上游现名" },
      { id: "up-2", name: "目录候选" },
      { id: "up-3", name: "未尝试的上游" },
    ]);
    render(
      <RouteTraceList traces={[{ ...trace, attempts: trace.attempts.slice(0, 1) }]} />,
      client,
    );
    const candidates = within(screen.getByRole("region", { name: "候选顺序" }));
    expect(candidates.getByText("主上游")).toBeTruthy();
    expect(candidates.queryByText("主上游现名")).toBeNull();
    expect(candidates.getByText("目录候选")).toBeTruthy();
    expect(candidates.getByText("未尝试的上游")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(fetchNames).not.toHaveBeenCalled();
  });

  it("switches to batched names when the unused directory expires", async () => {
    vi.useFakeTimers();
    const fetchNames = vi.fn(async (_input: string, _init?: RequestInit) =>
      Response.json({ data: [{ id: "up-3", name: "更新后的名称" }] }),
    );
    vi.stubGlobal("fetch", fetchNames);
    const client = createQueryClient();
    const directory = client.fetchQuery({
      queryKey: queryKeys.upstreams,
      queryFn: async () => [{ id: "up-3", name: "目录中的名称" }],
      gcTime: 200,
    });
    render(<RouteTraceList traces={[trace]} />, client);
    await act(async () => {
      await directory;
    });
    expect(screen.getByText("目录中的名称")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(fetchNames).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTimeAsync(100));
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(screen.queryByText("目录中的名称")).toBeNull();
    expect(screen.getByText("更新后的名称")).toBeTruthy();
    expect(fetchNames.mock.calls).toEqual([["/api/upstreams/names?id=up-3", expect.anything()]]);
  });

  it("batches missing names and reuses hits and misses across a changed trace set", async () => {
    const extra = {
      upstream_id: "87654321-absent",
      upstream_model: "atlas-1",
      reason: "policy_denied",
    };
    const first = {
      ...trace,
      route_trace: trace.route_trace && {
        ...trace.route_trace,
        excluded: [...(trace.route_trace.excluded ?? []), extra],
      },
    };
    const fetchNames = vi.fn(async (_input: string) =>
      Response.json({ data: [{ id: "up-3", name: "补齐的名称" }] }),
    );
    vi.stubGlobal("fetch", fetchNames);
    const client = createQueryClient();
    const view = render(
      <RouteTraceList traces={[first, { ...first, request_id: "req-2" }]} />,
      client,
    );
    expect(await screen.findAllByText("补齐的名称")).toHaveLength(2);
    expect(screen.getAllByText("87654321")).toHaveLength(2);
    expect(fetchNames).toHaveBeenCalledTimes(1);
    const lookup = new URL(fetchNames.mock.calls[0][0], "http://localhost");
    expect(lookup.pathname).toBe("/api/upstreams/names");
    expect(lookup.searchParams.getAll("id")).toEqual(["up-3", extra.upstream_id]);

    view.unmount();
    render(<RouteTraceList traces={[{ ...first, request_id: "req-3" }]} compact />, client);
    expect(screen.getByText("补齐的名称")).toBeTruthy();
    expect(screen.getByTitle(extra.upstream_id).textContent).toBe("87654321");
    expect(client.isFetching()).toBe(0);
    expect(fetchNames).toHaveBeenCalledTimes(1);
  });

  it("evicts a name after the last trace stops using it", async () => {
    vi.useFakeTimers();
    const fetchNames = vi
      .fn()
      .mockImplementationOnce(async () => Response.json({ data: [{ id: "up-3", name: "旧名称" }] }))
      .mockImplementationOnce(async () =>
        Response.json({ data: [{ id: "up-3", name: "新名称" }] }),
      );
    vi.stubGlobal("fetch", fetchNames);
    const client = createQueryClient();
    const view = render(<RouteTraceList traces={[trace]} />, client);
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(screen.getByText("旧名称")).toBeTruthy();
    view.unmount();
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));

    render(<RouteTraceList traces={[trace]} />, client);
    expect(screen.queryByText("旧名称")).toBeNull();
    expect(screen.getByText("up-3")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(screen.getByText("新名称")).toBeTruthy();
  });

  it("does not hide routing facts when name lookup fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 403 })),
    );
    const client = createQueryClient();
    render(<RouteTraceList traces={[trace]} />, client);
    await waitFor(() =>
      expect(client.getQueryState(queryKeys.upstreamName("up-3"))?.status).toBe("error"),
    );
    expect(screen.getByText("up-3")).toBeTruthy();
    expect(screen.getByText("策略拒绝")).toBeTruthy();
  });
});
