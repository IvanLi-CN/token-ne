import type { LiveRecord, LiveTimeseriesPoint } from "./contract";

export type ActivityMetric = "requests" | "tokens" | "cost" | "network";
export type HeatmapMetric = "requests" | "tokens" | "cost";

export const MINUTE = 60_000;
export const HOUR = 3_600_000;

export function pointValue(point: LiveTimeseriesPoint, metric: HeatmapMetric): number | null {
  if (metric === "requests") return point.requests ?? null;
  if (metric === "tokens") return point.total_tokens ?? null;
  return point.cost_usd ?? null;
}

/**
 * Buckets the 5-minute series into a fixed grid. Missing buckets read as zero
 * only when the topic returned at least one point: an empty topic is an empty
 * state, not a fabricated flat line.
 */
export function bucketSeries(
  points: LiveTimeseriesPoint[],
  from: number,
  to: number,
  strideMs: number,
  metric: HeatmapMetric,
): Array<{ at: number; value: number | null }> {
  if (points.length === 0) return [];
  const start = Math.floor(from / strideMs) * strideMs;
  const buckets = new Map<number, number | null>();
  for (const point of points) {
    const at = Math.floor(Date.parse(point.bucket) / strideMs) * strideMs;
    if (at < start || at >= to) continue;
    const value = pointValue(point, metric);
    const current = buckets.get(at) ?? 0;
    buckets.set(at, current === null || value === null ? null : current + value);
  }
  const cells: Array<{ at: number; value: number | null }> = [];
  for (let at = start; at < to; at += strideMs) cells.push({ at, value: buckets.get(at) ?? 0 });
  return cells;
}

export function recordsTrend(
  records: LiveRecord[],
  metric: HeatmapMetric,
  now: number,
  minutes = 15,
) {
  const stride = MINUTE;
  const start = Math.floor((now - minutes * stride) / stride) * stride;
  const buckets = new Map<number, number>();
  for (let at = start; at <= now; at += stride) buckets.set(at, 0);
  for (const record of records) {
    const at = Math.floor(Date.parse(record.occurred_at) / stride) * stride;
    if (!buckets.has(at)) continue;
    const value =
      metric === "requests"
        ? 1
        : metric === "tokens"
          ? (record.total_tokens ?? 0)
          : (record.cost_usd ?? 0);
    buckets.set(at, (buckets.get(at) ?? 0) + value);
  }
  return [...buckets.entries()].map(([at, value]) => ({ at, value }));
}

export function cellOpacity(value: number | null, max: number): number {
  if (value === null || value <= 0 || max <= 0) return 0;
  return 0.08 + 0.62 * Math.min(1, value / max);
}

export function maxValue(cells: Array<{ value: number | null }>): number {
  return cells.reduce(
    (max, cell) => (cell.value !== null && cell.value > max ? cell.value : max),
    0,
  );
}
