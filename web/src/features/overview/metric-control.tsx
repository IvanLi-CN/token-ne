import type { CSSProperties } from "react";
import { type Metric, metricColor, metricKeys, metrics } from "./metrics";

export function MetricControl({
  metric,
  onChange,
}: {
  metric: Metric;
  onChange: (metric: Metric) => void;
}) {
  return (
    <fieldset className="segmented-control range-control">
      <legend className="visually-hidden">趋势指标</legend>
      {metricKeys.map((key) => (
        <button
          type="button"
          key={key}
          aria-pressed={metric === key}
          style={{ "--metric-hue": metricColor[key] } as CSSProperties}
          onClick={() => onChange(key)}
        >
          <span
            className="series-dot"
            style={{ background: metricColor[key] }}
            aria-hidden="true"
          />
          {metrics[key]}
        </button>
      ))}
    </fieldset>
  );
}
