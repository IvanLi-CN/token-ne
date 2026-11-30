import type { ReactNode } from "react";
import { EmptyState } from "../../components/primitives";
import type { Overview } from "../overview/usage";
import { displayMoney, displayNumber } from "../overview/usage";
import { cacheHitRate, changeRate, costCoverage, formatChange, formatRate } from "./derive";

function Metric({
  label,
  value,
  change,
  note,
}: {
  label: string;
  value: string;
  change: number | null;
  note?: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <dt className="muted text-xs">{label}</dt>
      <dd className="mt-2 text-2xl leading-none tabular-nums">{value}</dd>
      <dd className="muted mt-2 text-xs tabular-nums">
        较上一等长区间 <span className="text-[var(--fg)]">{formatChange(change)}</span>
      </dd>
      {note ? <dd className="mt-2 text-xs">{note}</dd> : null}
    </div>
  );
}

export function SummaryMetrics({
  totals,
  baseline,
}: {
  totals: Overview;
  /** Previous equal-length window; `undefined` while it is still loading. */
  baseline?: Overview;
}) {
  const unknown = totals.cost_unknown_requests ?? 0;
  const cache = cacheHitRate(totals);
  return (
    <dl className="grid gap-6 border-t border-[var(--border-quiet)] px-6 py-6 sm:grid-cols-2 xl:grid-cols-5">
      <Metric
        label="请求数"
        value={displayNumber(totals.requests)}
        change={changeRate(totals.requests, baseline?.requests)}
      />
      <Metric
        label="Token 总量"
        value={displayNumber(totals.total_tokens)}
        change={changeRate(totals.total_tokens, baseline?.total_tokens)}
      />
      <Metric
        label="费用"
        value={displayMoney(totals.cost_usd)}
        change={changeRate(totals.cost_usd, baseline?.cost_usd)}
        note={
          <div className="mt-2 space-y-1 text-xs tabular-nums">
            <p className="muted">成本覆盖 {formatRate(costCoverage(totals))}</p>
            {unknown > 0 && (
              <p className="text-[var(--warning)]">
                另有 {displayNumber(unknown)} 条成本未知，总额为下界
              </p>
            )}
          </div>
        }
      />
      <Metric
        label="成功率"
        value={formatRate(totals.success_rate)}
        change={changeRate(totals.success_rate, baseline?.success_rate)}
      />
      <Metric
        label="缓存命中率"
        value={formatRate(cache)}
        change={changeRate(cache, baseline ? cacheHitRate(baseline) : null)}
      />
    </dl>
  );
}

export function EmptyRange({ action }: { action?: ReactNode }) {
  return (
    <EmptyState title="该区间没有请求" action={action}>
      当前时间范围与来源过滤下没有任何用量记录。可切换到最近有数据的区间。
    </EmptyState>
  );
}
