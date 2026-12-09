import { useEffect, useState } from "react";

/** Hard-coded k-token ladder: 10k steps to 100k, then 20k/50k/100k. */
const ladderK = [
  10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 120, 140, 160, 180, 200, 250, 300, 350, 400, 450, 500,
  600, 700, 800, 900, 1000,
] as const;

const MIN_K = ladderK[0];
const MAX_K = 10_000;

function nearestIndex(valueK: number): number {
  let best = 0;
  let distance = Number.POSITIVE_INFINITY;
  ladderK.forEach((candidate, index) => {
    const next = Math.abs(candidate - valueK);
    if (next < distance) {
      best = index;
      distance = next;
    }
  });
  return best;
}

/**
 * One token threshold: an index-based ladder slider plus a manual k-token
 * input. Values above the 1000k slider ceiling keep the slider at the end but
 * are saved exactly.
 */
export function TokenThresholdSlider({
  id,
  label,
  hint,
  value,
  onChange,
  disabled = false,
}: {
  id: string;
  label: string;
  hint: string;
  value: number;
  onChange: (value: number) => void;
  disabled?: boolean;
}) {
  const valueK = Math.round(value / 1000);
  const [text, setText] = useState(String(valueK));
  useEffect(() => {
    setText(String(Math.round(value / 1000)));
  }, [value]);
  const index = nearestIndex(valueK);
  const commitText = () => {
    const parsed = Number.parseInt(text, 10);
    if (!Number.isFinite(parsed)) {
      setText(String(valueK));
      return;
    }
    const clamped = Math.min(MAX_K, Math.max(MIN_K, parsed));
    setText(String(clamped));
    onChange(clamped * 1000);
  };
  return (
    <div className="field">
      <label htmlFor={`${id}-range`} className="text-[13px] font-medium">
        {label}
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <input
          id={`${id}-range`}
          type="range"
          min={0}
          max={ladderK.length - 1}
          step={1}
          value={index}
          disabled={disabled}
          aria-label={label}
          aria-valuetext={`${valueK}k tokens`}
          className="min-w-40 flex-1 accent-[var(--accent)]"
          onChange={(event) => {
            const next = ladderK[Number(event.target.value)] ?? MIN_K;
            setText(String(next));
            onChange(next * 1000);
          }}
        />
        <span className="flex items-center gap-1">
          <input
            id={id}
            type="number"
            min={MIN_K}
            max={MAX_K}
            step={1}
            value={text}
            disabled={disabled}
            aria-label={`${label}（k tokens）`}
            className="input w-24 rounded-xl tabular-nums"
            onChange={(event) => {
              setText(event.target.value);
              const parsed = Number.parseInt(event.target.value, 10);
              if (Number.isFinite(parsed) && parsed >= MIN_K && parsed <= MAX_K) {
                onChange(parsed * 1000);
              }
            }}
            onBlur={commitText}
          />
          <span className="muted text-xs">k</span>
        </span>
      </div>
      <small className="muted">{hint}</small>
      <small className="muted text-xs">
        当前 {valueK.toLocaleString()}k tokens（{value.toLocaleString()}）；滑块上限
        1000k，可手动输入至 10,000k。
      </small>
    </div>
  );
}
