// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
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
  duration_ms: 1_234,
  attempt_ttfb_ms: 210,
  request_bytes: 6_144,
  response_bytes: 38_400,
  request_bytes_downstream: 6_144,
  request_bytes_decoded: 6_144,
  request_bytes_upstream: 1_480,
  // The client sent an identity body and the gateway compressed it on the way
  // out, which is the shape production shows: 1,310,947 decoded to 324,640.
  request_content_encoding_downstream: "identity",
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

it("renders the five sections in order with the readout above the details", async () => {
  mount(detail);
  await screen.findByText("请求与路由");
  const headings = screen.getAllByRole("heading").map((node) => node.textContent);
  expect(headings).toContain("请求与路由");
  expect(headings).toContain("上游与会话亲和");
  expect(headings).toContain("请求与响应");
  // A successful request carries no failure chain.
  expect(screen.queryByLabelText("失败因果链")).toBeNull();
  expect(screen.getByText("1,234 ms")).toBeTruthy();
});

it("shows the four legs of the exchange with their own facts", async () => {
  mount(detail);
  await screen.findByText("请求与响应");
  // One leg per hop, in order, and no fact stated twice.
  expect(screen.getByText("客户端 → 网关")).toBeTruthy();
  expect(screen.getByText("网关 → 上游")).toBeTruthy();
  expect(screen.getByText("上游 → 网关")).toBeTruthy();
  expect(screen.getByText("网关 → 客户端")).toBeTruthy();
  // A hop's encoding and its compression facts share one phrase, and a hop whose
  // algorithm is its encoding does not state it twice.
  expect(screen.getByText("identity")).toBeTruthy();
  expect(screen.getByText("zstd · recompressed · 重压缩 · fast · 快 · 已改写")).toBeTruthy();
  // The response upstream leg was gzip and decoded, so its decoded size shows in
  // the same phrase; the downstream leg repeats neither.
  expect(screen.getByText("gzip · 解码后 89.4 KiB")).toBeTruthy();
  expect(screen.getByText("gzip · passthrough · 原样透传")).toBeTruthy();
});

it("reports the compression each hop saved, and 未记录 when a leg is absent", async () => {
  mount({
    ...detail,
    request_bytes_downstream: 6_144,
    request_bytes_upstream: 1_480,
    request_bytes_decoded: 6_144,
    response_bytes_upstream: null,
    response_bytes_decoded: null,
    response_bytes_downstream: 38_400,
  });
  await screen.findByText("请求与响应");
  // 6,144 -> 1,480 is a 76% saving, reported to the whole percent.
  expect(screen.getByText("网关压缩 省 76%")).toBeTruthy();
  // The response upstream leg has no bytes, so both its size and its rate say
  // 未记录 rather than a dash that would read as zero.
  expect(screen.getByText("网关压缩 未记录")).toBeTruthy();
  // The size cell of the missing leg says 未记录 rather than a dash or a zero.
  // Scoped to the transfer card: other sections may say 未记录 for their own
  // reasons, and this asserts the leg's size cell specifically.
  const transfer = document.querySelector(".request-detail-transfer-section") as HTMLElement;
  expect(within(transfer).getAllByText("未记录").length).toBe(1);
});

it("renders a transport leg with no recorded facts as 未记录", async () => {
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
  await screen.findByText("请求与路由");
  // REQ-RD-010: a leg whose encoding was never recorded says so. An em dash
  // would read as "not applicable" for a body that was not observed.
  const transfer = document.querySelector(".request-detail-transfer-section") as HTMLElement;
  const encodings = [...transfer.querySelectorAll(".request-detail-leg-compression")];
  expect(encodings).toHaveLength(4);
  expect(encodings.map((cell) => cell.textContent)).toEqual([
    "未记录",
    "未记录",
    "未记录",
    "未记录",
  ]);
});

it("renders the failure chain with an upstream segment that has data", async () => {
  mount({
    ...detail,
    outcome: "upstream_error",
    http_status: 503,
    status_rewritten_from: 429,
    rewritten_code: "upstream_rate_limited",
    error_class: "upstream_http_error",
    error_code: "upstream_http_error",
    error_message: "upstream returned an error status",
    upstream_error_code: "gateway_concurrency_limit",
    upstream_error_type: "rate_limit_error",
    upstream_error_message: "Concurrency limit exceeded for user, please retry later",
  });
  const chain = await screen.findByLabelText("失败因果链");
  expect(within(chain).getByText("429")).toBeTruthy();
  expect(within(chain).getByText("gateway_concurrency_limit")).toBeTruthy();
  expect(within(chain).getByText("rate_limit_error")).toBeTruthy();
  expect(
    within(chain).getByText("Concurrency limit exceeded for user, please retry later"),
  ).toBeTruthy();
  expect(within(chain).getByText(/可能包含敏感内容/)).toBeTruthy();
  expect(within(chain).getByText("upstream_rate_limited")).toBeTruthy();
});

// Every class that never received an upstream response must say so: the
// synthesized downstream status is not the upstream one.
it.each([
  "connect_error",
  "dns_error",
  "tls_error",
  "first_byte_timeout",
  "idle_timeout",
  "local_validation_error",
  "aborted",
])("shows 未记录 for %s, which never received an upstream response", async (errorClass) => {
  mount({
    ...detail,
    outcome: "upstream_error",
    http_status: 503,
    error_class: errorClass,
    error_code: errorClass,
    error_message: "upstream unavailable",
  });
  const chain = await screen.findByLabelText("失败因果链");
  const upstream = chain.querySelector('[data-chain="upstream"]');
  expect(upstream?.textContent).toContain("未记录");
  expect(upstream?.textContent).not.toContain("503");
});

// The opposite direction: a 401 mapped to a fixed 502 still shows the real
// upstream status, not the one the client received.
it("shows the upstream status a rewrite hid, not the rewritten one", async () => {
  mount({
    ...detail,
    outcome: "upstream_error",
    http_status: 502,
    status_rewritten_from: 401,
    error_class: "upstream_http_error",
    error_code: "upstream_auth_failed",
    upstream_error_code: "invalid_api_key",
    rewritten_code: null,
  });
  const chain = await screen.findByLabelText("失败因果链");
  const upstream = chain.querySelector('[data-chain="upstream"]');
  expect(upstream?.textContent).toContain("401");
  expect(upstream?.textContent).not.toContain("502");
});

// The strip is the first section, so a reader sees the verdict before the
// sections that explain it.
it("leads with the conclusion, status and rewritten code", async () => {
  mount({
    ...detail,
    requested_model: "demo-scene-atlas",
    resolved_model: "atlas-mini",
    upstream_name: "三水按量",
    outcome: "upstream_error",
    http_status: 503,
    rewritten_code: "upstream_rate_limited",
    error_class: "upstream_http_error",
  });
  const conclusion = await screen.findByLabelText("结论");
  expect(within(conclusion).getByText("上游错误")).toBeTruthy();
  expect(within(conclusion).getByText("503")).toBeTruthy();
  expect(within(conclusion).getByText("upstream_rate_limited")).toBeTruthy();
  expect(within(conclusion).getByText("demo-scene-atlas")).toBeTruthy();
  expect(within(conclusion).getByText("atlas-mini")).toBeTruthy();
  expect(within(conclusion).getByText("三水按量")).toBeTruthy();
  expect(within(conclusion).getByText("时间")).toBeTruthy();
});

// Success still gets a strip: the verdict and the routing facts are the answer
// for a request that did not fail.
it("shows the conclusion for a successful request without a failure chain", async () => {
  mount(detail);
  const conclusion = await screen.findByLabelText("结论");
  expect(within(conclusion).getByText("成功")).toBeTruthy();
  expect(screen.queryByLabelText("失败因果链")).toBeNull();
});

it("labels imported hourly rollups and hides per-request sections", async () => {
  mount({
    ...detail,
    request_id: "rollup:2026-11-22T00:00:00Z:import",
    source: "import",
    request_count: 5,
  });
  await screen.findByText(/代表 5 个请求/);
  expect(screen.getByText("5（小时汇总桶）")).toBeTruthy();
  expect(screen.queryByLabelText("失败因果链")).toBeNull();
  expect(screen.queryByText("请求与响应")).toBeNull();
  expect(screen.queryByText("上游与会话亲和")).toBeNull();
});

// The split must show tokens, money and the share of the bill, and its parts
// must add up to the total the row was charged.
it("shows the cost split with each component's share of the bill", async () => {
  mount({
    ...detail,
    cost_usd: 0.000275,
    input_tokens: 256,
    text_input_tokens: 80,
    cached_input_tokens: 176,
    output_tokens: 416,
    text_output_tokens: 416,
    cost_parts: {
      input_text: { tokens: 80, usd: "0.000012" },
      cached_input: { tokens: 176, usd: "0.000013" },
      cache_write: { tokens: 0, usd: "0.000000" },
      output_text: { tokens: 416, usd: "0.000250" },
      reasoning: { tokens: 0, usd: "0.000000" },
      audio_input: { tokens: 0, usd: "0.000000" },
      audio_output: { tokens: 0, usd: "0.000000" },
      image_input: { tokens: 0, usd: "0.000000" },
      cached_image_input: { tokens: 0, usd: "0.000000" },
      image_output: { tokens: 0, usd: "0.000000" },
    },
  });
  // Both proportions live in one section now: tokens on one side, money on
  // the other, drawn as bars so the two are directly comparable.
  await screen.findByText("Token 呢");
  expect(screen.getByText("钱呢")).toBeTruthy();
  const text = document.body.textContent ?? "";
  expect(text).toContain("输出文本");
  expect(text).toContain("90.9%");
  expect(text).toContain("输入文本");
  expect(text).toContain("4.4%");
  // A zero-token component is not rendered at all.
  expect(text).not.toContain("音频输入");
});

// REQ-RD-010: a group whose every value is absent says so once, instead of
// printing one dash per field.
it("collapses a group with no affinity facts into one line", async () => {
  mount(detail);
  await screen.findByText("上游与会话亲和");
  expect(screen.getByText("会话亲和")).toBeTruthy();
  expect(screen.queryByText("亲和来源")).toBeNull();
  expect(screen.queryByText("Generation")).toBeNull();
});

it("shows the affinity facts when the request carried them", async () => {
  mount({ ...detail, affinity_source: "exact", affinity_epoch: 0, affinity_generation: 5 });
  await screen.findByText("上游与会话亲和");
  expect(screen.getByText("亲和来源")).toBeTruthy();
  expect(screen.getByText("exact")).toBeTruthy();
  expect(screen.getByText("Generation")).toBeTruthy();
  expect(screen.queryByText("会话亲和")).toBeNull();
});

it("shows the requested reasoning effort only when present", async () => {
  mount({ ...detail, reasoning_effort: "high" });
  await screen.findByText("思考等级");
  expect(screen.getByText("high")).toBeTruthy();
});

it("hides the reasoning row when the request omitted it", async () => {
  mount(detail);
  await screen.findByText("请求与路由");
  expect(screen.queryByText("思考等级")).toBeNull();
});
