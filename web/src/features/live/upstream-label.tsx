import { Server } from "lucide-react";
import { Tooltip } from "../../components/tooltip";

/**
 * Upstream presentation: the catalogue name is the readable label; the id
 * stays available in the tooltip for operators who need the exact row.
 */

/** Plain-text form for inline sentences where a nested span would split text. */
export function upstreamLabel(id?: string | null, name?: string | null) {
  return name != null && name !== "" ? name : (id ?? "—");
}

export function UpstreamLabel({
  id,
  name,
  className,
}: {
  id?: string | null;
  name?: string | null;
  className?: string;
}) {
  const showsName = name != null && name !== "";
  const text = (
    <span className={showsName ? className : "live-mono"}>{upstreamLabel(id, name)}</span>
  );
  return showsName && id ? <Tooltip content={id}>{text}</Tooltip> : text;
}

/** Compact identity chip for a manually bound or exact-bound upstream. */
export function UpstreamChip({
  id,
  name,
  label = "绑定的上游",
}: {
  id?: string | null;
  name?: string | null;
  label?: string;
}) {
  const content = name
    ? `${label}：${name}（${id ?? "—"}）`
    : `${label}：${upstreamLabel(id, name)}`;
  return (
    <Tooltip content={content}>
      <span className="upstream-chip">
        <Server size={12} aria-hidden="true" />
        <span className="upstream-chip-label">{upstreamLabel(id, name)}</span>
      </span>
    </Tooltip>
  );
}
