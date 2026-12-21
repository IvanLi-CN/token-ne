export const DEMO_MINUTE = 60_000;
export const DEMO_HOUR = 60 * DEMO_MINUTE;
export const DEMO_DAY = 24 * DEMO_HOUR;

/** Rolling window length; `all` has no lower bound in the demo fixture. */
export function demoWindowSpan(window: string): number | null {
  switch (window) {
    case "5m":
      return 5 * DEMO_MINUTE;
    case "1h":
      return DEMO_HOUR;
    case "24h":
      return DEMO_DAY;
    case "48h":
      return 2 * DEMO_DAY;
    case "1w":
      return 7 * DEMO_DAY;
    case "all":
      return null;
    default:
      return DEMO_DAY;
  }
}

/** Monotonic synthetic volume multiplier for cumulative window cards. */
export function demoWindowScale(window: string): number {
  switch (window) {
    case "5m":
      return 0.05;
    case "1h":
      return 0.3;
    case "24h":
      return 1;
    case "48h":
      return 1.8;
    case "1w":
      return 5;
    case "all":
      return 7;
    default:
      return 1;
  }
}

export function inDemoWindow(at: string, now: number, window: string): boolean {
  const span = demoWindowSpan(window);
  if (span === null) return true;
  const parsed = Date.parse(at);
  return !Number.isNaN(parsed) && parsed >= now - span && parsed <= now;
}

export interface DemoTimeseriesPoint {
  bucket: string;
  requests: number;
  total_tokens: number;
  cost_usd: number;
  upload_bytes: number;
  download_bytes: number;
}

export function makeDemoTimeseriesRange(
  from: number,
  to: number,
  stride: number,
  empty: boolean,
): DemoTimeseriesPoint[] {
  if (empty) return [];
  const start = Math.floor(from / stride) * stride;
  const end = Math.floor(to / stride) * stride;
  const points: DemoTimeseriesPoint[] = [];
  for (let at = start; at <= end; at += stride) {
    const hour = new Date(at).getHours();
    const wave = Math.max(2, Math.round(18 + 26 * Math.sin(((hour - 4) / 24) * Math.PI * 2)));
    const requests = wave + ((at / stride) % 7);
    const tokens = requests * 420;
    points.push({
      bucket: new Date(at).toISOString(),
      requests,
      total_tokens: tokens,
      cost_usd: tokens * 0.0000021,
      upload_bytes: requests * 2_048,
      download_bytes: requests * 81_920,
    });
  }
  return points;
}

export function makeDemoTimeseries(now: number, empty: boolean, window = "24h") {
  const span = demoWindowSpan(window) ?? 7 * DEMO_DAY;
  const stride =
    window === "5m"
      ? DEMO_MINUTE
      : window === "1h"
        ? 5 * DEMO_MINUTE
        : window === "24h" || window === "48h"
          ? DEMO_HOUR
          : window === "1w"
            ? 6 * DEMO_HOUR
            : DEMO_DAY;
  return makeDemoTimeseriesRange(now - span, now, stride, empty);
}
