// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { RouteTraceRequest } from "./api";
import { RouteTraceList } from "./route-trace";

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
    candidates: [
      {
        upstream_id: "up-1",
        upstream_model: "atlas-1",
        state: "available",
        selected: true,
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
    expect(within(attempts[0]).getByText("429")).toBeTruthy();
    expect(within(attempts[0]).getByText("重试")).toBeTruthy();
    expect(within(attempts[0]).queryByText("终态失败链")).toBeNull();
    expect(within(attempts[1]).getByText("200")).toBeTruthy();
    expect(within(attempts[1]).getByText("终态")).toBeTruthy();
    expect(within(attempts[1]).getByText("终态失败链")).toBeTruthy();
    expect(screen.getByText(/policy_denied/)).toBeTruthy();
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
});
