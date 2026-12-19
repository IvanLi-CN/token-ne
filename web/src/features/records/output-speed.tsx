/**
 * Output speed uses Response time: the interval from the first token to the
 * terminal, measured only on the request's final attempt. It is
 * `duration_ms - ttft_ms`; total duration is never a substitute, so a missing
 * TTFT (non-streaming or unobserved) or a non-positive window reads as unknown.
 */
export function outputSpeedValue(
  outputTokens?: number | null,
  durationMs?: number | null,
  ttftMs?: number | null,
): string | null {
  if (outputTokens == null || durationMs == null || ttftMs == null) return null;
  const responseMs = durationMs - ttftMs;
  if (responseMs <= 0) return null;
  return (outputTokens / (responseMs / 1000)).toFixed(1);
}

export function outputSpeedLabel(
  outputTokens?: number | null,
  durationMs?: number | null,
  ttftMs?: number | null,
): string {
  const value = outputSpeedValue(outputTokens, durationMs, ttftMs);
  return value === null ? "—" : `${value} tok/s`;
}

/** Renders the unit quieter and smaller so the number keeps the cell's width. */
export function OutputSpeed({
  outputTokens,
  durationMs,
  ttftMs,
}: {
  outputTokens?: number | null;
  durationMs?: number | null;
  ttftMs?: number | null;
}) {
  const value = outputSpeedValue(outputTokens, durationMs, ttftMs);
  return value === null ? (
    "—"
  ) : (
    <span className="tabular-nums">
      {value}
      <span className="text-[0.75em] font-normal text-muted"> tok/s</span>
    </span>
  );
}
