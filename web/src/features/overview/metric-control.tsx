import type { CSSProperties } from "react";
import { SegmentedSwitch } from "../../components/segmented";
import { type Metric, metricColor, metricKeys, metrics } from "./metrics";

export function MetricControl({
  metric,
  onChange,
}: {
  metric: Metric;
  onChange: (metric: Metric) => void;
}) {
  return (
    <SegmentedSwitch label="趋势指标" className="segmented-switch">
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
    </SegmentedSwitch>
  );
}
