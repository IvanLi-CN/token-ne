import type { UsageGroup, UsagePoint, UsageSource } from "../../features/overview/usage";
import type { RequestDetail, RequestSummary } from "../../features/requests/api";
import { REAL, realUsd } from "./real-sample";
import { fixtureId } from "./state";

const intervalMs = { "5m": 300_000, "1h": 3_600_000, "1d": 86_400_000 } as const;
export type DemoInterval = keyof typeof intervalMs;

interface Totals {
  requests: number;
  total_tokens: number;
  cost_usd: number | null;
  cost_known_requests: number;
  cost_unknown_requests: number;
  success_requests: number;
  failure_requests: number;
  input_tokens: number;
  text_input_tokens: number;
  cached_input_tokens: number;
  cached_input_tokens_paired: number;
  cache_write_tokens: number;
  audio_input_tokens: number;
  output_tokens: number;
  text_output_tokens: number;
  reasoning_tokens: number;
  audio_output_tokens: number;
}

/**
 * The fixture rows carry only a total, so the split is a deterministic shape
 * (60% input of which half is cached, 40% output) rather than a real measurement.
 */
function tokenSplit(row: RequestSummary) {
  const total = row.total_tokens ?? 0;
  const input = Math.round(total * 0.6);
  const cached = Math.round(input * 0.5);
  return {
    input,
    // `input` is inclusive: the text dimension is what is left after the
    // cached part, matching ADR 0019 and the importer.
    textInput: input - cached,
    cached,
    output: total - input,
  };
}

function emptyTotals(): Totals {
  return {
    requests: 0,
    total_tokens: 0,
    cost_usd: null,
    cost_known_requests: 0,
    cost_unknown_requests: 0,
    success_requests: 0,
    failure_requests: 0,
    input_tokens: 0,
    text_input_tokens: 0,
    cached_input_tokens: 0,
    cached_input_tokens_paired: 0,
    cache_write_tokens: 0,
    audio_input_tokens: 0,
    output_tokens: 0,
    text_output_tokens: 0,
    reasoning_tokens: 0,
    audio_output_tokens: 0,
  };
}

function addRow(sum: Totals, row: RequestSummary): Totals {
  const split = tokenSplit(row);
  const succeeded = row.outcome === "success";
  const known = row.cost_usd != null;
  return {
    requests: sum.requests + 1,
    total_tokens: sum.total_tokens + (row.total_tokens ?? 0),
    cost_usd: known ? (sum.cost_usd ?? 0) + (row.cost_usd ?? 0) : sum.cost_usd,
    cost_known_requests: sum.cost_known_requests + (known ? 1 : 0),
    cost_unknown_requests: sum.cost_unknown_requests + (known ? 0 : 1),
    success_requests: sum.success_requests + (succeeded ? 1 : 0),
    failure_requests: sum.failure_requests + (succeeded ? 0 : 1),
    input_tokens: sum.input_tokens + split.input,
    text_input_tokens: sum.text_input_tokens + split.textInput,
    cached_input_tokens: sum.cached_input_tokens + split.cached,
    cached_input_tokens_paired: sum.cached_input_tokens_paired + split.cached,
    cache_write_tokens: sum.cache_write_tokens,
    audio_input_tokens: sum.audio_input_tokens,
    output_tokens: sum.output_tokens + split.output,
    // The fixture shape carries no reasoning, so text output is the whole output.
    text_output_tokens: sum.text_output_tokens + split.output,
    reasoning_tokens: sum.reasoning_tokens,
    audio_output_tokens: sum.audio_output_tokens,
  };
}

/** The fixture has no source column, so usage is attributed to the emitting core instance. */
function sourceOf(row: RequestSummary): string {
  const upstream = row.upstream_id ?? "";
  return upstream.endsWith("-2") ? "demo-scene-core-1-3" : "demo-scene-core-1-2";
}

function within(
  rows: RequestSummary[],
  from: string,
  to: string,
  source?: string | null,
): RequestSummary[] {
  const start = Date.parse(from);
  const end = Date.parse(to);
  return rows.filter((row) => {
    const at = Date.parse(row.occurred_at);
    return (
      (Number.isNaN(start) || at >= start) &&
      (Number.isNaN(end) || at <= end) &&
      (!source || sourceOf(row) === source)
    );
  });
}

function totals(rows: RequestSummary[]): Totals {
  return rows.reduce(addRow, emptyTotals());
}

function percentile(values: number[], ratio: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1);
  return sorted[Math.max(index, 0)];
}

export function summarize(
  rows: RequestSummary[],
  from: string,
  to: string,
  source?: string | null,
) {
  const windowRows = within(rows, from, to, source);
  const sum = totals(windowRows);
  const succeeded = windowRows.filter((row) => row.outcome === "success");
  const latencies = succeeded
    .map((row) => row.duration_ms)
    .filter((value): value is number => value != null);
  const ttfts = succeeded
    .map((row) => row.ttft_ms)
    .filter((value): value is number => value != null);
  return {
    ...sum,
    success_rate: windowRows.length ? succeeded.length / windowRows.length : 0,
    p50_latency_ms: percentile(latencies, 0.5),
    p95_latency_ms: percentile(latencies, 0.95),
    latency_samples: latencies.length,
    p50_ttft_ms: percentile(ttfts, 0.5),
    p95_ttft_ms: percentile(ttfts, 0.95),
    ttft_samples: ttfts.length,
  };
}

export function timeseries(
  rows: RequestSummary[],
  from: string,
  to: string,
  interval: DemoInterval,
  source?: string | null,
): UsagePoint[] {
  const stride = intervalMs[interval];
  const start = Date.parse(from);
  const end = Date.parse(to);
  const buckets = new Map<number, Totals>();
  for (const row of within(rows, from, to, source)) {
    const key = Math.floor(Date.parse(row.occurred_at) / stride) * stride;
    buckets.set(key, addRow(buckets.get(key) ?? emptyTotals(), row));
  }
  return [...buckets.entries()]
    .filter(
      ([bucket]) =>
        (Number.isNaN(start) || bucket >= start) && (Number.isNaN(end) || bucket <= end),
    )
    .sort(([left], [right]) => left - right)
    .map(([bucket, sum]) => ({ bucket: new Date(bucket).toISOString(), ...sum }));
}

export function breakdown(
  rows: RequestSummary[],
  from: string,
  to: string,
  group: "model" | "upstream" | "source",
  source?: string | null,
): UsageGroup[] {
  const groups = new Map<string, Totals>();
  for (const row of within(rows, from, to, source)) {
    const key =
      group === "model"
        ? (row.requested_model ?? "未归属")
        : group === "upstream"
          ? (row.upstream_id ?? "未归属")
          : sourceOf(row);
    groups.set(key, addRow(groups.get(key) ?? emptyTotals(), row));
  }
  return [...groups.entries()]
    .map(([key, sum]) => ({
      key,
      ...sum,
      // Any unknown-cost request makes `cost_usd` a lower bound, so the unit
      // cost is unknowable, matching UsageGroup.normalize on the server.
      cost_per_million_tokens:
        sum.cost_usd == null || sum.total_tokens === 0 || sum.cost_unknown_requests > 0
          ? null
          : (sum.cost_usd / sum.total_tokens) * 1_000_000,
    }))
    .sort((left, right) => right.requests - left.requests);
}

export function sources(rows: RequestSummary[]): UsageSource[] {
  const groups = new Map<string, UsageSource>();
  for (const row of rows) {
    const key = sourceOf(row);
    const existing = groups.get(key);
    groups.set(key, {
      source: key,
      requests: (existing?.requests ?? 0) + 1,
      first_occurred_at:
        existing && existing.first_occurred_at < row.occurred_at
          ? existing.first_occurred_at
          : row.occurred_at,
      last_occurred_at:
        existing && existing.last_occurred_at > row.occurred_at
          ? existing.last_occurred_at
          : row.occurred_at,
    });
  }
  return [...groups.values()].sort((left, right) => right.requests - left.requests);
}

/**
 * The demo's success sample mirrors one real production request (see REAL in
 * fixtures.ts): 197k prompt tokens of which 196k are cache hits, 587 output
 * tokens, 11.8 s wall clock. Nothing here is rounded to a demo-friendly number.
 */
const DEMO_TOKENS = { input: REAL.input, cached: REAL.cached, output: REAL.output } as const;
const DEMO_TIMING = {
  ttfb: REAL.attemptTtfb,
  ttft: REAL.ttft,
  attempt: REAL.attempt,
  total: REAL.duration,
} as const;

const DEMO_COST_PARTS = {
  inputText: realUsd(REAL.textInput, REAL.rateInput),
  cached: realUsd(REAL.cached, REAL.rateCached),
  output: realUsd(REAL.output - REAL.reasoning, REAL.rateOutput),
  reasoning: realUsd(REAL.reasoning, REAL.rateOutput),
} as const;

/** Sum of the billed parts, so the total can never disagree with them. */
const DEMO_COST_TOTAL: number = Number(
  Object.values(DEMO_COST_PARTS)
    .reduce((acc, part) => acc + Number(part), 0)
    .toFixed(6),
);

export function requestDetail(row: RequestSummary & Partial<RequestDetail>) {
  const succeeded = row.outcome === "success";
  const compressed = succeeded && row.upstream_id === fixtureId("upstream", 0);
  return {
    ...row,
    input_tokens: succeeded ? DEMO_TOKENS.input : null,
    // Cached input is part of input, so the text share is the remainder.
    text_input_tokens: succeeded ? REAL.textInput : null,
    cached_input_tokens: succeeded ? DEMO_TOKENS.cached : null,
    output_tokens: succeeded ? DEMO_TOKENS.output : null,
    text_output_tokens: succeeded ? DEMO_TOKENS.output - REAL.reasoning : null,
    reasoning_tokens: succeeded ? REAL.reasoning : null,
    // The attempt starts after the request enters the gateway, so it can never
    // outlast the request itself. The request also ends at the last byte.
    attempt_ttfb_ms: succeeded ? DEMO_TIMING.ttfb : null,
    attempt_duration_ms: succeeded ? DEMO_TIMING.attempt : null,
    upstream_ttfb_ms: succeeded ? DEMO_TIMING.ttfb : null,
    upstream_duration_ms: succeeded ? DEMO_TIMING.attempt : null,
    // The list row already carries what it measured, so the detail must not
    // overwrite its timings with a fixture constant or drop the wall clock a
    // rejected request did record.
    ttft_ms: row.ttft_ms ?? (succeeded ? DEMO_TIMING.ttft : null),
    duration_ms: row.duration_ms ?? (succeeded ? DEMO_TIMING.total : null),
    total_tokens: succeeded ? DEMO_TOKENS.input + DEMO_TOKENS.output : (row.total_tokens ?? null),
    cost_usd: succeeded ? DEMO_COST_TOTAL : (row.cost_usd ?? null),
    request_bytes: succeeded ? REAL.requestBytes : 512,
    response_bytes: succeeded ? REAL.responseBytes : 640,
    request_bytes_downstream: succeeded ? REAL.requestBytes : 512,
    request_bytes_decoded: succeeded ? REAL.requestBytes : 512,
    // Recompressed requests really shrink on the wire: production averages
    // 935 KB decoded to 275 KB at zstd/recompressed, so the demo must not show
    // a compression mode beside unchanged bytes.
    request_bytes_upstream: succeeded
      ? compressed
        ? Math.round(REAL.requestBytes * 0.294)
        : REAL.requestBytes
      : 512,
    request_content_encoding_downstream: "identity",
    // The upstream leg is encoded with whatever the compression algorithm did;
    // claiming identity beside a zstd algorithm described two different bodies.
    request_content_encoding_upstream: compressed ? "zstd" : "identity",
    request_compression_algorithm: compressed ? "zstd" : "identity",
    request_compression_mode: compressed ? "recompressed" : "identity",
    request_compression_level: compressed ? "best" : null,
    request_body_rewritten: false,
    response_bytes_upstream: succeeded ? REAL.responseBytes : 640,
    response_bytes_decoded: succeeded ? REAL.responseBytes : 640,
    response_bytes_downstream: succeeded ? REAL.responseBytes : 640,
    // Production responses leave the upstream almost always identity (98k of
    // 98k rows in a 7-day window), so the demo shows the same shape.
    response_content_encoding_upstream: "identity",
    response_content_encoding_downstream: "identity",
    response_compression_mode: "identity",
    // The fixtures already carry the failure chain; keep it instead of
    // re-deriving it from the downstream status.
    status_rewritten_from: row.status_rewritten_from ?? null,
    rewritten_code: row.rewritten_code ?? null,
    reasoning_effort: row.reasoning_effort ?? null,
    error_class: row.error_class ?? (succeeded ? null : "upstream_http_error"),
    error_code: row.error_code ?? (succeeded ? null : "upstream_http_error"),
    error_message: row.error_message ?? (succeeded ? null : "upstream returned an error status"),
    upstream_error_code: row.upstream_error_code ?? null,
    upstream_error_type: row.upstream_error_type ?? null,
    upstream_error_message: row.upstream_error_message ?? null,
    cost_parts: succeeded
      ? {
          input_text: { tokens: REAL.textInput, usd: DEMO_COST_PARTS.inputText },
          cached_input: { tokens: DEMO_TOKENS.cached, usd: DEMO_COST_PARTS.cached },
          cache_write: { tokens: 0, usd: "0.000000" },
          output_text: { tokens: DEMO_TOKENS.output - REAL.reasoning, usd: DEMO_COST_PARTS.output },
          reasoning: { tokens: REAL.reasoning, usd: DEMO_COST_PARTS.reasoning },
          audio_input: { tokens: 0, usd: "0.000000" },
          audio_output: { tokens: 0, usd: "0.000000" },
          image_input: { tokens: 0, usd: "0.000000" },
          cached_image_input: { tokens: 0, usd: "0.000000" },
          image_output: { tokens: 0, usd: "0.000000" },
        }
      : null,
  };
}
