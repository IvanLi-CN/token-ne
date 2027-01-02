import { Activity } from "lucide-react";
import { type CSSProperties, type PointerEvent as ReactPointerEvent, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../components/primitives";
import { SegmentedSwitch } from "../../components/segmented";
import { TimeSeriesChart } from "../../components/time-series-chart";
import { Tooltip } from "../../components/tooltip";
import { displayMoney, displayMs, displayNumber, displayTime } from "../overview/usage";
import { useLive, useLiveTopic } from "./context";
import type { ActiveRecord, LiveTimeseriesPoint } from "./contract";
import {
  type ActivityMetric,
  activityBuckets,
  activitySamples,
  bucketSeries,
  cellOpacity,
  type HeatmapMetric,
  HOUR,
  MINUTE,
  maxValue,
} from "./derive";
import { displayBytes, metricLabel, phaseMeta } from "./format";
import { LiveSection, TopicGate } from "./ui";
import { type LiveWindow, liveWindowLabel } from "./window-selector";

const metricHues: Record<ActivityMetric, string> = {
  requests: "var(--series-1, var(--primary))",
  tokens: "var(--series-2, var(--primary))",
  cost: "var(--series-3, var(--accent))",
  network: "var(--series-4, var(--accent))",
};
const activityMetrics: Array<{ value: ActivityMetric; label: string }> = [
  { value: "requests", label: "请求量" },
  { value: "tokens", label: "Token" },
  { value: "cost", label: "费用" },
  { value: "network", label: "网络" },
];
const heatmapMetrics: Array<{ value: "requests" | "tokens" | "cost"; label: string }> = [
  { value: "requests", label: "请求量" },
  { value: "tokens", label: "Token" },
  { value: "cost", label: "费用" },
];

function windowDuration(window: LiveWindow): number {
  switch (window) {
    case "5m":
      return 5 * MINUTE;
    case "1h":
      return HOUR;
    case "24h":
      return 24 * HOUR;
    case "48h":
      return 48 * HOUR;
    case "1w":
      return 7 * 24 * HOUR;
    default:
      return 0;
  }
}

function activityStride(window: LiveWindow): number {
  switch (window) {
    case "5m":
      return MINUTE;
    case "1h":
      return 5 * MINUTE;
    case "24h":
    case "48h":
      return HOUR;
    case "1w":
      return 6 * HOUR;
    case "all":
      return 24 * HOUR;
  }
}

function ActivityChart({
  points,
  metric,
  from,
  to,
  window,
}: {
  points: LiveTimeseriesPoint[];
  metric: ActivityMetric;
  from: number;
  to: number;
  window: LiveWindow;
}) {
  const { points: filled } = activityBuckets(
    points,
    from,
    to,
    activityStride(window),
    window === "all",
  );
  if (filled.length === 0) return null;
  const cumulativeUpload = filled.reduce((sum, point) => sum + (point.upload_bytes ?? 0), 0);
  const cumulativeDownload = filled.reduce((sum, point) => sum + (point.download_bytes ?? 0), 0);
  // Spread into fresh rows so the shared chart accepts the index signature.
  const samples = activitySamples(filled, from, to).map((sample) => ({ ...sample }));
  const formatValue = (value: number) =>
    metric === "cost"
      ? displayMoney(value)
      : metric === "network"
        ? `${displayBytes(value)}/s`
        : displayNumber(value);
  const series =
    metric === "network"
      ? [
          { dataKey: "upload_bytes", name: "上传字节", color: metricHues.requests },
          { dataKey: "download_bytes", name: "下载字节", color: metricHues.network },
        ]
      : [
          {
            dataKey:
              metric === "cost" ? "cost_usd" : metric === "tokens" ? "total_tokens" : "requests",
            name: metricLabel(metric),
            color: metricHues[metric],
          },
        ];
  return (
    <div className="live-chart">
      <TimeSeriesChart
        data={samples}
        series={series}
        height={240}
        initialWidth={760}
        yWidth={78}
        xTickFormatter={(value) =>
          new Date(value).toLocaleString("zh-CN", {
            month: "numeric",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          })
        }
        yTickFormatter={formatValue}
        valueFormatter={formatValue}
        labelFormatter={(value) => displayTime(new Date(value).toISOString())}
      />
      {metric === "network" && (
        <p className="muted text-xs">
          窗口累计：上传 {displayBytes(cumulativeUpload)} · 下载 {displayBytes(cumulativeDownload)}
        </p>
      )}
      <details className="text-xs">
        <summary className="muted cursor-pointer">查看活动图数据表</summary>
        <div className="table-scroll mt-2 max-h-64 overflow-y-auto">
          <table>
            <caption>活动图时间序列</caption>
            <thead>
              <tr>
                <th scope="col">时间</th>
                <th scope="col">请求</th>
                <th scope="col">Token</th>
                <th scope="col">费用</th>
                <th scope="col">上传 B</th>
                <th scope="col">下载 B</th>
              </tr>
            </thead>
            <tbody>
              {filled.map((point) => (
                <tr key={point.bucket}>
                  <td>{displayTime(point.bucket)}</td>
                  <td>{displayNumber(point.requests)}</td>
                  <td>{displayNumber(point.total_tokens)}</td>
                  <td>{displayMoney(point.cost_usd)}</td>
                  <td>{displayNumber(point.upload_bytes)}</td>
                  <td>{displayNumber(point.download_bytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}

function Timeline({
  records,
  windowMs,
  now,
  overflow,
}: {
  records: ActiveRecord[];
  windowMs: number;
  now: number;
  overflow?: number;
}) {
  const [laneMode, setLaneMode] = useState<"model" | "session">("model");
  // `null` tracks the live clock; a panned window pins an absolute end so it
  // stays put instead of drifting with every tick.
  const [pinnedEnd, setPinnedEnd] = useState<number | null>(null);
  const end = pinnedEnd ?? now;
  const start = end - windowMs;
  const visible = records.filter((record) => {
    const at = record.started_at ? Date.parse(record.started_at) : Number.NaN;
    return Number.isNaN(at) ? true : at >= start && at <= end;
  });
  const laneKey = (record: ActiveRecord) =>
    laneMode === "model"
      ? (record.resolved_model ?? record.requested_model ?? "未知模型")
      : record.prompt_cache_key
        ? `${record.downstream_key_id ?? "未知 Key"} / ${record.prompt_cache_key}`
        : `单请求 ${record.request_id}`;
  const lanes = new Map<string, ActiveRecord[]>();
  for (const record of visible) {
    const key = laneKey(record);
    lanes.set(key, [...(lanes.get(key) ?? []), record]);
  }
  const position = (record: ActiveRecord) => {
    const at = record.started_at ? Date.parse(record.started_at) : end;
    const left = Math.max(0, Math.min(100, ((at - start) / windowMs) * 100));
    const width = Math.max(2, Math.min(100 - left, ((end - at) / windowMs) * 100));
    return { left, width };
  };
  return (
    <div className="live-timeline">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">在途时间线</h3>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedSwitch label="泳道" className="segmented-switch">
            {(["model", "session"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={laneMode === mode}
                onClick={() => setLaneMode(mode)}
              >
                {mode === "model" ? "按模型" : "按会话"}
              </button>
            ))}
          </SegmentedSwitch>
          <Button
            variant="secondary"
            onClick={() =>
              setPinnedEnd((value) => {
                const next = Math.min(now, (value ?? now) + windowMs / 2);
                return next >= now ? null : next;
              })
            }
          >
            后移
          </Button>
          <Button
            variant="secondary"
            onClick={() => setPinnedEnd((value) => (value ?? now) - windowMs / 2)}
          >
            前移
          </Button>
          <Button variant="secondary" onClick={() => setPinnedEnd(null)}>
            回到现在
          </Button>
        </div>
      </div>
      <p className="muted text-xs">
        窗口 {displayTime(new Date(start).toISOString())} 至{" "}
        {displayTime(new Date(end).toISOString())}
        {overflow ? ` · 溢出 ${overflow} 条` : ""}
      </p>
      {lanes.size === 0 ? (
        <p className="muted live-empty-inline">
          当前窗口没有在途请求；排队或发出后会自动出现在这里。
        </p>
      ) : (
        <div className="live-timeline-lanes">
          {[...lanes.entries()].map(([lane, rows]) => (
            <div key={lane} className="live-lane">
              <Tooltip content={lane}>
                <span className="live-lane-label">{lane}</span>
              </Tooltip>
              <div className="live-lane-track">
                {rows.map((record) => {
                  const { left, width } = position(record);
                  const meta = record.unknown
                    ? { label: "状态未知", className: "is-unknown" }
                    : (phaseMeta[record.phase ?? "requesting"] ?? { label: "未知", className: "" });
                  return (
                    <Tooltip
                      key={record.request_id}
                      content={`${record.request_id} · ${meta.label} · ${record.ttft_ms == null ? "TTFT 未知" : `TTFT ${displayMs(record.ttft_ms)}`}`}
                      delayDuration={0}
                    >
                      <span
                        className={`live-lane-bar ${meta.className}`}
                        style={{ left: `${left}%`, width: `${width}%` }}
                      >
                        {meta.label}
                      </span>
                    </Tooltip>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
      <details className="text-xs">
        <summary className="muted cursor-pointer">查看在途时间线数据表</summary>
        <div className="table-scroll mt-2">
          <table>
            <caption>在途请求</caption>
            <thead>
              <tr>
                <th scope="col">请求</th>
                <th scope="col">泳道</th>
                <th scope="col">阶段</th>
                <th scope="col">开始</th>
                <th scope="col">TTFT</th>
                <th scope="col">尝试</th>
                <th scope="col">字节</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((record) => (
                <tr key={record.request_id}>
                  <td className="live-mono">{record.request_id}</td>
                  <td>{laneKey(record)}</td>
                  <td>
                    {record.unknown ? "状态未知" : (phaseMeta[record.phase ?? ""]?.label ?? "未知")}
                  </td>
                  <td>{record.started_at ? displayTime(record.started_at) : "—"}</td>
                  <td>{displayMs(record.ttft_ms)}</td>
                  <td>{displayNumber(record.attempt_count)}</td>
                  <td>
                    {displayNumber(record.request_bytes)} / {displayNumber(record.response_bytes)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}

export function ActivitySection({
  window,
  metric,
  onMetric,
  timelineWindow,
  onTimelineWindow,
}: {
  window: LiveWindow;
  metric: ActivityMetric;
  onMetric: (next: ActivityMetric) => void;
  timelineWindow: "5m" | "15m" | "1h";
  onTimelineWindow: (next: "5m" | "15m" | "1h") => void;
}) {
  const state = useLive();
  const series = useLiveTopic("live.timeseries");
  const active = useLiveTopic("live.active");
  const summary = useLiveTopic("live.summary");
  const points = series.payload?.points ?? [];
  // Prefer the bounds the server actually aggregated so client and server
  // agree on the window, especially for `all`.
  const bounds = summary.payload?.bounds;
  const from = bounds?.from
    ? Date.parse(bounds.from)
    : window === "all"
      ? points.length > 0
        ? Date.parse(points[0].bucket)
        : state.now
      : state.now - windowDuration(window);
  const to = bounds?.to ? Date.parse(bounds.to) : state.now;
  const windowMs =
    timelineWindow === "5m" ? 5 * MINUTE : timelineWindow === "15m" ? 15 * MINUTE : HOUR;
  return (
    <LiveSection
      id="live-activity"
      title="活动图与在途时间线"
      description={`活动图跟随实时统计窗口（${liveWindowLabel(window)}）自动分桶；时间线缩放只影响在途视图。`}
      controls={
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedSwitch label="活动图指标" className="segmented-switch">
            {activityMetrics.map((entry) => (
              <button
                key={entry.value}
                type="button"
                aria-pressed={metric === entry.value}
                style={{ "--metric-hue": metricHues[entry.value] } as CSSProperties}
                onClick={() => onMetric(entry.value)}
              >
                <span
                  className="series-dot"
                  style={{ background: metricHues[entry.value] }}
                  aria-hidden="true"
                />
                {entry.label}
              </button>
            ))}
          </SegmentedSwitch>
          <SegmentedSwitch label="时间线缩放" className="segmented-switch">
            {(["5m", "15m", "1h"] as const).map((entry) => (
              <button
                key={entry}
                type="button"
                aria-pressed={timelineWindow === entry}
                onClick={() => onTimelineWindow(entry)}
              >
                {entry === "5m" ? "5 分钟" : entry === "15m" ? "15 分钟" : "1 小时"}
              </button>
            ))}
          </SegmentedSwitch>
        </div>
      }
    >
      <div className="space-y-5">
        <TopicGate view={series} label="正在等待活动图数据">
          {points.length === 0 ? (
            <div className="activity-empty">
              <Activity size={28} aria-hidden="true" />
              <p>当前范围没有请求；新的终态事件到达后会绘制活动图。</p>
            </div>
          ) : (
            <ActivityChart points={points} metric={metric} from={from} to={to} window={window} />
          )}
        </TopicGate>
        <TopicGate view={active} label="正在等待在途请求">
          <Timeline
            records={active.payload?.records ?? []}
            windowMs={windowMs}
            now={state.now}
            overflow={active.payload?.overflow}
          />
        </TopicGate>
      </div>
    </LiveSection>
  );
}

export function HeatmapSection({
  metric,
  onMetric,
}: {
  metric: HeatmapMetric;
  onMetric: (next: HeatmapMetric) => void;
}) {
  const state = useLive();
  const series = useLiveTopic("live.heatmap");
  const points = series.payload?.points ?? [];
  const now = state.now;
  const dayCells = bucketSeries(points, now - 24 * HOUR, now, 10 * MINUTE, metric);
  const weekCells = bucketSeries(points, now - 7 * 24 * HOUR, now, HOUR, metric);
  return (
    <LiveSection
      id="live-heatmap"
      title="热图"
      description="24 小时 × 10 分钟与 7 天 × 1 小时；深色表示更高数值，旁边始终有可读数值表。"
      controls={
        <SegmentedSwitch label="热图指标" className="segmented-switch">
          {heatmapMetrics.map((entry) => (
            <button
              key={entry.value}
              type="button"
              aria-pressed={metric === entry.value}
              style={{ "--metric-hue": metricHues[entry.value] } as CSSProperties}
              onClick={() => onMetric(entry.value)}
            >
              <span
                className="series-dot"
                style={{ background: metricHues[entry.value] }}
                aria-hidden="true"
              />
              {entry.label}
            </button>
          ))}
        </SegmentedSwitch>
      }
    >
      <TopicGate view={series} label="正在等待热图数据">
        {points.length === 0 ? (
          <p className="muted live-empty-inline">尚未收到时间序列事件，无法绘制热图。</p>
        ) : (
          <div className="space-y-5">
            <HeatmapGrid
              title="24 小时 × 10 分钟"
              cells={dayCells}
              columns={6}
              columnLabel={(index) => `${index * 10}–${index * 10 + 10} 分`}
              rowLabel={(index) => `${String(index).padStart(2, "0")}:00`}
              metric={metric}
            />
            <HeatmapGrid
              title="7 天 × 1 小时"
              cells={weekCells}
              columns={24}
              columnLabel={(index) => `${String(index).padStart(2, "0")} 时`}
              rowLabel={(index) => {
                const day = new Date(weekCells[index * 24]?.at ?? now);
                return day.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
              }}
              metric={metric}
            />
          </div>
        )}
      </TopicGate>
    </LiveSection>
  );
}

function formatHeatCell(value: number | null, metric: HeatmapMetric): string {
  if (value === null) return "—";
  return metric === "cost" ? displayMoney(value) : displayNumber(value);
}

type HeatmapTip = { label: string; left: number; top: number; below: boolean };

function HeatmapGrid({
  title,
  cells,
  columns,
  columnLabel,
  rowLabel,
  metric,
}: {
  title: string;
  cells: Array<{ at: number; value: number | null }>;
  columns: number;
  columnLabel: (index: number) => string;
  rowLabel: (index: number) => string;
  metric: HeatmapMetric;
}) {
  const max = maxValue(cells);
  const rows = Math.ceil(cells.length / columns);
  const [tip, setTip] = useState<HeatmapTip | null>(null);
  const showTip = (event: ReactPointerEvent<HTMLTableElement>) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>("td[data-tip]");
    if (!target) {
      setTip(null);
      return;
    }
    const rect = target.getBoundingClientRect();
    const half = 148;
    const left = Math.min(
      Math.max(rect.left + rect.width / 2, half),
      Math.max(half, window.innerWidth - half),
    );
    const below = rect.top < 120;
    setTip({
      label: target.dataset.tip ?? "",
      left,
      top: below ? rect.bottom : rect.top,
      below,
    });
  };
  return (
    <div>
      <h3 className="mb-2 text-sm font-semibold">{title}</h3>
      <div className="table-scroll" onScroll={() => setTip(null)}>
        <table className="heatmap-grid" onPointerOver={showTip} onPointerLeave={() => setTip(null)}>
          <caption className="visually-hidden">
            {title} · {metricLabel(metric)}
          </caption>
          <thead>
            <tr>
              <th scope="col">时段</th>
              {Array.from({ length: columns }, (_, index) => (
                <th key={columnLabel(index)} scope="col">
                  {columnLabel(index)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: rows }, (_, row) => (
              <tr key={rowLabel(row)}>
                <th scope="row">{rowLabel(row)}</th>
                {Array.from({ length: columns }, (_, column) => {
                  const cell = cells[row * columns + column];
                  if (!cell) return <td key={`${rowLabel(row)}-${columnLabel(column)}`} />;
                  const label = `${displayTime(new Date(cell.at).toISOString())} · ${formatHeatCell(cell.value, metric)}`;
                  return (
                    <td
                      key={cell.at}
                      data-tip={label}
                      style={{
                        backgroundColor: `color-mix(in srgb, var(--primary) ${Math.round(cellOpacity(cell.value, max) * 100)}%, transparent)`,
                      }}
                    >
                      <span className="visually-hidden">{label}</span>
                      <span aria-hidden="true">{cell.value === null ? "—" : ""}</span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {tip
        ? createPortal(
            <div
              className={`tooltip-content heatmap-tooltip${tip.below ? " is-below" : ""}`}
              role="tooltip"
              style={{ left: tip.left, top: tip.top }}
            >
              {tip.label}
            </div>,
            document.body,
          )
        : null}
      <details className="text-xs">
        <summary className="muted cursor-pointer">查看 {title} 数值表</summary>
        <div className="table-scroll mt-2 max-h-64 overflow-y-auto">
          <table>
            <caption>
              {title} {metricLabel(metric)}
            </caption>
            <thead>
              <tr>
                <th scope="col">时间</th>
                <th scope="col">{metricLabel(metric)}</th>
              </tr>
            </thead>
            <tbody>
              {cells.map((cell) => (
                <tr key={cell.at}>
                  <td>{displayTime(new Date(cell.at).toISOString())}</td>
                  <td>{formatHeatCell(cell.value, metric)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
