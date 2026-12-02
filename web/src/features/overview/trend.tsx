import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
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
}: {
  points: UsagePoint[];
  window: Window;
  interval: UsageInterval;
  metric: Metric;
}) {
  const format = metric === "cost_usd" ? displayMoney : displayNumber;
  const filled = fillUsageBuckets(points, window, interval);
  const samples = filled.map((point) => ({ ...point, timestamp: Date.parse(point.bucket) }));
  return (
    <div className="min-w-0 space-y-3">
      {samples.some((point) => point[metric] != null) ? (
        <div className="h-[220px]">
          <ResponsiveContainer
            width="100%"
            height="100%"
            initialDimension={{ width: 520, height: 220 }}
          >
            <AreaChart data={samples} margin={{ left: 10, right: 16, top: 12, bottom: 8 }}>
              <defs>
                <linearGradient id={`trend-${metric}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={metricColor[metric]} stopOpacity={0.24} />
                  <stop offset="100%" stopColor={metricColor[metric]} stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <CartesianGrid vertical={false} stroke="var(--border)" />
              <XAxis
                dataKey="timestamp"
                type="number"
                domain={["dataMin", "dataMax"]}
                minTickGap={48}
                tick={{ fontSize: 11, fill: "var(--muted)" }}
                tickFormatter={(value) =>
                  new Date(value).toLocaleString("zh-CN", {
                    month: "numeric",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                    hour12: false,
                  })
                }
              />
              <YAxis
                width={72}
                tick={{ fontSize: 11, fill: "var(--muted)" }}
                tickFormatter={format}
              />
              <Tooltip
                labelFormatter={(value) => displayTime(new Date(Number(value)).toISOString())}
                formatter={(value) => [
                  typeof value === "number" ? format(value) : "—",
                  metrics[metric],
                ]}
                contentStyle={{
                  background: "var(--surface)",
                  borderColor: "var(--border)",
                  borderRadius: 12,
                }}
              />
              <Area
                type="monotone"
                dataKey={metric}
                stroke={metricColor[metric]}
                strokeWidth={2}
                fill={`url(#trend-${metric})`}
                dot={{ r: 2, strokeWidth: 0, fill: metricColor[metric] }}
                isAnimationActive={false}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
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
                  <td>{displayTime(point.bucket)}</td>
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
