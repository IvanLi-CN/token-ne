import { useEffect, useState } from "react";
import { Button, Input } from "../../components/primitives";
import { SegmentedSwitch } from "../../components/segmented";
import { Tooltip } from "../../components/tooltip";

export const presets = [
  "今天",
  "昨天",
  "近 24 小时",
  "近 7 天",
  "近 30 天",
  "近 90 天",
  "近 1 年",
  "全部历史",
  "自定义",
] as const;
export type Preset = (typeof presets)[number];
export type Window = { from: string; to: string };
export type TimeRange = { preset: Exclude<Preset, "自定义"> } | ({ preset: "自定义" } & Window);
const day = 86_400_000;

/** Rolling presets measure back from now; `全部历史` sends exactly the backend's 1825-day maximum. */
const rollingDays = {
  "近 24 小时": 1,
  "近 7 天": 7,
  "近 30 天": 30,
  "近 90 天": 90,
  "近 1 年": 365,
  全部历史: 1825,
} as const;

export function rangeWindow(range: TimeRange, now = new Date()): Window {
  if (range.preset === "自定义") return { from: range.from, to: range.to };
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (range.preset === "昨天") {
    return {
      from: new Date(
        midnight.getFullYear(),
        midnight.getMonth(),
        midnight.getDate() - 1,
      ).toISOString(),
      to: midnight.toISOString(),
    };
  }
  if (range.preset === "今天") return { from: midnight.toISOString(), to: now.toISOString() };
  const from = new Date(+now - day * rollingDays[range.preset]);
  return { from: from.toISOString(), to: now.toISOString() };
}

const presetSlugs: Record<Preset, string> = {
  今天: "today",
  昨天: "yesterday",
  "近 24 小时": "24h",
  "近 7 天": "7d",
  "近 30 天": "30d",
  "近 90 天": "90d",
  "近 1 年": "1y",
  全部历史: "all",
  自定义: "custom",
};

/** Read the historical range from the URL, falling back to the page default. */
export function timeRangeFromParams(params: URLSearchParams, fallback: TimeRange): TimeRange {
  const raw = params.get("range");
  if (!raw) return fallback;
  const preset = presets.find((value) => presetSlugs[value] === raw || value === raw);
  if (!preset) return fallback;
  if (preset !== "自定义") return { preset };
  const from = params.get("from");
  const to = params.get("to");
  if (!from || !to || !(Date.parse(from) < Date.parse(to))) return fallback;
  return { preset, from, to };
}

/** Apply a range to an existing query string without dropping unrelated params. */
export function applyTimeRange(current: URLSearchParams, range: TimeRange): URLSearchParams {
  const params = new URLSearchParams(current);
  params.set("range", presetSlugs[range.preset]);
  if (range.preset === "自定义") {
    params.set("from", range.from);
    params.set("to", range.to);
  } else {
    params.delete("from");
    params.delete("to");
  }
  return params;
}

export function RangeControl({
  range,
  onChange,
}: {
  range: TimeRange;
  onChange: (range: TimeRange) => void;
}) {
  const [custom, setCustom] = useState(range.preset === "自定义");
  const [error, setError] = useState("");
  useEffect(() => {
    setCustom(range.preset === "自定义");
  }, [range.preset]);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <SegmentedSwitch label="时间范围" className="segmented-switch flex-wrap self-start">
        {presets.map((preset) => (
          <Tooltip key={preset} content={preset}>
            <button
              type="button"
              aria-pressed={custom ? preset === "自定义" : range.preset === preset}
              onClick={() => {
                setCustom(preset === "自定义");
                setError("");
                if (preset !== "自定义") onChange({ preset });
              }}
            >
              <span className="segmented-label">{preset}</span>
            </button>
          </Tooltip>
        ))}
      </SegmentedSwitch>
      {custom && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            const from = new Date(String(form.get("from")));
            const to = new Date(String(form.get("to")));
            if (!(+from < +to && +to <= Date.now() && +to - +from <= 1825 * day)) {
              setError("请选择过去 1825 天以内的有效时段，结束时间不得晚于现在。");
              return;
            }
            setError("");
            onChange({ preset: "自定义", from: from.toISOString(), to: to.toISOString() });
          }}
        >
          <label className="grid gap-1 text-xs" htmlFor="range-from">
            开始时间
            <Input id="range-from" name="from" type="datetime-local" required />
          </label>
          <label className="grid gap-1 text-xs" htmlFor="range-to">
            结束时间
            <Input id="range-to" name="to" type="datetime-local" required />
          </label>
          <Button type="submit" variant="secondary">
            应用时间
          </Button>
          {error && (
            <p role="alert" className="field-error basis-full">
              {error}
            </p>
          )}
        </form>
      )}
    </div>
  );
}
