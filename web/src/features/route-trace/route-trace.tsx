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

function upstreamLabel(trace: RouteTraceRequest, upstreamId: string) {
  const attempt = trace.attempts.find((item) => item.upstream_id === upstreamId);
  return attempt?.upstream_name ?? upstreamId.slice(0, 8);
}

function candidateOrder(trace: RouteTraceRequest, attempt: AttemptFact) {
  const candidates = trace.route_trace?.candidates ?? [];
  const exact = candidates.findIndex(
    (candidate) =>
      candidate.upstream_id === attempt.upstream_id &&
      (!candidate.upstream_model ||
        !attempt.upstream_model ||
        candidate.upstream_model === attempt.upstream_model),
  );
  const index =
    exact >= 0
      ? exact
      : candidates.findIndex((candidate) => candidate.upstream_id === attempt.upstream_id);
  if (index < 0) return null;
  const order = candidates[index].order;
  return order && order > 0 ? order : index + 1;
}

function retryReasonCode(attempt: AttemptFact) {
  if (attempt.http_status != null) return "upstream_status_retryable";
  if (attempt.error_class) return "transport_retryable";
  return "retryable_failure";
}

function RetryFacts({ attempt, nextCode }: { attempt: AttemptFact; nextCode: string }) {
  return (
    <dl className="route-trace-retry">
      <div>
        <dt>retry_reason_code</dt>
        <dd>
          <code>{retryReasonCode(attempt)}</code>
        </dd>
      </div>
      <div>
        <dt>http_status</dt>
        <dd>
          <code>{attempt.http_status ?? "null"}</code>
        </dd>
      </div>
      <div>
        <dt>error_class</dt>
        <dd>
          <code>{attempt.error_class ?? "null"}</code>
        </dd>
      </div>
      <div>
        <dt>next</dt>
        <dd>
          <code>{nextCode}</code>
        </dd>
      </div>
    </dl>
  );
}

function upstreamRelation(trace: RouteTraceRequest, focusUpstreamId: string) {
  const terminal =
    trace.attempts.find((attempt) => attempt.terminal) ?? trace.attempts[trace.attempts.length - 1];
  const here = trace.attempts.filter((attempt) => attempt.upstream_id === focusUpstreamId).length;
  if (terminal?.upstream_id === focusUpstreamId)
    return here === trace.attempts.length ? "终态在此" : "转入";
  return here > 0 ? "转出" : "";
}

function TraceDecision({ trace }: { trace: RouteTraceRequest }) {
  const snapshot = trace.route_trace;
  if (!snapshot) {
    return <p className="route-trace-missing">reason_code=missing · 仅显示尝试结果</p>;
  }
  const resolution = snapshot.resolution;
  const decision = resolution?.decision;
  const affinity = snapshot.affinity;
  const selected =
    snapshot.candidates.find(
      (candidate) => candidate.order === decision?.selected_candidate_order,
    ) ?? snapshot.candidates[0];
  return (
    <dl className="route-trace-decision">
      <div>
        <dt>reason_code</dt>
        <dd>
          <code>{decision?.code ?? "missing"}</code>
        </dd>
      </div>
      <div>
        <dt>selected_candidate</dt>
        <dd>
          <code>#{decision?.selected_candidate_order ?? selected?.order ?? "—"}</code>
          <code>{decision?.selected_upstream_id ?? selected?.upstream_id ?? "—"}</code>
          {selected ? (
            <span className="muted">{upstreamLabel(trace, selected.upstream_id)}</span>
          ) : null}
        </dd>
      </div>
      <div>
        <dt>rule</dt>
        <dd>
          <code>scope={resolution?.scope ?? "null"}</code>
          <code>position={resolution?.position ?? "null"}</code>
          <code>match={resolution?.match ?? "null"}</code>
          {resolution?.rule_id ? <code>rule_id={resolution.rule_id}</code> : null}
        </dd>
      </div>
      <div>
        <dt>affinity</dt>
        <dd>
          <code>source={affinity?.source ?? "null"}</code>
          <code>binding_source={affinity?.binding_source ?? "null"}</code>
          <code>target={affinity?.target_upstream_id ?? "null"}</code>
          <code>generation={affinity?.generation ?? "null"}</code>
          <code>hard={String(affinity?.hard ?? false)}</code>
          <code>blocked={String(affinity?.blocked ?? false)}</code>
        </dd>
      </div>
      <div>
        <dt>recent_success</dt>
        <dd>
          <code>{decision ? String(decision.recent_success ?? false) : "missing"}</code>
        </dd>
      </div>
      <div>
        <dt>tier</dt>
        <dd>
          <code>{decision?.tier ?? selected?.tier ?? "null"}</code>
        </dd>
      </div>
    </dl>
  );
}

function TraceCandidates({ trace }: { trace: RouteTraceRequest }) {
  const snapshot = trace.route_trace;
  if (!snapshot) return null;
  return (
    <section className="route-trace-candidates" aria-label="候选顺序">
      <span className="route-trace-decision-label">candidates</span>
      {snapshot.candidates.map((candidate, index) => {
        const order = candidate.order && candidate.order > 0 ? candidate.order : index + 1;
        const isAffinityTarget = snapshot.affinity?.target_upstream_id === candidate.upstream_id;
        const isRecent = snapshot.affinity?.recent_upstreams?.includes(candidate.upstream_id);
        return (
          <span
            key={`${candidate.upstream_id}-${candidate.upstream_model}`}
            className="route-trace-candidate"
            data-selected={candidate.selected ? "true" : undefined}
            title={candidate.upstream_id}
          >
            <b>#{order}</b> {upstreamLabel(trace, candidate.upstream_id)}
            {candidate.upstream_model ? <code>{candidate.upstream_model}</code> : null}
            {candidate.tier ? <code>{candidate.tier}</code> : null}
            <code>{candidate.state}</code>
            {candidate.reason_code ? <code>{candidate.reason_code}</code> : null}
            {candidate.selected ? (
              <span className="route-trace-candidate-note">selected</span>
            ) : null}
            {isAffinityTarget && !candidate.selected ? (
              <span className="route-trace-candidate-note">affinity_target</span>
            ) : null}
            {isRecent ? <span className="route-trace-candidate-note">recent_success</span> : null}
          </span>
        );
      })}
      {snapshot.excluded.map((excluded) => (
        <span
          key={`${excluded.upstream_id}-${excluded.reason}`}
          className="route-trace-candidate"
          data-excluded="true"
          title={excluded.upstream_id}
        >
          {excluded.upstream_model}
          <code>{excluded.reason}</code>
        </span>
      ))}
    </section>
  );
}

function TraceAttempts({
  trace,
  compact,
  terminalContent,
}: {
  trace: RouteTraceRequest;
  compact: boolean;
  terminalContent?: ReactNode;
}) {
  return (
    <ol className="route-trace-attempts">
      {trace.attempts.map((attempt, index) => {
        const order = candidateOrder(trace, attempt);
        const next = trace.attempts[index + 1];
        const nextCode = next
          ? next.upstream_id === attempt.upstream_id
            ? "same_candidate"
            : `candidate_order=${candidateOrder(trace, next) ?? "unknown"}`
          : "none";
        return (
          <li
            key={attempt.attempt_index}
            className="route-trace-attempt"
            data-terminal={attempt.terminal ? "true" : undefined}
          >
            <span className="route-trace-dot" data-tone={attemptTone(attempt)} aria-hidden="true" />
            <div className="route-trace-attempt-body">
              <div className="route-trace-attempt-head">
                <b>#{attempt.attempt_index}</b>
                {order ? <span className="route-trace-candidate-ref">候选 #{order}</span> : null}
                <span>{attempt.upstream_name ?? attempt.upstream_id}</span>
                {attempt.upstream_model ? <code>{attempt.upstream_model}</code> : null}
                <StatusBadge tone={attemptTone(attempt)}>{attemptStatus(attempt)}</StatusBadge>
                {attempt.retry ? <StatusBadge tone="warning">重试</StatusBadge> : null}
                {attempt.terminal ? <StatusBadge tone="success">终态</StatusBadge> : null}
              </div>
              {compact ? null : (
                <div className="route-trace-attempt-meta muted text-xs">
                  <span>出站 {egressText(attempt.egress_mode)}</span>
                  {attempt.error_code ? <code>{attempt.error_code}</code> : null}
                  <span>首字节 {attempt.ttfb_ms == null ? "—" : displayMs(attempt.ttfb_ms)}</span>
                  <span>
                    耗时 {attempt.duration_ms == null ? "—" : displayMs(attempt.duration_ms)}
                  </span>
                </div>
              )}
              {!compact && attempt.retry && next ? (
                <RetryFacts attempt={attempt} nextCode={nextCode} />
              ) : null}
              {!compact && attempt.terminal && terminalContent ? (
                <div className="route-trace-terminal">{terminalContent}</div>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function CompactDecision({ trace }: { trace: RouteTraceRequest }) {
  const snapshot = trace.route_trace;
  if (!snapshot) return <code>reason_code=missing</code>;
  const decision = snapshot.resolution?.decision;
  return (
    <span className="route-trace-compact-decision">
      <code>reason_code={decision?.code ?? "missing"}</code>{" "}
      <code>target={decision?.selected_upstream_id ?? "—"}</code>{" "}
      <code>binding_source={decision?.binding_source ?? "null"}</code>{" "}
    </span>
  );
}

function CompactDetails({ trace }: { trace: RouteTraceRequest }) {
  return (
    <details className="route-trace-compact-details">
      <summary className="route-trace-compact-reason">
        <CompactDecision trace={trace} />
      </summary>
      <TraceDecision trace={trace} />
      <CompactCandidates trace={trace} />
      {trace.attempts.map((attempt, index) => {
        const next = trace.attempts[index + 1];
        if (!attempt.retry || !next) return null;
        const nextCode =
          next.upstream_id === attempt.upstream_id
            ? "same_candidate"
            : `candidate_order=${candidateOrder(trace, next) ?? "unknown"}`;
        return <RetryFacts key={attempt.attempt_index} attempt={attempt} nextCode={nextCode} />;
      })}
    </details>
  );
}

function CompactCandidates({ trace }: { trace: RouteTraceRequest }) {
  const snapshot = trace.route_trace;
  if (!snapshot) return null;
  return (
    <p className="route-trace-compact-candidates">
      <code>candidates</code>
      {snapshot.candidates.map((candidate, index) => (
        <span key={`${candidate.upstream_id}-${candidate.upstream_model}`}>
          <code>#{candidate.order ?? index + 1}</code>
          <span title={candidate.upstream_id}>{upstreamLabel(trace, candidate.upstream_id)}</span>
          <code>{candidate.reason_code ?? "missing"}</code>
        </span>
      ))}
      {snapshot.excluded.map((excluded) => (
        <span key={`${excluded.upstream_id}-${excluded.reason}`}>
          <span title={excluded.upstream_id}>{upstreamLabel(trace, excluded.upstream_id)}</span>
          <code>{excluded.reason}</code>
        </span>
      ))}
    </p>
  );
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
              <code className="route-trace-request-id" title={trace.request_id}>
                {trace.request_id.slice(-8)}
              </code>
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
            {compact ? <CompactDetails trace={trace} /> : <TraceDecision trace={trace} />}
            {compact ? null : <TraceCandidates trace={trace} />}
            <TraceAttempts
              trace={trace}
              compact={compact}
              terminalContent={compact ? undefined : terminalContent}
            />
            {compact && terminalContent ? (
              <div className="route-trace-terminal">{terminalContent}</div>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}
