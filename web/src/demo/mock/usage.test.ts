import { describe, expect, it } from "vitest";
import type { RequestDetail, RequestSummary } from "../../features/requests/api";
import { requestDetail } from "./usage";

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
});
