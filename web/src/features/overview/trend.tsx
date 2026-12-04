import { TimeSeriesChart } from "../../components/time-series-chart";
import { type Metric, metricColor, metrics } from "./metrics";
import type { Window } from "./time-range";
import { displayMoney, displayNumber, displayTime, type UsagePoint } from "./usage";

const intervalMs = { "5m": 300_000, "1h": 3_600_000, "1d": 86_400_000 } as const;
export type UsageInterval = keyof typeof intervalMs;

// The API only returns non-empty buckets; fill the requested window so idle gaps read as zero.
export function fillUsageBuckets(
  points: UsagePoint[],
  window: Window,
  interval: UsageInterval,
): UsagePoint[] {
  const stride = intervalMs[interval];
  if (interval === "1d") {
    // Day buckets start at the business-zone local midnight. They do not sit
    // on a fixed UTC 24h grid, and DST days are 23/25 hours, so re-flooring
    // them would drop the first bucket and shift every label. Keep the API
    // instants instead of synthesizing a grid.
    return [...points].sort((a, b) => Date.parse(a.bucket) - Date.parse(b.bucket));
  }
  const start = Math.floor(Date.parse(window.from) / stride) * stride;
  const end = Date.parse(window.to);
  const byBucket = new Map(
    points.map((point) => [Math.floor(Date.parse(point.bucket) / stride) * stride, point]),
  );
  const filled: UsagePoint[] = [];
  for (let bucket = start; bucket < end; bucket += stride) {
    filled.push(
      byBucket.get(bucket) ?? {
        bucket: new Date(bucket).toISOString(),
        requests: 0,
        total_tokens: 0,
        cost_usd: 0,
      },
    );
  }
  return filled;
}

export default function UsageTrend({
  points,
  window,
  interval,
  metric,
  timeZone,
}: {
  points: UsagePoint[];
  window: Window;
  interval: UsageInterval;
  metric: Metric;
  timeZone?: string;
}) {
  const format = metric === "cost_usd" ? displayMoney : displayNumber;
  const filled = fillUsageBuckets(points, window, interval);
  const samples = filled.map((point) => ({ ...point, timestamp: Date.parse(point.bucket) }));
  return (
    <div className="min-w-0 space-y-3">
      {samples.some((point) => point[metric] != null) ? (
        <TimeSeriesChart
          data={samples}
          series={[{ dataKey: metric, name: metrics[metric], color: metricColor[metric] }]}
          height={220}
          initialWidth={520}
          yWidth={72}
          xTickFormatter={(value) =>
            new Date(value).toLocaleString("zh-CN", {
              month: "numeric",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
              hour12: false,
              ...(timeZone ? { timeZone } : {}),
            })
          }
          yTickFormatter={format}
          valueFormatter={format}
          labelFormatter={(value) => displayTime(new Date(value).toISOString(), timeZone)}
          fill
          gradientId={`trend-${metric}`}
        />
      ) : (
        <p className="muted py-8 text-center">当前时段未返回{metrics[metric]}。</p>
      )}
      <details className="text-xs">
        <summary className="muted cursor-pointer">查看趋势数据</summary>
        <div className="table-scroll mt-2 max-h-64 overflow-y-auto">
          <table>
            <caption>用量时间序列</caption>
            <thead>
              <tr>
                <th scope="col">时间</th>
                <th scope="col">{metrics[metric]}</th>
              </tr>
            </thead>
            <tbody>
              {filled.map((point) => (
                <tr key={point.bucket}>
                  <td>{displayTime(point.bucket, timeZone)}</td>
                  <td>{format(point[metric])}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
