import type { FieldsetHTMLAttributes, ReactNode } from "react";

export function SegmentedControl({
  label,
  value,
  options,
  onChange,
  disabled,
  className = "",
}: {
  label: string;
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <fieldset
      className={`segmented-control range-control w-fit max-w-full ${className}`}
      aria-label={label}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          disabled={disabled}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </fieldset>
  );
}

export function SegmentedField({
  label,
  hint,
  children,
}: {
  label: string;
  hint: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="field">
      <span className="text-[13px] font-medium">{label}</span>
      {children}
      <small className="muted">{hint}</small>
    </div>
  );
}

/**
 * A switch that renders as one continuous tab strip: an inline fieldset that
 * only grows to its options, so a column parent (`.live-page`,
 * `.panel-controls`) cannot stretch it into a full-width bar.
 */
export function SegmentedSwitch({
  label,
  className = "",
  children,
  ...rest
}: {
  label: string;
  className?: string;
  children: ReactNode;
} & Omit<FieldsetHTMLAttributes<HTMLFieldSetElement>, "className" | "aria-label">) {
  return (
    <fieldset
      {...rest}
      aria-label={label}
      className={`segmented-control range-control segmented-switch ${className}`.trim()}
    >
      {children}
    </fieldset>
  );
}
