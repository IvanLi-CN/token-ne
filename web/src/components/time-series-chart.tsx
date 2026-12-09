import type { SVGProps } from "react";
import {
  Area,
  AreaChart,
  type AreaRevealShapeProps,
  CartesianGrid,
  Line,
  LineChart,
  type LineDrawShapeProps,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Tooltip as ConsoleTooltip } from "./tooltip";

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
const CORNER_RADIUS = 3;
const SPARK_CORNER_RADIUS = 2.5;

type CurvePoint = { x: number; y: number };
type CurveInput = { x?: number | null; y?: number | null };

function isCurvePoint(point: CurveInput): point is CurvePoint {
  return Number.isFinite(point.x) && Number.isFinite(point.y);
}

/** Emit a polyline whose interior corners are rounded to `radius`. */
export function roundPolyline(vertices: ReadonlyArray<CurvePoint>, radius: number): string {
  if (vertices.length === 0) return "";
  let path = `M ${vertices[0].x} ${vertices[0].y}`;
  for (let index = 1; index < vertices.length - 1; index += 1) {
    const prev = vertices[index - 1];
    const corner = vertices[index];
    const next = vertices[index + 1];
    const inLength = Math.hypot(corner.x - prev.x, corner.y - prev.y);
    const outLength = Math.hypot(next.x - corner.x, next.y - corner.y);
    const limit = Math.min(radius, inLength / 2, outLength / 2);
    if (limit < 0.5) {
      path += ` L ${corner.x} ${corner.y}`;
      continue;
    }
    const inX = corner.x + ((prev.x - corner.x) * limit) / inLength;
    const inY = corner.y + ((prev.y - corner.y) * limit) / inLength;
    const outX = corner.x + ((next.x - corner.x) * limit) / outLength;
    const outY = corner.y + ((next.y - corner.y) * limit) / outLength;
    path += ` L ${inX} ${inY} Q ${corner.x} ${corner.y} ${outX} ${outY}`;
  }
  const last = vertices[vertices.length - 1];
  return `${path} L ${last.x} ${last.y}`;
}

/** Step-after path: each value holds until the next bucket boundary. */
export function roundedStepPath(points: ReadonlyArray<CurveInput>, radius = CORNER_RADIUS): string {
  const valid = points.filter(isCurvePoint);
  if (valid.length === 0) return "";
  const vertices: CurvePoint[] = [{ ...valid[0] }];
  for (let index = 1; index < valid.length; index += 1) {
    const previous = vertices[vertices.length - 1];
    vertices.push({ x: valid[index].x, y: previous.y });
    vertices.push({ ...valid[index] });
  }
  return roundPolyline(vertices, radius);
}

/** Area path: the rounded step outline closed along the baseline. */
export function roundedAreaPath(
  points: ReadonlyArray<CurveInput>,
  baseLine: number | ReadonlyArray<CurveInput> | null,
  radius = CORNER_RADIUS,
): string {
  const valid = points.filter(isCurvePoint);
  if (valid.length === 0) return "";
  let path = roundedStepPath(valid, radius);
  if (Array.isArray(baseLine) && baseLine.length > 0) {
    const base = baseLine.filter(isCurvePoint);
    for (let index = base.length - 1; index >= 0; index -= 1) {
      path += ` L ${base[index].x} ${base[index].y}`;
    }
  } else if (typeof baseLine === "number" && Number.isFinite(baseLine)) {
    const last = valid[valid.length - 1];
    path += ` L ${last.x} ${baseLine} L ${valid[0].x} ${baseLine}`;
  }
  return `${path} Z`;
}

const SHAPE_INTERNAL_KEYS: Record<string, true> = {
  points: true,
  baseLine: true,
  pathRef: true,
  type: true,
  layout: true,
  connectNulls: true,
  animationElapsedTime: true,
  isAnimating: true,
  isEntrance: true,
  visibleLength: true,
  isRange: true,
};

function svgOnly(props: Record<string, unknown>): SVGProps<SVGPathElement> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (!SHAPE_INTERNAL_KEYS[key]) output[key] = value;
  }
  return output as SVGProps<SVGPathElement>;
}

export function RoundedLineShape({ points, pathRef, className, ...rest }: LineDrawShapeProps) {
  return (
    <path
      {...svgOnly(rest as Record<string, unknown>)}
      ref={pathRef}
      className={`recharts-curve ${className ?? ""}`.trim()}
      d={roundedStepPath(points ?? [])}
    />
  );
}

export function RoundedAreaShape({
  points,
  baseLine,
  fill,
  stroke,
  ...rest
}: AreaRevealShapeProps) {
  const svgProps = svgOnly(rest as Record<string, unknown>);
  const fillPaint = typeof fill === "string" ? fill : undefined;
  const strokeProps: SVGProps<SVGPathElement> = { ...svgProps };
  delete strokeProps.id;
  return (
    <>
      <path
        {...svgProps}
        className="recharts-curve recharts-area-area"
        fill={fillPaint}
        stroke="none"
        d={roundedAreaPath(points ?? [], baseLine ?? null)}
      />
      {stroke !== "none" ? (
        <path
          {...strokeProps}
          className="recharts-curve recharts-area-curve"
          fill="none"
          stroke={stroke}
          d={roundedStepPath(points ?? [])}
        />
      ) : null}
    </>
  );
}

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
              shape={RoundedAreaShape}
              dataKey={series[0].dataKey}
              name={series[0].name}
              stroke={series[0].color}
              strokeWidth={STROKE_WIDTH}
              strokeLinecap="round"
              strokeLinejoin="round"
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
                shape={RoundedLineShape}
                dataKey={entry.dataKey}
                name={entry.name}
                stroke={entry.color}
                strokeWidth={STROKE_WIDTH}
                strokeLinecap="round"
                strokeLinejoin="round"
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

const SPARK_WIDTH = 360;
const SPARK_HEIGHT = 32;

/** Step path for the axis-less mini trend: value holds until the next bucket. */
function sparkPath(points: ReadonlyArray<{ value: number }>): string {
  const max = Math.max(1, ...points.map((point) => point.value));
  const step = SPARK_WIDTH / points.length;
  const y = (value: number) =>
    SPARK_HEIGHT - SPARK_STROKE_WIDTH - (value / max) * (SPARK_HEIGHT - 2 * SPARK_STROKE_WIDTH);
  const vertices: CurvePoint[] = [{ x: 0, y: y(points[0].value) }];
  points.forEach((point, index) => {
    const boundary = (index + 1) * step;
    vertices.push({ x: boundary, y: y(point.value) });
    if (index + 1 < points.length) {
      vertices.push({ x: boundary, y: y(points[index + 1].value) });
    }
  });
  return roundPolyline(vertices, SPARK_CORNER_RADIUS);
}

/**
 * Mini trend used inside cards and panels: no axes, no grid, no fill. Bucket
 * values stay reachable through the console tooltip on each segment.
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
        d={sparkPath(points)}
        fill="none"
        stroke="currentColor"
        strokeWidth={SPARK_STROKE_WIDTH}
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
      {points.map((point, index) => (
        <ConsoleTooltip
          key={point.at}
          content={`${labelFormatter(point.at)} · ${valueFormatter(point.value)}`}
          delayDuration={0}
        >
          <rect x={index * step} y={0} width={step} height={SPARK_HEIGHT} fill="transparent" />
        </ConsoleTooltip>
      ))}
    </svg>
  );
}
