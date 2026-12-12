import type { ReactNode } from "react";
import { SegmentedSwitch } from "../../components/segmented";
import { Tooltip } from "../../components/tooltip";
import { zoneLabel } from "../../lib/timezone";
import { displayMoney, displayNumber } from "../overview/usage";
import { AdaptiveValue } from "./adaptive-value";
import { useLive, useLiveTopic } from "./context";
import { HOUR } from "./derive";
import { comparisonLabel, comparisonTone, displayPercent } from "./format";
import { CachedSnapshotNote, LiveSection, TopicGate } from "./ui";

export type KpiRange = "today" | "yesterday" | "24h";

export const kpiRanges: Array<{ value: KpiRange; label: string }> = [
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
    <SegmentedSwitch label="KPI 范围" className="segmented-switch">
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
    </SegmentedSwitch>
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
      description={
        payload?.timezone
          ? `KPI 日界按 ${zoneLabel(payload.timezone)} 切分；与昨日同时段、前一等长窗口或近 7 日均值比较；没有基线时显示“基线未知”，不伪造 0%。`
          : "与昨日同时段、前一等长窗口或近 7 日均值比较；没有基线时显示“基线未知”，不伪造 0%。"
      }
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
                      <AdaptiveValue value={totals.total_tokens} tooltip={false} />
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
                hint="含活跃快照溢出"
              />
              <Readout
                label="排队"
                value={<AdaptiveValue value={payload.active?.queued} />}
                comparison={comparisons.queued}
                hint="尚未发出首次上游尝试的请求"
              />
              <Readout
                label="并行会话"
                value={<AdaptiveValue value={payload.active?.parallel_conversations} />}
                comparison={comparisons.parallel_conversations}
                hint="有在途请求的实时会话数"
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

export function windowFor(range: KpiRange, now: number): { from: number; to: number } {
  if (range === "24h") return { from: now - 24 * HOUR, to: now };
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  if (range === "yesterday")
    return { from: midnight.getTime() - 24 * HOUR, to: midnight.getTime() };
  return { from: midnight.getTime(), to: now };
}
