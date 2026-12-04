// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client";
import type { RequestDetail } from "./api";
import { RequestDrawer } from "./detail-drawer";

const detail: RequestDetail = {
  event_id: "event-1",
  request_id: "req-1",
  occurred_at: "2026-11-22T00:00:00Z",
  endpoint: "/v1/chat/completions",
  outcome: "success",
  attempt_count: 1,
  http_status: 200,
  request_bytes: 6_144,
  response_bytes: 38_400,
  request_bytes_downstream: 6_144,
  request_bytes_decoded: 6_144,
  request_bytes_upstream: 1_480,
  request_content_encoding_downstream: "zstd",
  request_content_encoding_upstream: "zstd",
  request_compression_algorithm: "zstd",
  request_compression_mode: "recompressed",
  request_compression_level: "fast",
  request_body_rewritten: true,
  response_bytes_upstream: 38_400,
  response_bytes_decoded: 91_520,
  response_bytes_downstream: 38_400,
  response_content_encoding_upstream: "gzip",
  response_content_encoding_downstream: "gzip",
  response_compression_mode: "passthrough",
};

function response(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function mount(row: RequestDetail) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      Promise.resolve(
        url === `/api/requests/${encodeURIComponent(row.request_id)}`
          ? response(row)
          : response({}),
      ),
    ),
  );
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  render(
    <QueryClientProvider client={client}>
      <RequestDrawer id={row.request_id} onClose={() => {}} onRestoreFocus={() => {}} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("shows the transport compression facts of the terminal attempt", async () => {
  mount(detail);
  await screen.findByText("传输压缩");
  expect(screen.getAllByText("zstd").length).toBeGreaterThanOrEqual(2);
  expect(screen.getByText("recompressed · 重压缩")).toBeTruthy();
  expect(screen.getByText("passthrough · 原样透传")).toBeTruthy();
  expect(screen.getByText("已改写")).toBeTruthy();
  expect(screen.getByText("fast · 快")).toBeTruthy();
  expect(screen.getAllByText("6,144").length).toBeGreaterThanOrEqual(2);
  expect(screen.getByText("91,520")).toBeTruthy();
  expect(screen.getAllByText("gzip").length).toBeGreaterThanOrEqual(2);
  expect(screen.getByText("24.1% · 节省 75.9%")).toBeTruthy();
  expect(screen.getByText("42.0% · 节省 58.0%")).toBeTruthy();
});

it("hides the section when imported history has no compression facts", async () => {
  mount({
    ...detail,
    request_bytes_decoded: null,
    request_bytes_upstream: null,
    request_content_encoding_downstream: null,
    request_content_encoding_upstream: null,
    request_compression_algorithm: null,
    request_compression_mode: null,
    request_compression_level: null,
    request_body_rewritten: null,
    response_bytes_upstream: null,
    response_bytes_decoded: null,
    response_content_encoding_upstream: null,
    response_content_encoding_downstream: null,
    response_compression_mode: null,
  });
  await screen.findByText("请求与尝试");
  expect(screen.queryByText("传输压缩")).toBeNull();
});

it("shows upstream error detail separately from the gateway message", async () => {
  mount({
    ...detail,
    outcome: "upstream_error",
    http_status: 503,
    status_rewritten_from: 200,
    error_class: "upstream_stream_error",
    error_code: "upstream_stream_error",
    error_message: "upstream stream failed",
    upstream_error_code: "gateway_concurrency_limit",
    upstream_error_type: "rate_limit_error",
    upstream_error_message: "Concurrency limit exceeded for user, please retry later",
  });
  await screen.findByText("上游错误");
  expect(screen.getByText("gateway_concurrency_limit")).toBeTruthy();
  expect(screen.getByText("rate_limit_error")).toBeTruthy();
  expect(screen.getByText("Concurrency limit exceeded for user, please retry later")).toBeTruthy();
  expect(screen.getByText(/可能包含敏感内容/)).toBeTruthy();
});

it("labels imported hourly rollups and hides per-request sections", async () => {
  mount({
    ...detail,
    request_id: "rollup:2026-11-22T00:00:00Z:import",
    source: "import",
    request_count: 5,
  });
  await screen.findByText("小时汇总桶");
  expect(screen.getByText(/代表 5 个请求/)).toBeTruthy();
  expect(screen.queryByText("延迟")).toBeNull();
  expect(screen.queryByText("会话亲和")).toBeNull();
});
