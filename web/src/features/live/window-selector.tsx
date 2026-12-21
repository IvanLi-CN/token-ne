import { SegmentedSwitch } from "../../components/segmented";

export type LiveWindow = "5m" | "1h" | "24h" | "48h" | "1w" | "all";

export const liveWindowOptions: Array<{ value: LiveWindow; label: string }> = [
  { value: "5m", label: "5m" },
  { value: "1h", label: "1h" },
  { value: "24h", label: "24h" },
  { value: "48h", label: "48h" },
  { value: "1w", label: "1w" },
  { value: "all", label: "All" },
];

export function liveWindowLabel(value: string | null | undefined): string {
  return liveWindowOptions.find((option) => option.value === value)?.label ?? "—";
}

export function readLiveWindow(
  params: URLSearchParams,
  key: string,
  fallback: LiveWindow,
): LiveWindow {
  const raw = params.get(key);
  return liveWindowOptions.find((option) => option.value === raw)?.value ?? fallback;
}

export function WindowSelector({
  value,
  onChange,
  label = "统计窗口",
}: {
  value: LiveWindow;
  onChange: (next: LiveWindow) => void;
  label?: string;
}) {
  return (
    <SegmentedSwitch label={label} className="segmented-switch">
      {liveWindowOptions.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </SegmentedSwitch>
  );
}
