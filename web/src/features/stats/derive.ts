import type { TimeRange } from "../overview/time-range";
import type { UsageSource, UsageTotals } from "../overview/usage";

const day = 86_400_000;

/**
 * `cached_input / input`, both over the same rows.
 *
 * Imported history before the dimension columns has a cached counter with no
 * input total, and an upstream that never reports cache details records an
 * input total with no cached counter. The server therefore sends both paired
 * totals, `cached_input_tokens_paired` and `input_tokens_paired`, covering
 * exactly the rows that recorded both counters. A window where none of them did
 * has no rate at all, and unknown stays unknown instead of counting as zero.
 */
export function cacheHitRate(totals: UsageTotals): number | null {
  const input = totals.input_tokens_paired ?? 0;
  const cached = totals.cached_input_tokens_paired ?? 0;
  if (input === 0) return null;
  return cached / input;
}

/** Share of requests that carried a known cost; unknown rows make `cost_usd` a lower bound. */
export function costCoverage(totals: UsageTotals): number {
  const requests = totals.requests ?? 0;
  return requests === 0 ? 0 : (totals.cost_known_requests ?? 0) / requests;
}

export function formatRate(value: number | null | undefined): string {
  return value == null ? "—" : `${(value * 100).toFixed(1)}%`;
}

export function formatUnitCost(value: number | null | undefined): string {
  return value == null ? "—" : `$${value.toFixed(2)} / 1M`;
}

/**
 * Relative change against the equal-length window before the selected one.
 * A missing (or empty) baseline yields `null`, which reads as `—`: claiming 0%
 * would assert the two windows matched when the baseline simply has no data.
 */
export function changeRate(
  current: number | null | undefined,
  baseline: number | null | undefined,
): number | null {
  if (current == null || baseline == null || baseline === 0) return null;
  return (current - baseline) / baseline;
}

export function formatChange(value: number | null): string {
  if (value == null) return "—";
  const sign = value > 0 ? "+" : "";
  return `${sign}${(value * 100).toFixed(1)}%`;
}

export function shareOf(value: number | null | undefined, total: number | null | undefined) {
  if (!total || value == null) return null;
  return value / total;
}

const tokenParts = [
  { key: "text_input_tokens", label: "文本输入" },
  { key: "cached_input_tokens", label: "缓存输入" },
  { key: "cache_write_tokens", label: "缓存写入" },
  { key: "audio_input_tokens", label: "音频输入" },
  { key: "output_tokens", label: "输出" },
  { key: "reasoning_tokens", label: "推理" },
] as const;

/**
 * Token composition rows. Reasoning tokens are billed inside output tokens, so
 * the shares are each part of `total_tokens` and deliberately may sum past 100%.
 */
export function tokenComposition(totals: UsageTotals) {
  const total = totals.total_tokens ?? 0;
  return tokenParts.map((part) => ({
    key: part.key,
    label: part.label,
    tokens: totals[part.key] ?? 0,
    share: shareOf(totals[part.key], total),
  }));
}

/**
 * The 30-day window ending just after the newest recorded event, for the empty
 * state's jump button. `source` keeps the jump inside the active filter: jumping
 * to another source's newest window would land on an equally empty range.
 */
export function latestWindow(
  sources: UsageSource[],
  source?: string | null,
  days = 30,
): TimeRange | null {
  let latest: string | null = null;
  for (const row of sources) {
    if (source && row.source !== source) continue;
    if (Number.isNaN(Date.parse(row.last_occurred_at))) continue;
    if (!latest || Date.parse(row.last_occurred_at) > Date.parse(latest))
      latest = row.last_occurred_at;
  }
  if (!latest) return null;
  const end = Date.parse(latest);
  return {
    preset: "自定义",
    from: new Date(end - days * day).toISOString(),
    // Aggregates are half-open (`occurred_at < to`), so an event exactly at
    // `to` would fall outside the window the button promises.
    to: new Date(end + 1).toISOString(),
  };
}
