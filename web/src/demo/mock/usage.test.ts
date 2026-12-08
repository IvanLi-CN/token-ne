import { describe, expect, it } from "vitest";
import type { RequestDetail, RequestSummary } from "../../features/requests/api";
import { percentile, requestDetail } from "./usage";

/**
 * The demo drawer is a design surface, so its numbers must add up: a split that
 * contradicts its own total teaches the wrong reading of a real request.
 */
const successRow: RequestSummary = {
  event_id: "demo-scene-event-1",
  request_id: "demo-scene-request-1",
  occurred_at: "2026-12-06T10:00:00Z",
  outcome: "success",
  attempt_count: 1,
  http_status: 200,
  upstream_id: "demo-scene-upstream-1",
  total_tokens: 672,
  cost_usd: 0.000275,
};

describe("requestDetail fixture", () => {
  const detail = requestDetail(successRow) as RequestDetail;

  it("keeps total tokens equal to the sum of its dimensions", () => {
    const sum = (detail.input_tokens ?? 0) + (detail.output_tokens ?? 0);
    expect(detail.total_tokens).toBe(sum);
  });

  it("bills text input as the part that is not cached", () => {
    expect(detail.text_input_tokens).toBe(
      (detail.input_tokens ?? 0) - (detail.cached_input_tokens ?? 0),
    );
  });

  it("makes the cost components add up to the total", () => {
    const parts = detail.cost_parts;
    if (!parts) throw new Error("the success fixture has no cost parts");
    const sum = Object.values(parts).reduce((acc, part) => acc + Number(part.usd), 0);
    expect(sum).toBeCloseTo(detail.cost_usd ?? 0, 6);
  });

  it("keeps the attempt inside the request it belongs to", () => {
    const { attempt_duration_ms: attempt, attempt_ttfb_ms: ttfb, ttft_ms: ttft } = detail;
    const total = detail.duration_ms;
    if (attempt == null || ttfb == null || ttft == null || total == null) {
      throw new Error("the success fixture must report every timing");
    }
    expect(attempt).toBeLessThanOrEqual(total);
    expect(ttfb).toBeLessThanOrEqual(attempt);
    expect(ttft).toBeLessThanOrEqual(total);
  });

  // A rejected request produced nothing, so it must not report a total or a
  // cost without the dimensions and the split that explain them: the drawer
  // would render a token total beside an empty bar.
  it("leaves a rejected row without tokens, cost or a split", () => {
    const rejected = requestDetail({
      ...successRow,
      request_id: "demo-scene-request-4",
      outcome: "upstream_error",
      http_status: 503,
      status_rewritten_from: 429,
      rewritten_code: "upstream_rate_limited",
      total_tokens: null,
      cost_usd: null,
      ttft_ms: null,
      duration_ms: 9_982,
    }) as RequestDetail;
    expect(rejected.total_tokens).toBeNull();
    expect(rejected.cost_usd).toBeNull();
    expect(rejected.cost_parts ?? null).toBeNull();
    expect(rejected.input_tokens).toBeNull();
    // The wall clock it did measure survives, so the readout is not blank.
    expect(rejected.duration_ms).toBe(9_982);
  });
});

/**
 * The upstream-detail p95s use the same nearest-rank rule the server's
 * `percentile_disc` applies: one window must not report two different p95
 * values for the same samples.
 */
describe("demo percentile rules", () => {
  const rows = [640, 3_837];

  it("reports the nearest row, like the server's percentile_disc", () => {
    expect(percentile(rows, 0.95)).toBe(3_837);
  });

  it("keeps the boundaries exact", () => {
    expect(percentile(rows, 0)).toBe(640);
    expect(percentile(rows, 1)).toBe(3_837);
    expect(percentile([], 0.95)).toBeNull();
  });
});
