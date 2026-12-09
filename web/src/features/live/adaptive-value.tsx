import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Tooltip } from "../../components/tooltip";

/**
 * Compact magnitude formatting shared by the live readouts. The full value is
 * always kept for the tooltip, so a shortened display never loses data.
 */
const numberUnits = [
  { divisor: 1e12, suffix: "T" },
  { divisor: 1e9, suffix: "B" },
  { divisor: 1e6, suffix: "M" },
  { divisor: 1e3, suffix: "K" },
] as const;

function localeNumber(value: number, localeTag: string, maximumFractionDigits: number) {
  return new Intl.NumberFormat(localeTag, {
    minimumFractionDigits: 0,
    maximumFractionDigits,
  }).format(value);
}

function fractionDigitsFor(scaled: number) {
  const abs = Math.abs(scaled);
  if (abs < 10) return 2;
  if (abs < 100) return 1;
  return 0;
}

function numberUnit(value: number) {
  const abs = Math.abs(value);
  return numberUnits.find((unit) => abs >= unit.divisor) ?? null;
}

export function compactNumber(value: number | null | undefined, localeTag = "zh-CN"): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const unit = numberUnit(value);
  if (!unit) return localeNumber(value, localeTag, 2);
  const scaled = value / unit.divisor;
  return `${localeNumber(scaled, "en-US", fractionDigitsFor(scaled))}${unit.suffix}`;
}

function durationUnit(valueMs: number) {
  const abs = Math.abs(valueMs);
  if (abs < 1_000) return { divisor: 1, suffix: "ms", digits: 1 };
  if (abs < 60_000) return { divisor: 1_000, suffix: "s", digits: 2 };
  if (abs < 3_600_000) return { divisor: 60_000, suffix: "min", digits: 1 };
  return { divisor: 3_600_000, suffix: "h", digits: 1 };
}

export function compactDuration(valueMs: number | null | undefined, localeTag = "zh-CN"): string {
  if (valueMs == null || !Number.isFinite(valueMs)) return "—";
  const unit = durationUnit(valueMs);
  return `${localeNumber(valueMs / unit.divisor, localeTag, unit.digits)} ${unit.suffix}`;
}

export interface AdaptiveSpec {
  key: string;
  candidates: string[];
  preferred: number;
  full: string;
}

/** Full display, then progressively shorter compact forms. */
export function numberSpec(value: number | null | undefined, localeTag = "zh-CN"): AdaptiveSpec {
  if (value == null || !Number.isFinite(value)) {
    return { key: "empty", candidates: ["—"], preferred: 0, full: "—" };
  }
  const full = localeNumber(value, localeTag, 2);
  const unit = numberUnit(value);
  const compact: string[] = [];
  if (unit) {
    const scaled = value / unit.divisor;
    for (let digits = fractionDigitsFor(scaled); digits >= 0; digits -= 1) {
      compact.push(`${localeNumber(scaled, "en-US", digits)}${unit.suffix}`);
    }
    // A value just below the next unit (999.9K) reads better rounded up.
    const unitIndex = numberUnits.indexOf(unit);
    const next = numberUnits[unitIndex - 1];
    if (next && Math.abs(value / next.divisor) >= 0.995) {
      compact.push(`${localeNumber(value / next.divisor, "en-US", 1)}${next.suffix}`);
    }
  }
  const candidates = [...new Set([full, ...compact])];
  // Two or more grouping separators (>= 1e6) read poorly in a KPI tile; the
  // reference dashboard prefers the compact form there. Smaller values keep
  // their grouped form unless the container is too narrow.
  const preferred = Math.abs(value) >= 1e6 && compact.length > 0 ? 1 : 0;
  return { key: `${value}`, candidates, preferred, full };
}

export function durationSpec(
  valueMs: number | null | undefined,
  localeTag = "zh-CN",
): AdaptiveSpec {
  if (valueMs == null || !Number.isFinite(valueMs)) {
    return { key: "empty", candidates: ["—"], preferred: 0, full: "—" };
  }
  const unit = durationUnit(valueMs);
  const scaled = valueMs / unit.divisor;
  const candidates: string[] = [];
  for (let digits = unit.digits; digits >= 0; digits -= 1) {
    candidates.push(`${localeNumber(scaled, localeTag, digits)} ${unit.suffix}`);
  }
  const full = `${localeNumber(valueMs, localeTag, 2)} ms`;
  return { key: `${valueMs}`, candidates: [...new Set(candidates)], preferred: 0, full };
}

/**
 * Renders the value at the most precise form that fits its column, never going
 * below the preferred compact form. The tooltip carries the full precision;
 * callers that own the hover surface pass `tooltip={false}`.
 *
 * Width is measured with the canvas text API so no hidden DOM copies leak into
 * the accessibility tree or the rendered text.
 */
export function AdaptiveValue({
  value,
  kind = "number",
  className,
  title,
  tooltip = true,
}: {
  value: number | null | undefined;
  kind?: "number" | "duration";
  className?: string;
  title?: string;
  tooltip?: boolean;
}) {
  const spec = useMemo(
    () => (kind === "duration" ? durationSpec(value) : numberSpec(value)),
    [kind, value],
  );
  const [index, setIndex] = useState(spec.preferred);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: spec.key is the serialized value identity.
  useLayoutEffect(() => {
    setIndex(spec.preferred);
  }, [spec.key, spec.preferred]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    // jsdom has no canvas implementation; skipping keeps tests quiet and the
    // jsdom reports a 2D context as "not implemented" on access; skipping
    // keeps tests quiet and the value stays at its preferred precision there.
    if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return;
    const container = root.closest("dd") ?? root.parentElement;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return;
    const evaluate = () => {
      const available = container?.clientWidth ?? 0;
      if (available <= 0) return;
      const style = window.getComputedStyle(root);
      context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily || "sans-serif"}`;
      let next = spec.candidates.length - 1;
      for (let i = spec.preferred; i < spec.candidates.length; i += 1) {
        const width = context.measureText(spec.candidates[i]).width;
        if (width <= available) {
          next = i;
          break;
        }
      }
      setIndex((current) => (current === next ? current : next));
    };
    evaluate();
    const frame = window.requestAnimationFrame(evaluate);
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => evaluate());
    if (observer && container) observer.observe(container);
    window.addEventListener("resize", evaluate);
    return () => {
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("resize", evaluate);
    };
  }, [spec]);
  const text = (
    <span ref={rootRef} className={`adaptive-value${className ? ` ${className}` : ""}`}>
      {spec.candidates[index] ?? spec.candidates[0]}
    </span>
  );
  return tooltip ? <Tooltip content={title ?? spec.full}>{text}</Tooltip> : text;
}
