import type { Overview } from "../overview/usage";
import { displayNumber } from "../overview/usage";
import { formatRate } from "./derive";

/** No aggregate endpoint exposes outcome detail, so only the two counts the API
 * actually returns are shown. */
export function QualityPanel({ totals }: { totals: Overview }) {
  const success = totals.success_requests ?? 0;
  const failure = totals.failure_requests ?? 0;
  const samples = [
    { key: "success", label: "成功", value: success, tone: "var(--success)" },
    { key: "failure", label: "失败", value: failure, tone: "var(--error)" },
  ];
  const sum = success + failure;
  return (
    <div className="grid gap-6 px-6 pb-6 sm:grid-cols-3">
      <div className="min-w-0">
        <span className="muted text-xs">成功率</span>
        <p className="mt-2 text-3xl leading-none tabular-nums">{formatRate(totals.success_rate)}</p>
      </div>
      {samples.map((sample) => (
        <div key={sample.key} className="min-w-0">
          <span className="muted text-xs">{sample.label}数</span>
          <p className="mt-2 text-3xl leading-none tabular-nums">{displayNumber(sample.value)}</p>
          <div className="mt-3 h-2 overflow-hidden rounded-full bg-[var(--border-quiet)]">
            <div
              className="h-full"
              style={{
                width: `${sum === 0 ? 0 : (sample.value / sum) * 100}%`,
                background: sample.tone,
              }}
            />
          </div>
        </div>
      ))}
      <p className="muted text-xs tabular-nums sm:col-span-3">
        共 {displayNumber(totals.requests)} 条请求，成功与失败之和为 {displayNumber(sum)}
        。接口不提供 outcome 细分。
      </p>
    </div>
  );
}
