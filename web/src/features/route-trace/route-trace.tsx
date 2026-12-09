import type { ReactNode } from "react";
import { Button, StatusBadge } from "../../components/primitives";
import { displayMs, displayTime } from "../overview/usage";
import {
  type AttemptFact,
  outcomeLabel,
  outcomeTone,
  type RequestDetail,
  type RouteAffinity,
  type RouteResolution,
} from "../requests/api";
import type { RouteTraceRequest } from "./api";

const candidateStateLabels: Record<string, string> = {
  available: "可用",
  disabled: "禁用",
  proxy_unavailable: "代理不可用",
  protocol_demoted: "协议降级",
};

const excludedReasonLabels: Record<string, string> = {
  scope_excluded: "作用域外",
  binding_disabled: "绑定禁用",
  policy_denied: "策略拒绝",
  upstream_disabled: "上游禁用",
  proxy_unavailable: "代理不可用",
  protocol_mismatch: "协议不兼容",
};

const affinitySourceLabels: Record<string, string> = {
  fresh: "新会话",
  exact: "精确绑定",
  manual: "手动绑定",
  temporary_failover: "临时故障转移",
  fault_failover: "故障转移",
  disabled: "亲和关闭",
};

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

function resolutionText(resolution?: RouteResolution | null) {
  if (!resolution) return "解析规则未记录";
  if (resolution.scope === "model_id" || resolution.match === "model_id") {
    return "未命中名称规则，按模型 ID 回退";
  }
  const scope = resolution.scope === "upstream" ? "上游作用域" : "全局";
  const match = resolution.match === "exact" ? "精确" : "Glob";
  return `命中${scope}规则 · position ${resolution.position ?? "—"} · ${match}`;
}

function affinityText(affinity: RouteAffinity | null | undefined, trace: RouteTraceRequest) {
  if (!affinity) return "无亲和目标，按候选顺序";
  const source = affinitySourceLabels[affinity.source] ?? affinity.source;
  const target = affinity.target_upstream_id
    ? upstreamLabel(trace, affinity.target_upstream_id)
    : "无目标";
  const parts = [`${source} → ${target}`];
  if (affinity.epoch != null) parts.push(`epoch ${affinity.epoch}`);
  if (affinity.generation != null) parts.push(`generation ${affinity.generation}`);
  if (affinity.hard) parts.push("硬约束");
  if (affinity.blocked) parts.push("目标不可用");
  return parts.join(" · ");
}

function decisionReason(trace: RouteTraceRequest) {
  const snapshot = trace.route_trace;
  const affinity = snapshot?.affinity;
  const candidates = snapshot?.candidates ?? [];
  if (affinity?.blocked) {
    return "亲和目标是硬约束但当前不可用，请求在尝试前被阻断。";
  }
  if (affinity?.target_upstream_id) {
    const index = candidates.findIndex(
      (candidate) => candidate.upstream_id === affinity.target_upstream_id,
    );
    if (index === 0) return "亲和目标命中候选 #1，因此首个尝试选择它。";
    if (index > 0) {
      return `亲和目标位于候选 #${candidates[index].order ?? index + 1}，按记录顺序尝试。`;
    }
    return "亲和目标未进入候选列表；按记录候选顺序尝试。";
  }
  return "没有亲和目标，按候选顺序取首个可用候选；顺序为档位、上游 ID、上游模型稳定升序。";
}

function compactDecision(trace: RouteTraceRequest) {
  const snapshot = trace.route_trace;
  if (!snapshot) return "决策快照未记录";
  const resolution = snapshot.resolution;
  const affinity = snapshot.affinity;
  const rule = !resolution
    ? "解析未记录"
    : resolution.scope === "model_id"
      ? "模型 ID 回退"
      : `${resolution.scope === "upstream" ? "上游" : "全局"}规则 · ${
          resolution.match === "exact" ? "精确" : "Glob"
        }`;
  const target = affinity
    ? `${affinitySourceLabels[affinity.source] ?? affinity.source}${
        affinity.target_upstream_id ? ` → ${upstreamLabel(trace, affinity.target_upstream_id)}` : ""
      }`
    : "无亲和";
  return `${rule} · ${target}`;
}

function retryText(trace: RouteTraceRequest, attempt: AttemptFact, next?: AttemptFact) {
  if (!attempt.retry || !next) return null;
  const cause =
    attempt.http_status != null ? `上游 ${attempt.http_status}` : (attempt.error_class ?? "失败");
  const nextOrder = candidateOrder(trace, next);
  const move =
    next.upstream_id === attempt.upstream_id
      ? "同一候选重试"
      : nextOrder
        ? `切换到候选 #${nextOrder}`
        : "切换到下一候选";
  return `${cause} · ${move}`;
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
    return <p className="route-trace-missing">决策快照未记录，仅显示尝试结果。</p>;
  }
  return (
    <div className="route-trace-decision">
      <div className="route-trace-decision-row">
        <span className="route-trace-decision-label">解析</span>
        <span>
          {trace.requested_model ?? "—"} → {trace.resolved_model ?? "—"}
        </span>
        <span className="muted" title={snapshot.resolution?.rule_id ?? undefined}>
          {resolutionText(snapshot.resolution)}
        </span>
      </div>
      <div className="route-trace-decision-row">
        <span className="route-trace-decision-label">亲和</span>
        <span>{affinityText(snapshot.affinity, trace)}</span>
      </div>
      <p className="route-trace-decision-reason">{decisionReason(trace)}</p>
    </div>
  );
}

function TraceCandidates({ trace }: { trace: RouteTraceRequest }) {
  const snapshot = trace.route_trace;
  if (!snapshot) return null;
  return (
    <section className="route-trace-candidates" aria-label="候选顺序">
      <span className="route-trace-decision-label">候选顺序</span>
      {snapshot.candidates.map((candidate, index) => {
        const order = candidate.order && candidate.order > 0 ? candidate.order : index + 1;
        const isAffinityTarget = snapshot.affinity?.target_upstream_id === candidate.upstream_id;
        return (
          <span
            key={`${candidate.upstream_id}-${candidate.upstream_model}`}
            className="route-trace-candidate"
            data-selected={candidate.selected ? "true" : undefined}
            title={candidate.upstream_id}
          >
            <b>#{order}</b> {upstreamLabel(trace, candidate.upstream_id)}
            {candidate.upstream_model ? <code>{candidate.upstream_model}</code> : null}
            <span className="muted">
              {" "}
              · {candidateStateLabels[candidate.state] ?? candidate.state}
            </span>
            {candidate.selected ? (
              <span className="route-trace-candidate-note">初始选择</span>
            ) : null}
            {isAffinityTarget && !candidate.selected ? (
              <span className="route-trace-candidate-note">亲和目标</span>
            ) : null}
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
          <span className="muted">
            {" "}
            · 排除：{excludedReasonLabels[excluded.reason] ?? excluded.reason}
          </span>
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
        const retry = retryText(trace, attempt, trace.attempts[index + 1]);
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
              {!compact && retry ? <p className="route-trace-retry">重试原因：{retry}</p> : null}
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
            {compact ? (
              <p className="route-trace-compact-reason">{compactDecision(trace)}</p>
            ) : (
              <TraceDecision trace={trace} />
            )}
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
