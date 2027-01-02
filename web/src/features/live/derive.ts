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

export interface TrendPoint {
  at: number;
  value: number;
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
): TrendPoint[] {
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

/**
 * Detects the spacing the topic actually delivered. The server caps one
 * timeseries frame at 1024 points, so a seven-day five-minute window arrives
 * on a ten-minute grid. Assuming five minutes would insert an empty bucket
 * between every returned point.
 */
export function seriesStride(points: LiveTimeseriesPoint[], fallback = 5 * MINUTE): number {
  let stride = Number.POSITIVE_INFINITY;
  for (let index = 1; index < points.length; index += 1) {
    const gap = Date.parse(points[index].bucket) - Date.parse(points[index - 1].bucket);
    if (gap > 0 && gap < stride) stride = gap;
  }
  return Number.isFinite(stride) ? stride : fallback;
}

export interface ActivityBucket {
  points: LiveTimeseriesPoint[];
  stride: number;
}

/** Buckets the activity series on its delivered grid and fills real gaps. */
export function activityBuckets(
  points: LiveTimeseriesPoint[],
  from: number,
  to: number,
  fallbackStride = 5 * MINUTE,
  preserveDelivered = false,
): ActivityBucket {
  const ordered = [...points].sort(
    (left, right) => Date.parse(left.bucket) - Date.parse(right.bucket),
  );
  const stride = preserveDelivered ? fallbackStride : seriesStride(ordered, fallbackStride);
  const inWindow = ordered.filter((point, index) => {
    const at = Date.parse(point.bucket);
    if (Number.isNaN(at)) return false;
    const nextAt = index + 1 < ordered.length ? Date.parse(ordered[index + 1].bucket) : Number.NaN;
    const end = preserveDelivered && Number.isFinite(nextAt) && nextAt > at ? nextAt : at + stride;
    return end > from && at < to;
  });
  if (inWindow.length === 0) {
    return {
      points: [],
      stride,
    };
  }
  if (preserveDelivered) {
    return {
      points: [...inWindow].sort(
        (left, right) => Date.parse(left.bucket) - Date.parse(right.bucket),
      ),
      stride: fallbackStride,
    };
  }
  const origin = Date.parse(inWindow[0].bucket);
  const buckets = new Map<number, LiveTimeseriesPoint>();
  for (const point of inWindow) {
    const at = Date.parse(point.bucket);
    const slot = origin + Math.round((at - origin) / stride) * stride;
    const current = buckets.get(slot);
    buckets.set(slot, {
      bucket: new Date(slot).toISOString(),
      requests: (current?.requests ?? 0) + (point.requests ?? 0),
      total_tokens: (current?.total_tokens ?? 0) + (point.total_tokens ?? 0),
      cost_usd: (current?.cost_usd ?? 0) + (point.cost_usd ?? 0),
      upload_bytes: (current?.upload_bytes ?? 0) + (point.upload_bytes ?? 0),
      download_bytes: (current?.download_bytes ?? 0) + (point.download_bytes ?? 0),
    });
  }
  // Start at the grid slot containing `from` so the filled grid covers the
  // whole requested window even when the leading partial bucket is empty.
  const start = origin < from ? origin : origin - Math.ceil((origin - from) / stride) * stride;
  const filled: LiveTimeseriesPoint[] = [];
  for (let at = start; at < to; at += stride) {
    filled.push(
      buckets.get(at) ?? {
        bucket: new Date(at).toISOString(),
        requests: 0,
        total_tokens: 0,
        cost_usd: 0,
        upload_bytes: 0,
        download_bytes: 0,
      },
    );
  }
  return { points: filled, stride };
}

/**
 * Places activity buckets on the chart axis so the plotted range is exactly
 * the selected window. The first bucket is clamped to the window start and a
 * terminal sample carries the last bucket's value to the window end, so the
 * current partial bucket is drawn as a step instead of a bare endpoint.
 */
export function activitySamples(
  filled: LiveTimeseriesPoint[],
  from: number,
  to: number,
): Array<LiveTimeseriesPoint & { timestamp: number }> {
  const samples = filled.map((point, index) => ({
    ...point,
    timestamp: index === 0 ? Math.max(Date.parse(point.bucket), from) : Date.parse(point.bucket),
  }));
  const last = filled[filled.length - 1];
  if (last && to > samples[samples.length - 1].timestamp) {
    samples.push({ ...last, timestamp: to });
  }
  return samples;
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
