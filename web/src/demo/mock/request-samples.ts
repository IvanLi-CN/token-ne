import type { RequestSummary } from "../../features/requests/api";
import type { ShareState } from "../share-state";
import {
  auroraUpstream,
  fixtureId,
  iso,
  noTransport,
  transportFacts,
  upstreamCatalogue,
} from "./fixture-kit";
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
  // 用量事实保留产生终态那次尝试的出站档案，与上游绑定一致。
  const egressProxies = [fixtureId("egress", 0), fixtureId("egress", 1)];
  return Array.from({ length: count }, (_, index) => {
    const at = now - Math.round((span * (index + 1)) / (count + 1));
    // Names come from the catalogue that buildUpstreams serves, so the list, the
    // conclusion strip and the record table agree; one row in eight keeps the
    // archived upstream so its badge has a sample.
    const upstream = index % 8 === 5 ? auroraUpstream : upstreamCatalogue[index % 2];
    const failed = index % 4 === 2;
    const limited = index % 7 === 3;
    // Sparse demo keys keep only the first catalogue entry.
    const keyIndex = variant === "sparse" ? 0 : index % 2;
    const key = keyIndex === 0 ? "demo-scene-cli" : "demo-scene-review";
    // The gateway rewrites upstream failures to 503; the limited sample keeps
    // the upstream 429 for the failure chain and records the rewrite code.
    const httpStatus = failed ? 503 : limited ? 503 : 200;
    const outcome = failed ? "upstream_error" : limited ? "upstream_error" : "success";
    // Only a success generated anything: a 429 rewrite and a 502 rewrite were
    // both rejected upstream, so they carry no tokens and no cost. REAL.total is
    // 197,698 at 99.5% cache, the same sum the detail's dimensions add up to.
    const succeeded = outcome === "success";
    const totalTokens = succeeded ? REAL.total : null;
    return {
      event_id: fixtureId("event", index),
      request_id: fixtureId("request", index),
      occurred_at: iso(at),
      endpoint: index % 3 === 0 ? "/v1/responses" : "/v1/chat/completions",
      requested_model: models[index % models.length],
      resolved_model: models[index % models.length],
      source: "gateway",
      downstream_key_id: fixtureId("key", keyIndex),
      downstream_key_name: key,
      downstream_key_archived: false,
      prompt_cache_key: fixtureId("cache", Math.floor(index / 2)),
      upstream_model: models[index % models.length].replace("demo-scene-", ""),
      upstream_id: upstream.id,
      upstream_name: upstream.name,
      upstream_archived: upstream.archived,
      // 归档上游在绑定里是直连，出站档案必须跟着上游走。
      egress_mode: upstream.archived ? "direct" : "proxy",
      egress_proxy_id: upstream.archived ? null : egressProxies[index % egressProxies.length],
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
      // Magnitudes come from one real successful request: 197.1k input tokens
      // (99.5% cache hits), 587 output, 11.9 s wall clock, 6.5 s to first byte.
      // Varied per row so the list is not one shape repeated.
      ttft_ms: failed ? null : REAL.ttft + (index % 5) * 900,
      duration_ms: failed ? REAL.failedDuration : REAL.duration + (index % 7) * 1_500,
      total_tokens: totalTokens,
      // The list payload carries the row's token dimensions (REQ-RTC-008): same
      // REAL magnitudes the detail drawer derives, so the two never disagree.
      // A cache write is billed at the text rate, which is why the demo shows 0.
      input_tokens: succeeded ? REAL.input : null,
      cached_input_tokens: succeeded ? REAL.cached : null,
      cache_write_tokens: succeeded ? 0 : null,
      output_tokens: succeeded ? REAL.output : null,
      reasoning_tokens: succeeded ? REAL.reasoning : null,
      // The last row stands for history from a core that observed no transport
      // facts; every other row carries the terminal attempt's.
      ...(index === count - 1
        ? noTransport
        : transportFacts(
            succeeded ? REAL.requestBytes : 512,
            succeeded ? REAL.responseBytes : 640,
            upstream.algorithm,
          )),
      cost_usd: totalTokens === null ? null : REAL.cost,
    };
  });
}
