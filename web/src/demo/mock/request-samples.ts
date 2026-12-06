import type { RequestSummary } from "../../features/requests/api";
import type { ShareState } from "../share-state";
import { fixtureId, iso } from "./fixture-kit";
import { REAL } from "./real-sample";

const HOUR = 3_600_000;
const MINUTE = 60_000;

/**
 * The request rows the demo list, logger and detail all read from. Split out of
 * fixtures.ts, which is at its file-length budget, and because these rows are
 * one subject: the shape of an operator's request history.
 *
 * Every third row is a `/v1/responses` call and every fourth is a failure, so
 * the list, the filters and the detail drawer all have realistic variety. The
 * magnitudes come from REAL, so the drawer cannot show numbers production never
 * produces.
 */
export function buildRequests(now: number, variant: ShareState["data"]): RequestSummary[] {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const start = Math.max(midnight, now - 6 * HOUR);
  const span = Math.max(now - start, 5 * MINUTE);
  const count = variant === "sparse" ? 6 : variant === "bulk" ? 1000 : 24;
  const models = ["demo-scene-atlas", "demo-scene-atlas-mini"];
  const upstreams = [fixtureId("upstream", 0), fixtureId("upstream", 1)];
  // Names match buildUpstreams so the conclusion strip can show the routed
  // upstream instead of falling back to its id.
  const upstreamNames = ["Atlas 演示上游", "Orion 备用上游"];
  // 用量事实保留产生终态那次尝试的出站档案，与上游绑定一致。
  const egressProxies = [fixtureId("egress", 0), fixtureId("egress", 1)];
  return Array.from({ length: count }, (_, index) => {
    const at = now - Math.round((span * (index + 1)) / (count + 1));
    const failed = index % 4 === 2;
    const limited = index % 7 === 3;
    // The gateway rewrites upstream failures to 503; the limited sample keeps
    // the upstream 429 for the failure chain and records the rewrite code.
    const httpStatus = failed ? 503 : limited ? 503 : 200;
    const outcome = failed ? "upstream_error" : limited ? "upstream_error" : "success";
    // 197,698 tokens at 92% cache is the median shape, not a round demo number.
    const totalTokens = failed ? null : REAL.input + REAL.output + index;
    return {
      event_id: fixtureId("event", index),
      request_id: fixtureId("request", index),
      occurred_at: iso(at),
      endpoint: index % 3 === 0 ? "/v1/responses" : "/v1/chat/completions",
      requested_model: models[index % models.length],
      resolved_model: models[index % models.length],
      source: "gateway",
      upstream_model: models[index % models.length].replace("demo-scene-", ""),
      upstream_id: upstreams[index % upstreams.length],
      upstream_name: upstreamNames[index % upstreamNames.length],
      egress_mode: "proxy",
      egress_proxy_id: egressProxies[index % egressProxies.length],
      stream: index % 2 === 0,
      http_status: httpStatus,
      outcome,
      status_rewritten_from: failed ? 502 : limited ? 429 : null,
      rewritten_code: failed ? "upstream_unavailable" : limited ? "upstream_rate_limited" : null,
      error_class: failed ? "upstream_http_error" : limited ? "upstream_http_error" : null,
      error_code: failed ? "upstream_http_error" : limited ? "upstream_http_error" : null,
      error_message: failed || limited ? "upstream returned an error status" : null,
      upstream_error_code: failed
        ? "invalid_request_error"
        : limited
          ? "rate_limit_exceeded"
          : null,
      upstream_error_type: failed ? "invalid_request_error" : limited ? "rate_limit_error" : null,
      upstream_error_message: failed
        ? "演示：上游拒绝了该请求体"
        : limited
          ? "演示：超出并发配额，请稍后重试"
          : null,
      reasoning_effort: index % 3 === 0 ? "high" : null,
      attempt_count: failed ? 3 : limited ? 2 : 1,
      // Magnitudes come from production medians over 137k successful gateway
      // requests: ~139k input tokens (92% cache hits), 354 output, 10.8 s wall
      // clock, 6.6 s to first byte.
      ttft_ms: failed ? null : REAL.ttft + (index % 5) * 900,
      duration_ms: failed ? REAL.failedDuration : REAL.duration + (index % 7) * 1_500,
      total_tokens: totalTokens,
      cost_usd:
        totalTokens === null
          ? null
          : Number(
              (
                (REAL.textInput * REAL.rateInput +
                  REAL.cached * REAL.rateCached +
                  REAL.output * REAL.rateOutput) /
                1_000_000
              ).toFixed(6),
            ),
    };
  });
}
