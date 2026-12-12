import { useState } from "react";
import { SegmentedSwitch } from "../../components/segmented";
import { Tooltip } from "../../components/tooltip";
import { useBusinessTimezone, zoneLabel, zoneOffsetLabel } from "../../lib/timezone";

export const customCron = "custom";

export const cronPresets: { value: string; label: string; short: string; cron: string }[] = [
  { value: "5m", label: "每 5 分钟", short: "5 分", cron: "*/5 * * * *" },
  { value: "15m", label: "每 15 分钟", short: "15 分", cron: "*/15 * * * *" },
  { value: "30m", label: "每 30 分钟", short: "30 分", cron: "*/30 * * * *" },
  { value: "hourly", label: "每小时", short: "每小时", cron: "0 * * * *" },
  { value: "6h", label: "每 6 小时", short: "6 小时", cron: "0 */6 * * *" },
  { value: "daily", label: "每天 03:00", short: "03:00", cron: "0 3 * * *" },
];

/**
 * Human label for a stored cron; unknown expressions stay visible verbatim.
 * Wall-clock presets append the effective business-zone offset when known.
 */
export function cronLabel(expression: string | null | undefined, zone?: string): string {
  const preset = cronPresets.find((item) => item.cron === expression);
  if (!preset) return expression || "未配置";
  return preset.value === "daily" && zone
    ? `${preset.label}（${zoneOffsetLabel(zone)}）`
    : preset.label;
}

/** Demo-only approximation for a cron cadence; the real API parses cron. */
export function cronApproxSeconds(expression: string | undefined): number {
  const match: Record<string, number> = {
    "*/5 * * * *": 300,
    "*/10 * * * *": 600,
    "*/15 * * * *": 900,
    "*/30 * * * *": 1800,
    "0 * * * *": 3600,
    "0 */6 * * *": 21600,
    "0 3 * * *": 86400,
  };
  return match[expression ?? ""] ?? 3600;
}

/**
 * One friendly schedule control shared by the subscription editor and the
 * task frequency drawer. Presets cover common administrator choices; the cron
 * input remains the canonical value sent to the API.
 */
export function ScheduleControl({
  value,
  onChange,
  disabled = false,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const preset = cronPresets.find((item) => item.cron === value);
  const [mode, setMode] = useState(preset?.value ?? customCron);
  const { zone } = useBusinessTimezone();
  return (
    <div className="flex flex-col gap-2">
      <SegmentedSwitch label="执行频率预设" className="segmented-switch schedule-presets">
        {cronPresets.map((item) => (
          <Tooltip key={item.value} content={item.label} side="top">
            <button
              type="button"
              aria-label={item.label}
              aria-pressed={mode === item.value}
              // Keep the preset focusable while disabled so the console
              // Tooltip can explain it; the click handler is a no-op then.
              aria-disabled={disabled || undefined}
              onClick={(event) => {
                if (disabled) {
                  event.preventDefault();
                  return;
                }
                setMode(item.value);
                onChange(item.cron);
              }}
            >
              {item.short}
            </button>
          </Tooltip>
        ))}
        <button
          type="button"
          aria-pressed={mode === customCron}
          onClick={() => setMode(customCron)}
          disabled={disabled}
        >
          自定义
        </button>
      </SegmentedSwitch>
      {mode === customCron && (
        <input
          className="input rounded-xl font-mono"
          aria-label="自定义 cron 表达式"
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          placeholder="*/5 * * * *"
          spellCheck={false}
        />
      )}
      <div className="flex items-baseline justify-between gap-3">
        <span className="muted text-xs">{cronLabel(value, zone)}</span>
        <code className="muted font-mono text-[11px]">{value}</code>
      </div>
      <small className="muted">按 {zoneLabel(zone)} 执行；订阅页与计划任务页共享同一频率。</small>
    </div>
  );
}
