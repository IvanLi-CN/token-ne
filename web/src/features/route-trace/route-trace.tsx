import type { ReactNode } from "react";
import { Button, StatusBadge } from "../../components/primitives";
import { displayMs, displayTime } from "../overview/usage";
import { type AttemptFact, outcomeLabel, outcomeTone, type RequestDetail } from "../requests/api";
import type { RouteTraceRequest } from "./api";

function attemptTone(attempt: AttemptFact): "success" | "warning" | "error" | "neutral" {
  if (attempt.terminal && !attempt.error_class) return "success";
  if (attempt.error_class) return "error";
  if (attempt.retry) return "warning";
  return "neutral";
}

function attemptStatus(attempt: AttemptFact) {
  if (attempt.http_status != null) return String(attempt.http_status);
  if (attempt.error_class) return attempt.error_class;
  return "—";
}

function egressText(mode: AttemptFact["egress_mode"]) {
  if (mode === "proxy") return "代理";
  if (mode === "direct") return "直连";
  return "—";
}

/** A request detail row is a single recorded trace. */
export function traceFromDetail(row: RequestDetail): RouteTraceRequest {
  return {
    request_id: row.request_id,
    occurred_at: row.occurred_at,
    requested_model: row.requested_model,
    resolved_model: row.resolved_model,
    outcome: row.outcome,
    upstream_id: row.upstream_id,
    upstream_name: row.upstream_name,
    trace_source: "recorded",
    attempts: row.attempts ?? [],
    route_trace: row.route_trace ?? null,
  };
}

function upstreamRelation(trace: RouteTraceRequest, focusUpstreamId: string) {
  const terminal =
    trace.attempts.find((attempt) => attempt.terminal) ?? trace.attempts[trace.attempts.length - 1];
  const here = trace.attempts.filter((attempt) => attempt.upstream_id === focusUpstreamId).length;
  if (terminal?.upstream_id === focusUpstreamId)
    return here === trace.attempts.length ? "终态在此" : "转入";
  return here > 0 ? "转出" : "";
}

/**
 * The vertical attempt trace: each row is one upstream send, in order. A retry
 * keeps its own row, so the reason the request left the previous upstream stays
 * attached to that upstream instead of being flattened into the terminal one.
 */
export function RouteTraceList({
  traces,
  onOpenRequest,
  terminalContent,
  compact = false,
  focusUpstreamId,
}: {
  traces: RouteTraceRequest[];
  onOpenRequest?: (requestId: string) => void;
  terminalContent?: ReactNode;
  compact?: boolean;
  focusUpstreamId?: string;
}) {
  if (traces.length === 0) {
    return <p className="muted">没有记录到路由轨迹。</p>;
  }
  const multi = traces.length > 1 && !compact;
  return (
    <div className="route-trace-surface">
      <ol
        className={`route-trace-list${compact ? " route-trace-compact" : ""}${
          multi ? " route-trace-multi" : ""
        }`}
      >
        {traces.map((trace) => (
          <li
            key={trace.request_id}
            className="route-trace-request"
            title={
              trace.route_trace
                ? `候选 ${trace.route_trace.candidates.length} · 排除 ${
                    trace.route_trace.excluded
                      .map((entry) => `${entry.upstream_model}:${entry.reason}`)
                      .join("、") || "0"
                  }`
                : undefined
            }
          >
            <header className="route-trace-request-head">
              <span className="muted text-xs">{displayTime(trace.occurred_at)}</span>
              <b>{trace.resolved_model ?? trace.requested_model ?? "未知模型"}</b>
              <StatusBadge tone={outcomeTone(trace.outcome)}>
                {outcomeLabel(trace.outcome)}
              </StatusBadge>
              {focusUpstreamId ? (
                <span className="muted text-xs">
                  经过{" "}
                  {
                    trace.attempts.filter((attempt) => attempt.upstream_id === focusUpstreamId)
                      .length
                  }{" "}
                  次 · 共 {trace.attempts.length} 次
                  {` · ${upstreamRelation(trace, focusUpstreamId)}`}
                </span>
              ) : (
                <span className="muted text-xs">{trace.attempts.length} 次尝试</span>
              )}
              {trace.trace_source === "recomputed" ? (
                <StatusBadge tone="warning">重算</StatusBadge>
              ) : null}
              {trace.trace_source === "missing" ? (
                <StatusBadge tone="neutral">未记录</StatusBadge>
              ) : null}
              {onOpenRequest ? (
                <Button variant="secondary" onClick={() => onOpenRequest(trace.request_id)}>
                  查看请求
                </Button>
              ) : null}
            </header>
            {!compact && trace.route_trace ? (
              <div className="route-trace-candidates">
                <span className="muted text-xs">决策时候选</span>
                {trace.route_trace.candidates.map((candidate) => (
                  <span
                    key={`${candidate.upstream_id}-${candidate.upstream_model}`}
                    className="route-trace-candidate"
                    data-selected={candidate.selected ? "true" : undefined}
                    title={candidate.upstream_id}
                  >
                    {candidate.selected ? "✓ " : null}
                    {candidate.upstream_model}
                    <span className="muted"> · {candidate.state}</span>
                  </span>
                ))}
                {trace.route_trace.excluded.map((excluded) => (
                  <span
                    key={`${excluded.upstream_id}-${excluded.reason}`}
                    className="route-trace-candidate"
                    data-excluded="true"
                    title={excluded.upstream_id}
                  >
                    {excluded.upstream_model}
                    <span className="muted"> · {excluded.reason}</span>
                  </span>
                ))}
              </div>
            ) : null}
            <ol className="route-trace-attempts">
              {trace.attempts.map((attempt) => (
                <li
                  key={attempt.attempt_index}
                  className="route-trace-attempt"
                  data-terminal={attempt.terminal ? "true" : undefined}
                >
                  <span
                    className="route-trace-dot"
                    data-tone={attemptTone(attempt)}
                    aria-hidden="true"
                  />
                  <div className="route-trace-attempt-body">
                    <div className="route-trace-attempt-head">
                      <b>#{attempt.attempt_index}</b>
                      <span>{attempt.upstream_name ?? attempt.upstream_id}</span>
                      {attempt.upstream_model ? <code>{attempt.upstream_model}</code> : null}
                      <StatusBadge tone={attemptTone(attempt)}>
                        {attemptStatus(attempt)}
                      </StatusBadge>
                      {attempt.retry ? <StatusBadge tone="warning">重试</StatusBadge> : null}
                      {attempt.terminal ? <StatusBadge tone="success">终态</StatusBadge> : null}
                    </div>
                    {compact ? null : (
                      <div className="route-trace-attempt-meta muted text-xs">
                        <span>出站 {egressText(attempt.egress_mode)}</span>
                        {attempt.error_code ? <code>{attempt.error_code}</code> : null}
                        <span>
                          首字节 {attempt.ttfb_ms == null ? "—" : displayMs(attempt.ttfb_ms)}
                        </span>
                        <span>
                          耗时 {attempt.duration_ms == null ? "—" : displayMs(attempt.duration_ms)}
                        </span>
                      </div>
                    )}
                    {!compact && attempt.terminal && terminalContent ? (
                      <div className="route-trace-terminal">{terminalContent}</div>
                    ) : null}
                  </div>
                </li>
              ))}
            </ol>
            {compact && terminalContent ? (
              <div className="route-trace-terminal">{terminalContent}</div>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}
