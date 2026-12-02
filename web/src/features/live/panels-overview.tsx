import { Activity } from "lucide-react";
import { type CSSProperties, type ReactNode, useState } from "react";
import { Link } from "react-router";
import {
  CartesianGrid,
  Tooltip as ChartTooltip,
  Line,
  LineChart,
  ResponsiveContainer,
  XAxis,
  YAxis,
} from "recharts";
import { Button, StatusBadge } from "../../components/primitives";
import { Tooltip } from "../../components/tooltip";
import { displayMoney, displayMs, displayNumber, displayTime } from "../overview/usage";
import { AdaptiveValue } from "./adaptive-value";
import { useLive, useLiveEngine, useLiveTopic } from "./context";
import type { ActiveRecord, LiveTimeseriesPoint } from "./contract";
import {
  type ActivityMetric,
  bucketSeries,
  cellOpacity,
  type HeatmapMetric,
  HOUR,
  MINUTE,
  maxValue,
} from "./derive";
import {
  comparisonLabel,
  comparisonTone,
  countdown,
  displayAge,
  displayBytes,
  displayPercent,
  liveStatusMeta,
  metricLabel,
  phaseMeta,
} from "./format";
import { CachedSnapshotNote, ConnectionBadge, LiveSection, TopicGate } from "./ui";

export type KpiRange = "today" | "yesterday" | "24h";

const kpiRanges: Array<{ value: KpiRange; label: string }> = [
  { value: "today", label: "今日" },
  { value: "yesterday", label: "昨日" },
  { value: "24h", label: "滚动 24 小时" },
];

function RangeButtons({
  value,
  onChange,
}: {
  value: KpiRange;
  onChange: (next: KpiRange) => void;
}) {
  return (
    <fieldset className="segmented-control range-control">
      <legend className="visually-hidden">KPI 范围</legend>
      {kpiRanges.map((range) => (
        <button
          key={range.value}
          type="button"
          aria-pressed={value === range.value}
          onClick={() => onChange(range.value)}
        >
          <span className="segmented-label">{range.label}</span>
        </button>
      ))}
    </fieldset>
  );
}

/**
 * The connection strip sits above every panel. Offline and stale detail stays
 * here rather than in a page-wide toast so the readable data stays visible.
 */
export function ConnectionBanner() {
  const state = useLive();
  const engine = useLiveEngine();
  const meta = liveStatusMeta[state.status];
  const subscriptionCount = Object.keys(state.topics).length;
  const showDetail = state.status !== "live";
  return (
    <section
      className={`live-connection live-connection-${state.status}`}
      aria-labelledby="live-conn-title"
    >
      <h2 id="live-conn-title" className="visually-hidden">
        实时连接状态
      </h2>
      <p className="visually-hidden" aria-live="polite" aria-atomic="true">
        {state.announcement}
      </p>
      <div className="live-connection-row">
        <ConnectionBadge status={state.status} />
        <span className="muted text-xs">
          {state.lastMessageAt === null
            ? "尚无消息"
            : `最后消息 ${displayAge(state.now - state.lastMessageAt)}`}
          {state.attempts > 0 ? ` · 已尝试 ${state.attempts} 次` : ""}
        </span>
        {state.status !== "live" && state.status !== "unauthorized" && (
          <Button variant="secondary" onClick={() => engine.reconnect()}>
            手动重连
          </Button>
        )}
        {state.nextRetryAt !== null && (
          <span className="muted text-xs">自动重连：{countdown(state.nextRetryAt, state.now)}</span>
        )}
      </div>
      {showDetail && (
        <div className="live-connection-detail" role="status">
          {state.status === "unauthorized" ? (
            <p>管理员会话已失效；实时通道不再自动重试，请重新登录后返回本页。</p>
          ) : (
            <p>
              {state.status === "stopped"
                ? "连续断线已超过 10 分钟，自动重连已停止。"
                : state.status === "offline"
                  ? "实时数据离线，页面显示的是最后一次快照。"
                  : state.status === "stale"
                    ? "超过 10 秒没有收到实时帧，读数可能已过期。"
                    : "实时连接中断，正在按 2 秒至 30 秒的退避重连。"}
            </p>
          )}
          <dl className="live-connection-facts">
            <div>
              <dt>断线原因</dt>
              <dd>{state.disconnectReason ?? "—"}</dd>
            </div>
            <div>
              <dt>订阅 topic</dt>
              <dd>
                {Object.keys(state.topics).join("、")}（{subscriptionCount} 个）
              </dd>
            </div>
            <div>
              <dt>resume 游标</dt>
              <dd className="live-mono">{state.resume ?? "—"}</dd>
            </div>
            <div>
              <dt>最后消息年龄</dt>
              <dd>{displayAge(state.now - (state.lastMessageAt ?? state.now))}</dd>
            </div>
            <div>
              <dt>当前结果</dt>
              <dd>{meta.label}</dd>
            </div>
          </dl>
        </div>
      )}
    </section>
  );
}

/** Compact trust strip for the primary live view; full diagnostics live on 运行态. */
export function LiveStatusStrip({ onOpenOperations }: { onOpenOperations: () => void }) {
  const state = useLive();
  const system = useLiveTopic("live.system");
  const payload = system.payload;
  return (
    <section className="surface-card live-status-strip" aria-label="实时状态">
      <div className="live-status-main">
        <ConnectionBadge status={state.status} />
        <span className="muted text-xs">
          {state.lastMessageAt === null
            ? "尚无消息"
            : `最后消息 ${displayAge(state.now - state.lastMessageAt)}`}
        </span>
        {payload ? (
          <dl className="live-status-facts">
            <div>
              <dt>最后事件</dt>
              <dd>{payload.last_event_at ? displayTime(payload.last_event_at) : "未知"}</dd>
            </div>
            <div>
              <dt>摄入</dt>
              <dd>{payload.ingest_lag_ms == null ? "未知" : displayAge(payload.ingest_lag_ms)}</dd>
            </div>
            <div>
              <dt>spool</dt>
              <dd>
                {payload.spool
                  ? payload.spool.attached === false
                    ? "未挂载"
                    : `${displayNumber(payload.spool.unacked_events)} 条 · ${displayBytes(payload.spool.bytes)}`
                  : "未知"}
              </dd>
            </div>
            <div>
              <dt>溢出</dt>
              <dd>{displayNumber(payload.active_overflow)}</dd>
            </div>
          </dl>
        ) : (
          <span className="muted text-xs">正在加载新鲜度…</span>
        )}
      </div>
      <Button variant="secondary" onClick={onOpenOperations}>
        运行态详情
      </Button>
    </section>
  );
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className={typeof value === "string" ? "tabular-nums" : undefined}>{value ?? "—"}</dd>
    </div>
  );
}

export function FreshnessSection() {
  const state = useLive();
  const system = useLiveTopic("live.system");
  const payload = system.payload;
  return (
    <LiveSection
      id="live-freshness"
      title="数据新鲜度"
      description="读数来自实时通道；缺失或不可达的实例显示未知，不沿用旧值冒充当前值。"
      controls={
        <div className="flex flex-wrap items-center gap-2">
          <CachedSnapshotNote view={system} state={state} />
          <Button variant="secondary" onClick={system.reconnect}>
            重试该区域
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <ConnectionBanner />
      </div>
      <TopicGate view={system} label="正在等待新鲜度数据">
        {payload ? (
          <div className="space-y-4">
            <dl className="live-facts">
              <Fact
                label="最后事件时间"
                value={payload.last_event_at ? displayTime(payload.last_event_at) : "未知"}
              />
              <Fact
                label="控制面摄入延迟"
                value={payload.ingest_lag_ms == null ? "未知" : displayAge(payload.ingest_lag_ms)}
              />
              <Fact
                label="spool 未确认"
                value={
                  payload.spool
                    ? payload.spool.attached === false
                      ? "未挂载"
                      : `${displayNumber(payload.spool.unacked_events)} 条 · ${displayBytes(payload.spool.bytes)}`
                    : "未知"
                }
              />
              <Fact
                label="最早未确认"
                value={
                  payload.spool?.oldest_unacked_at
                    ? `${displayTime(payload.spool.oldest_unacked_at)}（${displayAge(state.now - Date.parse(payload.spool.oldest_unacked_at))}）`
                    : "未知"
                }
              />
              <Fact
                label="SSE 最后消息"
                value={
                  payload.connection?.last_message_at
                    ? displayTime(payload.connection.last_message_at)
                    : "未知"
                }
              />
              <Fact label="跳过帧" value={displayNumber(payload.connection?.skipped)} />
              <Fact label="活跃快照溢出" value={displayNumber(payload.active_overflow)} />
              <Fact
                label="订阅 topic"
                value={`${Object.keys(state.topics).length} 个 · ${state.resume ?? "无游标"}`}
              />
            </dl>
            <div className="live-instance-list">
              {(payload.instances ?? []).length === 0 ? (
                <p className="muted">尚未收到实例心跳。</p>
              ) : (
                (payload.instances ?? []).map((instance) => (
                  <div key={instance.instance_id} className="live-instance">
                    <div className="min-w-0">
                      <p className="live-mono truncate">{instance.instance_id}</p>
                      <p className="muted text-xs">
                        {instance.state ?? "状态未知"} · 权重 {displayNumber(instance.weight)} ·
                        在途 {displayNumber(instance.inflight)}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <StatusBadge tone={instance.live_supported === false ? "warning" : "neutral"}>
                        {instance.live_supported === false ? "不支持在途快照" : "支持在途快照"}
                      </StatusBadge>
                      <span className="muted">
                        revision {displayNumber(instance.config_revision)} · 心跳{" "}
                        {instance.heartbeat_age_ms == null
                          ? "未知"
                          : displayAge(instance.heartbeat_age_ms)}
                      </span>
                    </div>
                  </div>
                ))
              )}
            </div>
            <p className="muted text-xs">
              继续排障：<Link to="/system/cores">Cores 与心跳</Link> ·{" "}
              <Link to="/requests">请求记录</Link>
            </p>
          </div>
        ) : (
          <p className="muted">尚未收到实时系统事件。</p>
        )}
      </TopicGate>
    </LiveSection>
  );
}

function Comparison({ value }: { value: number | null | undefined }) {
  return (
    <span className={`readout-compare is-${comparisonTone(value)}`}>{comparisonLabel(value)}</span>
  );
}

function Readout({
  label,
  value,
  comparison,
  hint,
}: {
  label: string;
  value: ReactNode;
  comparison?: number | null;
  hint?: ReactNode;
}) {
  return (
    <div className="readout">
      <dt>{label}</dt>
      <dd className="tabular-nums">{value}</dd>
      {comparison !== undefined && <Comparison value={comparison} />}
      {hint ? <p className="readout-hint">{hint}</p> : null}
    </div>
  );
}

function TokenComposition({ totals }: { totals: Record<string, number | null | undefined> }) {
  const rows: Array<[string, number | null | undefined]> = [
    ["缓存读", totals.cached_input_tokens],
    ["缓存写", totals.cache_write_tokens],
    ["文本输入", totals.text_input_tokens],
    ["文本输出", totals.text_output_tokens],
    ["推理", totals.reasoning_tokens],
    ["音频输入", totals.audio_input_tokens],
    ["音频输出", totals.audio_output_tokens],
    ["总 Token", totals.total_tokens],
  ];
  return (
    <div className="live-composition">
      <p className="font-medium">Token 构成</p>
      <dl>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{displayNumber(value)}</dd>
          </div>
        ))}
      </dl>
      <p className="muted text-xs">按模型构成见“模型性能”表；未知维度显示为“—”。</p>
    </div>
  );
}

export function KpiSection({
  range,
  onRange,
}: {
  range: KpiRange;
  onRange: (next: KpiRange) => void;
}) {
  const state = useLive();
  const summary = useLiveTopic("live.summary");
  const payload = summary.payload;
  const totals = payload?.totals;
  const comparisons = payload?.comparisons ?? {};
  return (
    <LiveSection
      id="live-kpi"
      title="今日 KPI"
      description="与昨日同时段、前一等长窗口或近 7 日均值比较；没有基线时显示“基线未知”，不伪造 0%。"
      controls={
        <div className="flex flex-wrap items-center gap-2">
          <RangeButtons value={range} onChange={onRange} />
          <CachedSnapshotNote view={summary} state={state} />
        </div>
      }
    >
      <TopicGate view={summary} label="正在等待 KPI 数据">
        {payload && totals ? (
          <div className="space-y-4">
            <dl className="readout-grid">
              <Readout
                label="请求数"
                value={<AdaptiveValue value={totals.requests} />}
                comparison={comparisons.requests}
              />
              <Readout
                label="成功"
                value={<AdaptiveValue value={totals.success_requests} />}
                comparison={comparisons.success_requests}
              />
              <Readout
                label="失败"
                value={<AdaptiveValue value={totals.failure_requests} />}
                comparison={comparisons.failure_requests}
              />
              <Readout
                label="成功率"
                value={displayPercent(totals.success_rate)}
                comparison={comparisons.success_rate}
              />
              <Readout
                label="总 Token"
                value={
                  <Tooltip content={<TokenComposition totals={totals} />}>
                    <span>
                      <AdaptiveValue value={totals.total_tokens} />
                    </span>
                  </Tooltip>
                }
                comparison={comparisons.total_tokens}
              />
              <Readout
                label="费用"
                value={
                  <Tooltip
                    content={
                      <div className="live-composition">
                        <p className="font-medium">成本覆盖</p>
                        <p>已知成本请求 {displayNumber(totals.cost_known_requests)}</p>
                        <p>未知成本请求 {displayNumber(totals.cost_unknown_requests)}</p>
                        <p className="muted text-xs">未知成本不折算为 0。</p>
                      </div>
                    }
                  >
                    <span>{displayMoney(totals.cost_usd)}</span>
                  </Tooltip>
                }
                comparison={comparisons.cost_usd}
                hint={`未知成本 ${displayNumber(totals.cost_unknown_requests)} 条`}
              />
              <Readout
                label="TPM（60s）"
                value={<AdaptiveValue value={payload.rates?.tpm} />}
                comparison={comparisons.tpm}
              />
              <Readout
                label="每分钟花费（60s）"
                value={displayMoney(payload.rates?.spend_per_min)}
                comparison={comparisons.spend_per_min}
              />
              <Readout
                label="在途"
                value={<AdaptiveValue value={payload.active?.inflight} />}
                comparison={comparisons.inflight}
              />
              <Readout
                label="排队"
                value={<AdaptiveValue value={payload.active?.queued} />}
                comparison={comparisons.queued}
              />
              <Readout
                label="并行会话"
                value={<AdaptiveValue value={payload.active?.parallel_conversations} />}
                comparison={comparisons.parallel_conversations}
              />
              <Readout
                label="平均 TTFT"
                value={<AdaptiveValue kind="duration" value={totals.avg_ttft_ms} />}
                comparison={comparisons.avg_ttft_ms}
              />
              <Readout
                label="P50 TTFT"
                value={<AdaptiveValue kind="duration" value={totals.p50_ttft_ms} />}
                comparison={comparisons.p50_ttft_ms}
              />
              <Readout
                label="P95 TTFT"
                value={<AdaptiveValue kind="duration" value={totals.p95_ttft_ms} />}
                comparison={comparisons.p95_ttft_ms}
              />
              <Readout
                label="P50 延迟"
                value={<AdaptiveValue kind="duration" value={totals.p50_latency_ms} />}
                comparison={comparisons.p50_latency_ms}
              />
              <Readout
                label="P95 延迟"
                value={<AdaptiveValue kind="duration" value={totals.p95_latency_ms} />}
                comparison={comparisons.p95_latency_ms}
              />
              <Readout
                label="平均尝试"
                value={<AdaptiveValue value={totals.avg_attempts} />}
                comparison={comparisons.avg_attempts}
              />
              <Readout
                label="缓存读"
                value={<AdaptiveValue value={totals.cached_input_tokens} />}
                comparison={comparisons.cached_input_tokens}
              />
              <Readout
                label="缓存写"
                value={<AdaptiveValue value={totals.cache_write_tokens} />}
                comparison={comparisons.cache_write_tokens}
              />
            </dl>
            <div className="live-token-dimensions">
              {[
                ["文本输入", totals.text_input_tokens],
                ["文本输出", totals.text_output_tokens],
                ["推理", totals.reasoning_tokens],
                ["音频输入", totals.audio_input_tokens],
                ["音频输出", totals.audio_output_tokens],
              ].map(([label, value]) => (
                <span key={String(label)} className="badge">
                  {label} <AdaptiveValue value={value as number | null | undefined} />
                </span>
              ))}
            </div>
          </div>
        ) : (
          <p className="muted">{summary.unavailable?.message ?? "尚未收到 KPI 事件。"}</p>
        )}
      </TopicGate>
    </LiveSection>
  );
}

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

function ActivityChart({
  points,
  metric,
  from,
  to,
}: {
  points: LiveTimeseriesPoint[];
  metric: ActivityMetric;
  from: number;
  to: number;
}) {
  const stride = 5 * MINUTE;
  const inWindow = points.filter((point) => {
    const at = Date.parse(point.bucket);
    return at >= from && at <= to;
  });
  const buckets = new Map<number, LiveTimeseriesPoint>();
  for (const point of inWindow) {
    const at = Math.floor(Date.parse(point.bucket) / stride) * stride;
    const current = buckets.get(at);
    buckets.set(at, {
      bucket: new Date(at).toISOString(),
      requests: (current?.requests ?? 0) + (point.requests ?? 0),
      total_tokens: (current?.total_tokens ?? 0) + (point.total_tokens ?? 0),
      cost_usd: (current?.cost_usd ?? 0) + (point.cost_usd ?? 0),
      upload_bytes: (current?.upload_bytes ?? 0) + (point.upload_bytes ?? 0),
      download_bytes: (current?.download_bytes ?? 0) + (point.download_bytes ?? 0),
    });
  }
  const filled: LiveTimeseriesPoint[] = [];
  const start = Math.floor(from / stride) * stride;
  for (let at = start; at < to; at += stride) {
    const point = buckets.get(at);
    filled.push(
      point ?? {
        bucket: new Date(at).toISOString(),
        requests: 0,
        total_tokens: 0,
        cost_usd: 0,
        upload_bytes: 0,
        download_bytes: 0,
      },
    );
  }
  if (inWindow.length === 0) return null;
  const cumulativeUpload = inWindow.reduce((sum, point) => sum + (point.upload_bytes ?? 0), 0);
  const cumulativeDownload = inWindow.reduce((sum, point) => sum + (point.download_bytes ?? 0), 0);
  const samples = filled.map((point) => ({
    ...point,
    timestamp: Date.parse(point.bucket),
    upload_rate: (point.upload_bytes ?? 0) / (stride / 1_000),
    download_rate: (point.download_bytes ?? 0) / (stride / 1_000),
  }));
  return (
    <div className="live-chart">
      <div className="h-[240px]">
        <ResponsiveContainer
          width="100%"
          height="100%"
          initialDimension={{ width: 760, height: 240 }}
        >
          <LineChart data={samples} margin={{ left: 10, right: 18, top: 12, bottom: 8 }}>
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
              width={78}
              tick={{ fontSize: 11, fill: "var(--muted)" }}
              tickFormatter={(value) =>
                metric === "cost"
                  ? displayMoney(value)
                  : metric === "network"
                    ? `${displayBytes(Number(value))}/s`
                    : displayNumber(Number(value))
              }
            />
            <ChartTooltip
              labelFormatter={(value) => displayTime(new Date(Number(value)).toISOString())}
              formatter={(value, name) => [
                metric === "cost"
                  ? displayMoney(Number(value))
                  : metric === "network"
                    ? `${displayBytes(Number(value))}/s`
                    : displayNumber(Number(value)),
                String(name),
              ]}
              contentStyle={{
                background: "var(--surface)",
                borderColor: "var(--border)",
                borderRadius: 12,
              }}
            />
            {metric === "network" ? (
              <>
                <Line
                  dataKey="upload_bytes"
                  name="上传字节"
                  stroke={metricHues.requests}
                  strokeWidth={2}
                  dot={false}
                  isAnimationActive={false}
                />
                <Line
                  dataKey="download_bytes"
                  name="下载字节"
                  stroke={metricHues.network}
                  strokeWidth={2}
                  dot={false}
                  isAnimationActive={false}
                />
              </>
            ) : (
              <Line
                dataKey={
                  metric === "cost" ? "cost_usd" : metric === "tokens" ? "total_tokens" : "requests"
                }
                name={metricLabel(metric)}
                stroke={metricHues[metric]}
                strokeWidth={2}
                dot={{ r: 2 }}
                isAnimationActive={false}
              />
            )}
          </LineChart>
        </ResponsiveContainer>
      </div>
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
  const [end, setEnd] = useState<number>(now);
  const start = end - windowMs;
  const visible = records.filter((record) => {
    const at = record.started_at ? Date.parse(record.started_at) : Number.NaN;
    return Number.isNaN(at) ? true : at >= start && at <= now;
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
    const width = Math.max(2, Math.min(100 - left, ((now - at) / windowMs) * 100));
    return { left, width };
  };
  return (
    <div className="live-timeline">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">在途时间线</h3>
        <div className="flex flex-wrap items-center gap-2">
          <fieldset className="segmented-control range-control">
            <legend className="visually-hidden">泳道</legend>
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
          </fieldset>
          <Button
            variant="secondary"
            onClick={() => setEnd((value) => Math.min(now, value + windowMs / 2))}
          >
            后移
          </Button>
          <Button variant="secondary" onClick={() => setEnd((value) => value - windowMs / 2)}>
            前移
          </Button>
          <Button variant="secondary" onClick={() => setEnd(now)}>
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
              <span className="live-lane-label" title={lane}>
                {lane}
              </span>
              <div className="live-lane-track">
                {rows.map((record) => {
                  const { left, width } = position(record);
                  const meta = record.unknown
                    ? { label: "状态未知", className: "is-unknown" }
                    : (phaseMeta[record.phase ?? "requesting"] ?? { label: "未知", className: "" });
                  return (
                    <span
                      key={record.request_id}
                      className={`live-lane-bar ${meta.className}`}
                      style={{ left: `${left}%`, width: `${width}%` }}
                      title={`${record.request_id} · ${meta.label} · ${record.ttft_ms == null ? "TTFT 未知" : `TTFT ${displayMs(record.ttft_ms)}`}`}
                    >
                      {meta.label}
                    </span>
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

function windowFor(range: KpiRange, now: number): { from: number; to: number } {
  if (range === "24h") return { from: now - 24 * HOUR, to: now };
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  if (range === "yesterday")
    return { from: midnight.getTime() - 24 * HOUR, to: midnight.getTime() };
  return { from: midnight.getTime(), to: now };
}

export function ActivitySection({
  range,
  metric,
  onMetric,
  timelineWindow,
  onTimelineWindow,
}: {
  range: KpiRange;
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
  // The series topic slides with the server clock. Prefer the KPI window the
  // server actually aggregated so client and server agree on day boundaries.
  const fallback = windowFor(range, state.now);
  const from = summary.payload?.window ? Date.parse(summary.payload.window.from) : fallback.from;
  const to = summary.payload?.window ? Date.parse(summary.payload.window.to) : fallback.to;
  const windowMs =
    timelineWindow === "5m" ? 5 * MINUTE : timelineWindow === "15m" ? 15 * MINUTE : HOUR;
  return (
    <LiveSection
      id="live-activity"
      title="活动图与在途时间线"
      description={`活动图与 KPI 范围（${kpiRanges.find((entry) => entry.value === range)?.label}）同步；时间线缩放只影响在途视图。`}
      controls={
        <div className="flex flex-wrap items-center gap-2">
          <fieldset className="segmented-control range-control">
            <legend className="visually-hidden">活动图指标</legend>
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
          </fieldset>
          <fieldset className="segmented-control range-control">
            <legend className="visually-hidden">时间线缩放</legend>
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
          </fieldset>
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
            <ActivityChart points={points} metric={metric} from={from} to={to} />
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
  const series = useLiveTopic("live.timeseries");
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
        <fieldset className="segmented-control range-control">
          <legend className="visually-hidden">热图指标</legend>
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
        </fieldset>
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
  return (
    <div>
      <h3 className="mb-2 text-sm font-semibold">{title}</h3>
      <div className="table-scroll">
        <table className="heatmap-grid">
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
                      title={label}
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
