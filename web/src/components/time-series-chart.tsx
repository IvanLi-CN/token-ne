import {
  Area,
  AreaChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

/** Data hue is owned by the caller; the chart only renders it. */
export type TrendSeries = {
  dataKey: string;
  name: string;
  color: string;
};

export type TrendRow = { timestamp: number } & Record<string, unknown>;

const HOUR = 3_600_000;
const STROKE_WIDTH = 2;
const SPARK_STROKE_WIDTH = 1.5;

/**
 * Axis contract for every trend chart: both ends always labelled, and two
 * intermediate labels only when the window is wider than two hours. Recharts
 * cannot express "first and last only" through minTickGap, hence explicit
 * ticks.
 */
export function trendTicks(samples: ReadonlyArray<{ timestamp: number }>): number[] {
  if (samples.length === 0) return [];
  const first = samples[0].timestamp;
  const last = samples[samples.length - 1].timestamp;
  if (last <= first) return [first];
  const span = last - first;
  if (span <= 2 * HOUR) return [first, last];
  const third = (samples.length - 1) / 3;
  const picks = [
    first,
    samples[Math.round(third)].timestamp,
    samples[Math.round(third * 2)].timestamp,
    last,
  ];
  return [...new Set(picks)];
}

export function TimeSeriesChart({
  data,
  series,
  height,
  initialWidth,
  yWidth,
  xTickFormatter,
  yTickFormatter,
  valueFormatter,
  labelFormatter,
  fill = false,
  gradientId,
}: {
  data: TrendRow[];
  series: TrendSeries[];
  height: number;
  initialWidth: number;
  yWidth: number;
  xTickFormatter: (value: number) => string;
  yTickFormatter: (value: number) => string;
  valueFormatter: (value: number) => string;
  labelFormatter: (value: number) => string;
  fill?: boolean;
  gradientId?: string;
}) {
  const ticks = trendTicks(data);
  const axes = (
    <>
      <CartesianGrid vertical={false} stroke="var(--border)" />
      <XAxis
        dataKey="timestamp"
        type="number"
        domain={["dataMin", "dataMax"]}
        ticks={ticks.length > 1 ? ticks : undefined}
        tickFormatter={xTickFormatter}
        tick={{ fontSize: 11, fill: "var(--muted)" }}
        axisLine={false}
        tickLine={false}
      />
      <YAxis
        width={yWidth}
        tick={{ fontSize: 11, fill: "var(--muted)" }}
        tickFormatter={yTickFormatter}
        axisLine={false}
        tickLine={false}
      />
      <Tooltip
        cursor={{ stroke: "var(--border)", strokeWidth: 1 }}
        labelFormatter={(value) => labelFormatter(Number(value))}
        formatter={(value, name) => [
          typeof value === "number" ? valueFormatter(value) : "—",
          String(name),
        ]}
        contentStyle={{
          background: "var(--surface)",
          borderColor: "var(--border)",
          borderRadius: 12,
        }}
      />
    </>
  );

  return (
    <div className="trend-chart min-w-0" style={{ height }}>
      <ResponsiveContainer
        width="100%"
        height="100%"
        initialDimension={{ width: initialWidth, height }}
      >
        {fill && gradientId ? (
          <AreaChart data={data} margin={{ left: 10, right: 18, top: 12, bottom: 8 }}>
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={series[0].color} stopOpacity={0.12} />
                <stop offset="100%" stopColor={series[0].color} stopOpacity={0.02} />
              </linearGradient>
            </defs>
            {axes}
            <Area
              type="stepAfter"
              dataKey={series[0].dataKey}
              name={series[0].name}
              stroke={series[0].color}
              strokeWidth={STROKE_WIDTH}
              fill={`url(#${gradientId})`}
              dot={false}
              activeDot={{ r: 3, strokeWidth: 0, fill: series[0].color }}
              isAnimationActive={false}
            />
          </AreaChart>
        ) : (
          <LineChart data={data} margin={{ left: 10, right: 18, top: 12, bottom: 8 }}>
            {axes}
            {series.map((entry) => (
              <Line
                key={entry.dataKey}
                type="stepAfter"
                dataKey={entry.dataKey}
                name={entry.name}
                stroke={entry.color}
                strokeWidth={STROKE_WIDTH}
                dot={false}
                activeDot={{ r: 3, strokeWidth: 0, fill: entry.color }}
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        )}
      </ResponsiveContainer>
    </div>
  );
}

/** Step path for the axis-less mini trend: value holds until the next bucket. */
export function stepPath(values: ReadonlyArray<number>, width: number, height: number): string {
  if (values.length === 0) return "";
  const max = Math.max(1, ...values);
  const step = width / values.length;
  const pad = SPARK_STROKE_WIDTH;
  const y = (value: number) => height - pad - (value / max) * (height - 2 * pad);
  let path = `M 0 ${y(values[0])}`;
  for (let index = 0; index < values.length; index += 1) {
    const boundary = (index + 1) * step;
    path += ` L ${boundary} ${y(values[index])}`;
    if (index + 1 < values.length) path += ` L ${boundary} ${y(values[index + 1])}`;
  }
  return path;
}

const SPARK_WIDTH = 360;
const SPARK_HEIGHT = 32;

/**
 * Mini trend used inside cards and panels: no axes, no grid, no fill. Bucket
 * values stay reachable through per-segment <title> tooltips.
 */
export function StepTrend({
  points,
  color,
  valueFormatter,
  labelFormatter,
}: {
  points: ReadonlyArray<{ at: number; value: number }>;
  color: string;
  valueFormatter: (value: number) => string;
  labelFormatter: (at: number) => string;
}) {
  if (points.length === 0) return null;
  const step = SPARK_WIDTH / points.length;
  return (
    <svg
      className="step-trend"
      viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
      preserveAspectRatio="none"
      aria-hidden="true"
      style={{ color }}
    >
      <path
        d={stepPath(
          points.map((point) => point.value),
          SPARK_WIDTH,
          SPARK_HEIGHT,
        )}
        fill="none"
        stroke="currentColor"
        strokeWidth={SPARK_STROKE_WIDTH}
        vectorEffect="non-scaling-stroke"
      />
      {points.map((point, index) => (
        <rect
          key={point.at}
          x={index * step}
          y={0}
          width={step}
          height={SPARK_HEIGHT}
          fill="transparent"
        >
          <title>{`${labelFormatter(point.at)} · ${valueFormatter(point.value)}`}</title>
        </rect>
      ))}
    </svg>
  );
}
