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
  return (
    <span className={showsName ? className : "live-mono"} title={showsName && id ? id : undefined}>
      {upstreamLabel(id, name)}
    </span>
  );
}
