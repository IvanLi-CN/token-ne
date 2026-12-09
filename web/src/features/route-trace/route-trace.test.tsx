// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { RouteTraceRequest } from "./api";
import { RouteTraceList } from "./route-trace";

afterEach(cleanup);

const trace: RouteTraceRequest = {
  request_id: "req-1",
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
    expect(within(attempts[0]).getByText("candidate_order=2")).toBeTruthy();
    expect(screen.getByText("reason_code")).toBeTruthy();
    expect(screen.getAllByText("affinity_exact_binding").length).toBeGreaterThan(0);
    expect(screen.getByText("scope=global")).toBeTruthy();
    expect(screen.getByText("match=glob")).toBeTruthy();
    expect(screen.getByText("source=exact")).toBeTruthy();
    expect(screen.getByText("binding_source=automatic")).toBeTruthy();
    expect(screen.getByText("target=up-1")).toBeTruthy();
    expect(screen.getByText("generation=7")).toBeTruthy();
    expect(screen.getByText("policy_denied")).toBeTruthy();
  });

  it("shows the empty state instead of an empty list", () => {
    render(<RouteTraceList traces={[]} />);
    expect(screen.getByText("没有记录到路由轨迹。")).toBeTruthy();
  });

  it("shows the focus upstream relation", () => {
    render(<RouteTraceList traces={[trace]} focusUpstreamId="up-1" />);
    expect(screen.getByText(/经过 1 次/)).toBeTruthy();
    expect(screen.getByText(/转出/)).toBeTruthy();
  });

  it("keeps a compact decision summary in the request drawer", () => {
    render(<RouteTraceList traces={[trace]} compact />);
    expect(screen.getByText("reason_code=affinity_exact_binding")).toBeTruthy();
    expect(screen.getAllByText("target=up-1").length).toBeGreaterThan(0);
    expect(screen.getAllByText("binding_source=automatic").length).toBeGreaterThan(0);
    expect(screen.getByText("no_affinity_binding")).toBeTruthy();
    expect(screen.getByText("retry_reason_code")).toBeTruthy();
    expect(screen.getByText("upstream_status_retryable")).toBeTruthy();
    expect(screen.getByText("candidate_order=2")).toBeTruthy();
  });
});
