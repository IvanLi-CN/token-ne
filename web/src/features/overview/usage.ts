import { ApiError, apiRequest } from "../../lib/api";
import type { Window } from "./time-range";

/**
 * Aggregate usage shape shared by overview, timeseries and breakdown rows.
 *
 * Fields stay optional on read: demo fixtures and older payloads legitimately
 * omit the token dimension, and the stats page distinguishes "absent" from
 * "zero" where it matters (cost).
 */
export type UsageTotals = {
  requests?: number;
  total_tokens?: number;
  cost_usd?: number | null;
  cost_known_requests?: number;
  cost_unknown_requests?: number;
  success_requests?: number;
  failure_requests?: number;
  input_tokens?: number;
  text_input_tokens?: number;
  cached_input_tokens?: number;
  /** Cached counter restricted to rows that also recorded input_tokens. */
  cached_input_tokens_paired?: number;
  /** Input counter restricted to rows that also recorded a cached counter; the cache rate divides the paired cached counter by this. */
  input_tokens_paired?: number;
  cache_write_tokens?: number;
  audio_input_tokens?: number;
  output_tokens?: number;
  text_output_tokens?: number;
  reasoning_tokens?: number;
  audio_output_tokens?: number;
};
export type Overview = UsageTotals & {
  success_rate?: number;
  p50_latency_ms?: number | null;
  p95_latency_ms?: number | null;
  latency_samples?: number;
  p50_ttft_ms?: number | null;
  p95_ttft_ms?: number | null;
  ttft_samples?: number;
};
export type UsagePoint = UsageTotals & { bucket: string };
export type UsageGroup = UsageTotals & {
  key: string;
  cost_per_million_tokens?: number | null;
};
export type UsageSource = {
  source: string;
  requests: number;
  first_occurred_at: string;
  last_occurred_at: string;
};

export function requireRows<T>(result: { data: T[] }) {
  if (!Array.isArray(result?.data))
    throw new ApiError(502, "invalid_response", "接口返回的数据格式无效。");
  return result.data;
}

export const displayNumber = (value: number | null | undefined) =>
  value == null ? "—" : value.toLocaleString("zh-CN", { maximumFractionDigits: 2 });

export const displayMoney = (
  value: number | null | undefined,
  /** Fixed decimals; omitted keeps the legacy variable precision. */
  digits?: number,
) =>
  value == null
    ? "—"
    : value.toLocaleString("zh-CN", {
        style: "currency",
        currency: "USD",
        ...(digits == null
          ? { maximumFractionDigits: 6 }
          : { minimumFractionDigits: digits, maximumFractionDigits: digits }),
      });

export const displayMs = (value: number | null | undefined) =>
  value == null ? "—" : `${displayNumber(value)} ms`;
export const displayTime = (value: string | null | undefined, timeZone?: string) =>
  value
    ? new Date(value).toLocaleString("zh-CN", {
        hour12: false,
        ...(timeZone ? { timeZone } : {}),
      })
    : "—";

function rangeParams(range: Window, source?: string | null) {
  const params = new URLSearchParams(range);
  if (source) params.set("source", source);
  return params;
}

export const usageApi = {
  overview: async (
    range: Window,
    signal: AbortSignal,
    source?: string | null,
    includeRollup = false,
  ) => {
    const params = rangeParams(range, source);
    if (includeRollup) params.set("include_rollup", "1");
    const result = await apiRequest<Overview>(`/overview?${params}`, {
      signal,
    });
    if (typeof result?.requests !== "number")
      throw new ApiError(502, "invalid_response", "总览接口未返回请求数。");
    return result;
  },
  series: (
    range: Window,
    interval: string,
    signal: AbortSignal,
    source?: string | null,
    includeRollup = false,
  ) => {
    const params = rangeParams(range, source);
    params.set("interval", interval);
    if (includeRollup) params.set("include_rollup", "1");
    return apiRequest<{ data: UsagePoint[] }>(`/usage/timeseries?${params}`, { signal }).then(
      requireRows,
    );
  },
  breakdown: (
    range: Window,
    group_by: "model" | "upstream",
    signal: AbortSignal,
    source?: string | null,
    includeRollup = false,
  ) => {
    const params = rangeParams(range, source);
    params.set("group_by", group_by);
    if (includeRollup) params.set("include_rollup", "1");
    return apiRequest<{ data: UsageGroup[] }>(`/usage/breakdown?${params}`, { signal }).then(
      requireRows,
    );
  },
  rollups: (
    range: Window,
    group_by: "model" | "upstream" | "downstream_key" | "reasoning_effort" | "source",
    signal: AbortSignal,
    limit = 10,
  ) => {
    const params = rangeParams(range, null);
    params.set("group_by", group_by);
    params.set("limit", String(limit));
    return apiRequest<{ data: UsageGroup[] }>(`/usage/rollups?${params}`, { signal }).then(
      requireRows,
    );
  },
  sources: (signal: AbortSignal) =>
    apiRequest<{ data: UsageSource[] }>("/usage/sources", { signal }).then(requireRows),
};
