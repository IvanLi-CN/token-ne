import type { UsageTotals } from "../overview/usage";
import { displayNumber } from "../overview/usage";
import { cacheHitRate, formatRate, tokenComposition } from "./derive";

/**
 * Token composition as a stacked bar plus a table. A per-bucket stacked area
 * chart was rejected: sparse windows make an area read as a trend that the
 * data does not support.
 */
export function TokenComposition({ totals }: { totals: UsageTotals }) {
  const rows = tokenComposition(totals);
  const total = totals.total_tokens ?? 0;
  const cache = cacheHitRate(totals);
  return (
    <div className="space-y-5 px-6 pb-6">
      <div className="flex flex-wrap items-baseline gap-x-8 gap-y-2">
        <div>
          <span className="muted text-xs">Token 总量</span>
          <p className="mt-1 text-2xl leading-none tabular-nums">{displayNumber(total)}</p>
        </div>
        <div>
          <span className="muted text-xs">缓存命中率</span>
          <p className="mt-1 text-2xl leading-none tabular-nums text-[var(--primary)]">
            {formatRate(cache)}
          </p>
        </div>
        {totals.text_input_tokens != null || totals.text_output_tokens != null ? (
          <p className="muted text-xs tabular-nums">
            文本输入 {displayNumber(totals.text_input_tokens)} · 文本输出{" "}
            {displayNumber(totals.text_output_tokens)}
          </p>
        ) : null}
      </div>
      {total > 0 ? (
        <div
          className="flex h-3 overflow-hidden rounded-full border border-[var(--border-quiet)]"
          role="img"
          aria-label={rows
            .filter((row) => row.share)
            .map((row) => `${row.label} ${formatRate(row.share)}`)
            .join("，")}
        >
          {rows.map((row, index) =>
            row.share ? (
              <span
                key={row.key}
                style={{
                  width: `${row.share * 100}%`,
                  background: `color-mix(in srgb, var(--primary) ${
                    92 - index * 14
                  }%, var(--surface-raised))`,
                }}
              />
            ) : null,
          )}
        </div>
      ) : null}
      <div className="table-scroll">
        <table>
          <caption>Token 构成</caption>
          <thead>
            <tr>
              <th scope="col">构成</th>
              <th scope="col">Token</th>
              <th scope="col">占比</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key}>
                <td>{row.label}</td>
                <td className="tabular-nums">{displayNumber(row.tokens)}</td>
                <td className="tabular-nums">{formatRate(row.share)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted text-xs">
        推理 token 计在输出 token 内，各项占比均以总 token 为分母，合计可能超过 100%。
      </p>
    </div>
  );
}
