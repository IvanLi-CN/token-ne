import type { UsageGroup, UsagePoint, UsageSource } from "../../features/overview/usage";
import type { AttemptFact, RequestDetail, RequestSummary } from "../../features/requests/api";
import { iso, transportOf } from "./fixture-kit";
import { REAL, realUsd } from "./real-sample";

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
  input_tokens_paired: number;
  cache_write_tokens: number;
  audio_input_tokens: number;
  output_tokens: number;
  text_output_tokens: number;
  reasoning_tokens: number;
  audio_output_tokens: number;
}

/**
 * The row's own token dimensions when the event recorded them; otherwise a
 * deterministic shape (60% input of which half is cached, 40% output) so a
 * window built only from totals still reads as data rather than zeros.
 *
 * `input_tokens` is inclusive: the cached and written tokens are its details,
 * so the text dimension is what is left after both, matching ADR 0019 and the
 * importer. `paired` marks a row that recorded both counters, the only rows the
 * cache rate may divide (REQ-RTC-009).
 */
function tokenSplit(row: RequestSummary) {
  if (row.input_tokens == null) {
    const total = row.total_tokens ?? 0;
    const input = Math.round(total * 0.6);
    const cached = Math.round(input * 0.5);
    return {
      input,
      textInput: input - cached,
      cached,
      cacheWrite: 0,
      output: total - input,
      // A row that never recorded a counter is not a pair: it stays out of the
      // cache-rate numerator and denominator alike.
      paired: false,
    };
  }
  const input = row.input_tokens;
  const cached = row.cached_input_tokens ?? null;
  const cacheWrite = row.cache_write_tokens ?? 0;
  return {
    input,
    textInput: Math.max(0, input - (cached ?? 0) - cacheWrite),
    cached: cached ?? 0,
    cacheWrite,
    output: row.output_tokens ?? Math.max(0, (row.total_tokens ?? input) - input),
    paired: cached != null,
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
    input_tokens_paired: 0,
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
  // 缓存占比成对：只有两个计数同时已知的行才计入分子与分母。
  const paired = split.paired;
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
    cached_input_tokens_paired: sum.cached_input_tokens_paired + (paired ? split.cached : 0),
    input_tokens_paired: sum.input_tokens_paired + (paired ? split.input : 0),
    cache_write_tokens: sum.cache_write_tokens + split.cacheWrite,
    audio_input_tokens: sum.audio_input_tokens,
    output_tokens: sum.output_tokens + split.output,
    // 推理 token 计在 output 内，文本输出是扣掉推理后的部分。
    text_output_tokens:
      sum.text_output_tokens + Math.max(0, split.output - (row.reasoning_tokens ?? 0)),
    reasoning_tokens: sum.reasoning_tokens + (row.reasoning_tokens ?? 0),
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

/** Nearest-rank percentile; the requests page's rule. */
export function percentile(values: number[], ratio: number): number | null {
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
  group: "model" | "upstream" | "downstream_key" | "reasoning_effort" | "source",
  source?: string | null,
): UsageGroup[] {
  const groups = new Map<string, Totals>();
  for (const row of within(rows, from, to, source)) {
    const key =
      group === "model"
        ? (row.requested_model ?? "未归属")
        : group === "upstream"
          ? (row.upstream_id ?? "未归属")
          : group === "downstream_key"
            ? (row.downstream_key_id ?? "未归属")
            : group === "reasoning_effort"
              ? // The server coalesces a NULL effort to "unknown"; an empty
                // stored value renders as a blank cell, which the table labels.
                (reasoningEffort(row) ?? "unknown")
              : sourceOf(row);
    groups.set(key, addRow(groups.get(key) ?? emptyTotals(), row));
  }
  return (
    [...groups.entries()]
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
      // The server orders by requests desc then key, so a tie here must not
      // reorder the rows the limit slices off.
      .sort((left, right) => right.requests - left.requests || left.key.localeCompare(right.key))
  );
}

function reasoningEffort(row: RequestSummary): string | null {
  if (!("reasoning_effort" in row)) return null;
  return typeof row.reasoning_effort === "string" ? row.reasoning_effort : null;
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

export function demoAttempts(row: RequestSummary & Partial<RequestDetail>): AttemptFact[] {
  const count = Math.max(1, row.attempt_count ?? 1);
  return Array.from({ length: count }, (_, index) => {
    const last = index === count - 1;
    return {
      attempt_index: index + 1,
      upstream_id: row.upstream_id ?? "",
      upstream_name: row.upstream_name ?? null,
      upstream_model: row.upstream_model ?? null,
      egress_mode: row.egress_mode ?? null,
      egress_proxy_id: row.egress_proxy_id ?? null,
      http_status: last ? (row.http_status ?? null) : (row.status_rewritten_from ?? 503),
      error_class: last ? (row.error_class ?? null) : "upstream_http_error",
      error_code: last ? (row.error_code ?? null) : "upstream_http_error",
      retry: !last,
      terminal: last,
      ttfb_ms: last ? (row.attempt_ttfb_ms ?? null) : 120 + index * 40,
      duration_ms: last ? (row.attempt_duration_ms ?? null) : 400 + index * 80,
      started_at: iso(new Date(row.occurred_at).getTime() + index * 1000),
    };
  });
}

export function requestDetail(row: RequestSummary & Partial<RequestDetail>) {
  const succeeded = row.outcome === "success";
  const affinityTarget = row.affinity_upstream_id ?? null;
  const affinitySource = affinityTarget ? (row.affinity_source ?? null) : null;
  const hasAffinity = affinitySource != null;
  const decisionCode =
    affinitySource === "exact"
      ? "affinity_exact_binding"
      : affinitySource === "manual"
        ? "affinity_manual_binding"
        : affinitySource === "fault_failover" || affinitySource === "temporary_failover"
          ? "affinity_fault_failover"
          : affinitySource === "tier_preference"
            ? "affinity_tier_preference"
            : "stable_order";
  const bindingSource =
    affinitySource === "exact"
      ? "automatic"
      : affinitySource === "manual"
        ? "manual_seed"
        : affinitySource === "fault_failover" || affinitySource === "temporary_failover"
          ? "automatic"
          : null;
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
    request_bytes: row.request_bytes_downstream ?? null,
    response_bytes: row.response_bytes_downstream ?? null,
    // 列表行与抽屉同口径：行上已带回传输事实时以它为准。
    ...transportOf(row),
    // The fixtures already carry the failure chain; keep it instead of
    // re-deriving it from the downstream status.
    status_rewritten_from: row.status_rewritten_from ?? null,
    rewritten_code: row.rewritten_code ?? null,
    reasoning_effort: row.reasoning_effort ?? null,
    attempts: demoAttempts(row),
    route_trace: {
      requested_model: row.requested_model ?? "unknown",
      resolved_model: row.resolved_model ?? "unknown",
      resolution: {
        requested_model: row.requested_model ?? "unknown",
        resolved_model: row.resolved_model ?? "unknown",
        rule_id: "demo-rule",
        scope: "global" as const,
        position: 1,
        match: "glob" as const,
        decision: {
          code: decisionCode,
          selected_candidate_order: 1,
          selected_upstream_id: row.upstream_id ?? "",
          selected_upstream_model: row.upstream_model ?? "",
          tier: "primary",
          binding_source: bindingSource,
          binding_generation: hasAffinity ? (row.affinity_generation ?? null) : null,
          recent_success: hasAffinity,
        },
      },
      affinity:
        affinitySource && affinityTarget
          ? {
              source: affinitySource,
              epoch: row.affinity_epoch ?? null,
              generation: row.affinity_generation ?? null,
              target_upstream_id: affinityTarget,
              binding_source: bindingSource,
              recent_upstreams: [affinityTarget],
              hard: false,
              blocked: false,
            }
          : null,
      candidates: [
        {
          upstream_id: row.upstream_id ?? "",
          upstream_model: row.upstream_model ?? "",
          tier: "primary",
          order: 1,
          state: "available",
          selected: true,
          reason: null,
          reason_code: hasAffinity ? decisionCode : "stable_order",
        },
      ],
      excluded: [],
      truncated: false,
    },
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
