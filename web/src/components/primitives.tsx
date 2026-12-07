import { CircleAlert, CircleCheck, TriangleAlert, X } from "lucide-react";
import {
  type ButtonHTMLAttributes,
  forwardRef,
  type InputHTMLAttributes,
  type ReactNode,
} from "react";
export const Button = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: "primary" | "secondary" | "danger";
    /** Icon-only action: no padding box, hover ring only. */
    ghost?: boolean;
    /** Icon-only control: circular 40px hit target (44px below 768px). */
    icon?: boolean;
  }
>(function Button(
  { variant = "primary", ghost = false, icon = false, className = "", type = "button", ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={`button button-${variant}${ghost ? " button-ghost" : ""}${icon ? " button-icon" : ""} ${className}`}
      {...props}
    />
  );
});
/** The one toggle control of the console: a switch, never a checkbox. */
/** The one close control: circular, icon-only, ghost. */
export const CloseButton = forwardRef<
  HTMLButtonElement,
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label"> & { label?: string }
>(function CloseButton({ label = "关闭", ...props }, ref) {
  return (
    <Button ref={ref} variant="secondary" ghost icon aria-label={label} {...props}>
      <X size={18} aria-hidden="true" />
    </Button>
  );
});

export const Switch = forwardRef<
  HTMLButtonElement,
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange" | "checked"> & {
    checked: boolean;
    onChange: (next: boolean) => void;
    label: string;
  }
>(function Switch({ checked, onChange, label, className = "", type = "button", ...props }, ref) {
  return (
    <button
      {...props}
      ref={ref}
      type={type}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`switch${checked ? " is-on" : ""} ${className}`.trim()}
      onClick={(event) => {
        props.onClick?.(event);
        onChange(!checked);
      }}
    >
      <span className="switch-thumb" aria-hidden="true" />
    </button>
  );
});
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(
  function Input({ className = "", ...props }, ref) {
    return <input ref={ref} className={`input ${className}`} {...props} />;
  },
);
export function StatusBadge({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: "success" | "warning" | "error" | "neutral";
}) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}
/** Inline form feedback that is a library surface, not one-off markup. */
export function Alert({
  title,
  tone = "error",
  children,
  actions,
}: {
  title: string;
  tone?: "error" | "warning" | "success";
  children: ReactNode;
  actions?: ReactNode;
}) {
  const Icon = tone === "success" ? CircleCheck : tone === "warning" ? TriangleAlert : CircleAlert;
  return (
    <div className={`alert alert-${tone}`} role="alert" aria-atomic="true">
      <Icon className="alert-icon" size={16} aria-hidden="true" />
      <div className="alert-content">
        <p className="alert-title">{title}</p>
        <div className="alert-body">{children}</div>
      </div>
      {actions && <div className="alert-actions">{actions}</div>}
    </div>
  );
}
export function Spinner({ label = "加载中" }: { label?: string }) {
  return (
    <span className="loading" role="status">
      <span className="spinner" aria-hidden="true" />
      {label}
    </span>
  );
}
function EmptyArtwork() {
  return (
    <svg className="empty-art" viewBox="0 0 280 170" aria-hidden="true" focusable="false">
      <rect
        x="40"
        y="20"
        width="200"
        height="112"
        rx="16"
        fill="var(--surface-raised)"
        stroke="var(--border-quiet)"
      />
      <circle cx="60" cy="38" r="3.5" fill="var(--border)" />
      <circle cx="72" cy="38" r="3.5" fill="var(--border)" opacity="0.7" />
      <line
        x1="86"
        y1="38"
        x2="140"
        y2="38"
        stroke="var(--border)"
        strokeWidth="3"
        strokeLinecap="round"
        opacity="0.6"
      />
      <line x1="60" y1="58" x2="220" y2="58" stroke="var(--border-quiet)" strokeWidth="2" />
      <line x1="60" y1="72" x2="200" y2="72" stroke="var(--border-quiet)" strokeWidth="2" />
      <line x1="60" y1="86" x2="208" y2="86" stroke="var(--border-quiet)" strokeWidth="2" />
      <path
        d="M86 96 L194 96 L206 106 L74 106 Z"
        fill="var(--surface)"
        stroke="var(--primary)"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <path
        d="M74 106 L206 106 L194 142 Q192 146 188 146 L92 146 Q88 146 86 142 Z"
        fill="var(--primary-soft)"
        stroke="var(--primary)"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <path
        d="M108 123 H172"
        stroke="var(--primary)"
        strokeWidth="2.5"
        strokeLinecap="round"
        opacity="0.55"
      />
      <circle cx="98" cy="82" r="3" fill="var(--accent)" opacity="0.7" />
      <circle cx="112" cy="70" r="2" fill="var(--accent)" opacity="0.5" />
      <circle cx="226" cy="62" r="15" fill="var(--fill)" />
      <path
        d="M226 55 V69 M219 62 H233"
        stroke="var(--on-fill)"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      <circle cx="48" cy="122" r="3" fill="var(--accent)" />
      <circle cx="58" cy="114" r="2" fill="var(--accent)" opacity="0.55" />
      <circle cx="246" cy="118" r="3" fill="var(--border)" />
      <ellipse cx="140" cy="153" rx="76" ry="6" fill="var(--border-quiet)" opacity="0.55" />
    </svg>
  );
}
export function EmptyState({
  title,
  children,
  action,
  compact = false,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  /** Smaller placeholder for drawers and embedded sections. */
  compact?: boolean;
}) {
  return (
    <div className={`empty-state${compact ? " empty-state-compact" : ""}`}>
      <EmptyArtwork />
      <h2>{title}</h2>
      {children ? <p>{children}</p> : null}
      {action}
    </div>
  );
}
export function ErrorState({
  title = "加载失败",
  message,
  onRetry,
}: {
  title?: string;
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div className="error-state" role="alert">
      <h2>{title}</h2>
      <p>{message}</p>
      {onRetry && (
        <Button variant="secondary" onClick={onRetry}>
          重试
        </Button>
      )}
    </div>
  );
}
const sectionLabels: Record<string, string> = {
  总览: "总览",
  请求: "请求",
  Upstreams: "Upstreams",
  "Downstream Keys": "Downstream Keys",
  Cores: "Cores",
  模型: "系统",
  系统设置: "系统设置",
};
export function PageTitle({ title }: { title: string }) {
  return (
    <h1 id="page-title" tabIndex={-1} className="visually-hidden">
      {title}
    </h1>
  );
}
export function PageHeader({
  title,
  description,
  actions,
  eyebrow,
  back,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
  eyebrow?: string;
  /** Rendered left of the title, hanging in the page gutter. */
  back?: ReactNode;
}) {
  return (
    <header className={back ? "page-header page-header--back" : "page-header"}>
      <div className="page-heading">
        <span className="page-eyebrow">{eyebrow ?? sectionLabels[title] ?? "系统"}</span>
        <div className="page-title-row">
          {back}
          <h1 tabIndex={-1} id="page-title">
            {title}
          </h1>
        </div>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}
