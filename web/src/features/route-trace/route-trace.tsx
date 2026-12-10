import type { ReactNode } from "react";
import { Button, StatusBadge } from "../../components/primitives";
import { displayMs, displayTime } from "../overview/usage";
import { type AttemptFact, outcomeLabel, outcomeTone, type RequestDetail } from "../requests/api";
import type { RouteTraceRequest } from "./api";
import { attemptUpstreamName, useTraceUpstreamNames } from "./upstream-names";

const decisionReasonLabels: Record<string, string> = {
  affinity_exact_binding: "精确绑定命中",
  affinity_manual_binding: "手动绑定命中",
  affinity_manual_fallback: "会话 fallback 命中",
  affinity_fault_failover: "原绑定不可用，故障转移",
  affinity_last_resort_deferred: "最后兜底延后",
  affinity_last_resort_excluded: "最后兜底被延后",
  affinity_recent_success: "最近成功优先",
  affinity_tier: "档位优先",
  affinity_tier_preference: "档位偏好",
  affinity_hash: "会话哈希排序",
  affinity_blocked: "亲和目标阻断",
  stable_order: "稳定顺序",
};

const candidateReasonLabels: Record<string, string> = {
  ...decisionReasonLabels,
  no_affinity_binding: "无亲和绑定",
  not_recent_success: "非最近成功",
  lower_tier: "档位较低",
  hash_order: "哈希排序靠后",
  last_resort_deferred: "最后兜底延后",
  stable_order_later: "稳定顺序靠后",
  protocol_demoted: "协议降级",
};

const affinitySourceLabels: Record<string, string> = {
  fresh: "新会话",
  exact: "精确绑定",
  manual: "手动绑定",
  fault_failover: "故障转移",
  temporary_failover: "临时故障转移",
  tier_preference: "档位偏好",
  disabled: "亲和关闭",
};

const bindingSourceLabels: Record<string, string> = {
  automatic: "自动",
  manual_seed: "手动指定",
  fallback: "会话 fallback",
};

const candidateStateLabels: Record<string, string> = {
  available: "可用",
  disabled: "已禁用",
  proxy_unavailable: "代理不可用",
  protocol_demoted: "协议降级",
};

const excludedReasonLabels: Record<string, string> = {
  scope_excluded: "作用域外",
  binding_disabled: "绑定已禁用",
  policy_denied: "策略拒绝",
  upstream_disabled: "上游已禁用",
  proxy_unavailable: "代理不可用",
  protocol_mismatch: "协议不兼容",
  rate_limited: "冷却中",
};

const tierLabels: Record<string, string> = {
  primary: "主用",
  standard: "标准",
  last_resort: "最后兜底",
  blocked: "阻断",
  disabled: "禁用",
};

const retryReasonLabels: Record<string, string> = {
  upstream_status_retryable: "上游状态可重试",
  transport_retryable: "传输错误可重试",
  retryable_failure: "可重试失败",
  upstream_stream_error: "上游流错误",
  upstream_soft_error: "上游成功响应缺少用量",
};

const errorClassLabels: Record<string, string> = {
  upstream_http_error: "上游 HTTP 错误",
  upstream_rate_limited: "上游限流",
  upstream_stream_error: "上游流错误",
  upstream_soft_error: "上游成功响应缺少用量",
  connect_error: "连接失败",
  dns_error: "DNS 失败",
  tls_error: "TLS 失败",
  first_byte_timeout: "首字节超时",
  idle_timeout: "空闲超时",
  local_validation_error: "本地校验失败",
  client_disconnected: "下游断开",
  aborted: "已中止",
  unknown: "未知错误",
};

function labelOf(labels: Record<string, string>, value?: string | null) {
  if (!value) return "未记录";
  return labels[value] ?? value;
}

function bindingSourceText(value?: string | null, hasDecision = false) {
  if (!hasDecision) return "未记录";
  return value ? labelOf(bindingSourceLabels, value) : "无绑定";
}

function nextLabel(code: string) {
  if (code === "same_candidate") return "同一候选重试";
  if (code === "candidate_order=unknown") return "切换到其他候选";
  const match = /^candidate_order=(\d+)$/.exec(code);
  return match ? `切换到候选 #${match[1]}` : code;
}

function scopeLabel(scope?: string | null) {
  if (scope === "upstream") return "上游作用域";
  if (scope === "global") return "全局";
  if (scope === "model_id") return "模型 ID 回退";
  return "未记录";
}

function matchLabel(match?: string | null) {
  if (match === "exact") return "精确匹配";
  if (match === "glob") return "模式匹配";
  if (match === "model_id") return "模型 ID";
  return "未记录";
}

function ruleScopeLabel(scope?: string | null) {
  if (scope === "upstream") return "上游规则";
  if (scope === "global") return "全局规则";
  if (scope === "model_id") return "模型 ID 回退";
  return "未记录规则";
}

function attemptTone(attempt: AttemptFact): "success" | "warning" | "error" | "neutral" {
  if (attempt.http_status != null && attempt.http_status >= 400) return "error";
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
    event_id: row.event_id,
    occurred_at: row.occurred_at,
    requested_model: row.requested_model,
    resolved_model: row.resolved_model,
    outcome: row.outcome,
    upstream_id: row.upstream_id,
    upstream_name: row.upstream_name,
    trace_source:
      row.trace_source ?? (row.attempts?.length || row.route_trace ? "recorded" : "missing"),
    attempts: row.attempts ?? [],
    route_trace: row.route_trace ?? null,
  };
}

type TraceNameProps = {
  trace: RouteTraceRequest;
  names: ReadonlyMap<string, string> | undefined;
};

function upstreamLabel(trace: RouteTraceRequest, names: TraceNameProps["names"], id: string) {
  return attemptUpstreamName(trace, id) || names?.get(id) || id.slice(0, 8);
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
  if (
    attempt.error_class &&
    attempt.http_status != null &&
    attempt.http_status >= 200 &&
    attempt.http_status < 300
  ) {
    return attempt.error_class;
  }
  if (attempt.http_status != null) return "upstream_status_retryable";
  if (attempt.error_class) return "transport_retryable";
  return "retryable_failure";
}

function RetryFacts({
  attempt,
  nextCode,
  showReason = true,
  showNext = true,
}: {
  attempt: AttemptFact;
  nextCode: string;
  showReason?: boolean;
  showNext?: boolean;
}) {
  const code = retryReasonCode(attempt);
  return (
    <dl className="route-trace-retry">
      {showReason ? (
        <div>
          <dt>重试原因</dt>
          <dd>
            <span>{labelOf(retryReasonLabels, code)}</span>
            <code>{code}</code>
          </dd>
        </div>
      ) : null}
      <div>
        <dt>上游状态</dt>
        <dd>
          <code>{attempt.http_status ?? "未收到响应"}</code>
        </dd>
      </div>
      <div>
        <dt>错误分类</dt>
        <dd>
          {attempt.error_class ? (
            <>
              <span>{labelOf(errorClassLabels, attempt.error_class)}</span>
              <code>{attempt.error_class}</code>
            </>
          ) : (
            <span>无</span>
          )}
        </dd>
      </div>
      {showNext ? (
        <div>
          <dt>下一步</dt>
          <dd>
            <span>{nextLabel(nextCode)}</span>
          </dd>
        </div>
      ) : null}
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

function TraceDecision({ trace, names }: TraceNameProps) {
  const snapshot = trace.route_trace;
  if (!snapshot) {
    return <p className="route-trace-missing">决策依据未记录 · 仅显示尝试结果</p>;
  }
  const resolution = snapshot.resolution;
  const decision = resolution?.decision;
  const affinity = snapshot.affinity;
  const selected =
    snapshot.candidates.find((candidate) => candidate.selected) ??
    snapshot.candidates.find(
      (candidate) => candidate.order === decision?.selected_candidate_order,
    ) ??
    snapshot.candidates[0];
  return (
    <dl className="route-trace-decision">
      <div>
        <dt>选择依据</dt>
        <dd>
          <span>{decision ? labelOf(decisionReasonLabels, decision.code) : "未记录"}</span>
          {decision?.code ? <code>{decision.code}</code> : null}
        </dd>
      </div>
      <div>
        <dt>选中候选</dt>
        <dd>
          <span>#{selected?.order ?? decision?.selected_candidate_order ?? "—"}</span>
          {selected ? <span>{upstreamLabel(trace, names, selected.upstream_id)}</span> : null}
          <code>{selected?.upstream_id ?? decision?.selected_upstream_id ?? "—"}</code>
        </dd>
      </div>
      <div>
        <dt>解析规则</dt>
        <dd>
          <details className="route-trace-inline-details">
            <summary>
              <span>{ruleScopeLabel(resolution?.scope)}</span>
              <span>{matchLabel(resolution?.match)}</span>
            </summary>
            <div className="route-trace-detail-grid">
              <span>作用域：{scopeLabel(resolution?.scope)}</span>
              {resolution?.scope ? <code>{resolution.scope}</code> : null}
              <span>规则顺序：{resolution?.position ?? "—"}</span>
              <span>匹配：{matchLabel(resolution?.match)}</span>
              {resolution?.match ? <code>{resolution.match}</code> : null}
              {resolution?.rule_id ? <span>规则 ID：{resolution.rule_id}</span> : null}
            </div>
          </details>
        </dd>
      </div>
      <div>
        <dt>亲和</dt>
        <dd>
          {affinity ? (
            <details className="route-trace-inline-details">
              <summary>
                <span>来源：{labelOf(affinitySourceLabels, affinity.source)}</span>
                <span>
                  目标：
                  {affinity.target_upstream_id
                    ? upstreamLabel(trace, names, affinity.target_upstream_id)
                    : "无"}
                </span>
              </summary>
              <div className="route-trace-detail-grid">
                {affinity.source ? <code>source={affinity.source}</code> : null}
                <span>
                  绑定方式：
                  {bindingSourceText(
                    affinity.binding_source,
                    Boolean(decision) || Boolean(affinity.binding_source),
                  )}
                </span>
                {affinity.binding_source ? <code>{affinity.binding_source}</code> : null}
                {affinity.target_upstream_id ? <code>{affinity.target_upstream_id}</code> : null}
                <span>代际：{affinity.generation ?? "—"}</span>
                <span>硬约束：{affinity.hard ? "是" : "否"}</span>
                <span>目标阻断：{affinity.blocked ? "是" : "否"}</span>
              </div>
            </details>
          ) : (
            <span>无亲和</span>
          )}
        </dd>
      </div>
      <div>
        <dt>最近成功</dt>
        <dd>
          <span>{decision ? (decision.recent_success ? "是" : "否") : "未记录"}</span>
        </dd>
      </div>
      <div>
        <dt>档位</dt>
        <dd>
          <span>{labelOf(tierLabels, decision?.tier ?? selected?.tier)}</span>
          {decision?.tier || selected?.tier ? (
            <code>{decision?.tier ?? selected?.tier}</code>
          ) : null}
        </dd>
      </div>
    </dl>
  );
}

function TraceCandidates({ trace, names }: TraceNameProps) {
  const snapshot = trace.route_trace;
  if (!snapshot) return null;
  return (
    <section className="route-trace-candidates" aria-label="候选顺序">
      <span className="route-trace-decision-label">候选顺序</span>
      {snapshot.candidates.map((candidate, index) => {
        const order = candidate.order && candidate.order > 0 ? candidate.order : index + 1;
        const isAffinityTarget = snapshot.affinity?.target_upstream_id === candidate.upstream_id;
        const isRecent = snapshot.affinity?.recent_upstreams?.includes(candidate.upstream_id);
        return (
          <span
            key={`${candidate.upstream_id}-${candidate.upstream_model}`}
            className="route-trace-candidate"
            data-selected={candidate.selected ? "true" : undefined}
            title={`${candidate.upstream_id} · ${candidate.state} · ${candidate.reason_code ?? ""}`}
          >
            <b>#{order}</b> {upstreamLabel(trace, names, candidate.upstream_id)}
            {candidate.upstream_model ? <code>{candidate.upstream_model}</code> : null}
            {candidate.tier ? <span>{labelOf(tierLabels, candidate.tier)}</span> : null}
            <span>{labelOf(candidateStateLabels, candidate.state)}</span>
            {candidate.reason_code ? (
              <span>{labelOf(candidateReasonLabels, candidate.reason_code)}</span>
            ) : null}
            {candidate.selected ? <span className="route-trace-candidate-note">已选中</span> : null}
            {isAffinityTarget && !candidate.selected ? (
              <span className="route-trace-candidate-note">亲和目标</span>
            ) : null}
            {isRecent ? <span className="route-trace-candidate-note">最近成功</span> : null}
          </span>
        );
      })}
      {(snapshot.excluded ?? []).map((excluded) => (
        <span
          key={`${excluded.upstream_id}-${excluded.reason}`}
          className="route-trace-candidate"
          data-excluded="true"
          title={excluded.upstream_id}
        >
          {upstreamLabel(trace, names, excluded.upstream_id)}
          <span>{labelOf(excludedReasonLabels, excluded.reason)}</span>
        </span>
      ))}
      {snapshot.truncated ? (
        <span className="route-trace-candidate" data-excluded="true">
          候选或排除项已截断
        </span>
      ) : null}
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
          ? next.upstream_id === attempt.upstream_id &&
            next.upstream_model === attempt.upstream_model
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
              {compact && attempt.retry && next ? (
                <div className="route-trace-attempt-meta muted text-xs">
                  <span>重试原因 {labelOf(retryReasonLabels, retryReasonCode(attempt))}</span>
                  <code>{retryReasonCode(attempt)}</code>
                  {attempt.error_class ? (
                    <span>错误 {labelOf(errorClassLabels, attempt.error_class)}</span>
                  ) : null}
                  <span>下一步 {nextLabel(nextCode)}</span>
                </div>
              ) : null}
              {!compact && attempt.retry && next ? (
                <RetryFacts attempt={attempt} nextCode={nextCode} />
              ) : null}
              {attempt.terminal && terminalContent ? (
                <div className="route-trace-terminal">{terminalContent}</div>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function CompactDecision({ trace, names }: TraceNameProps) {
  const snapshot = trace.route_trace;
  if (!snapshot) return <span>决策依据未记录</span>;
  const decision = snapshot.resolution?.decision;
  const bindingSource = decision?.binding_source ?? snapshot.affinity?.binding_source;
  return (
    <span className="route-trace-compact-decision">
      <span>选择依据：{decision ? labelOf(decisionReasonLabels, decision.code) : "未记录"}</span>
      <span>
        目标：
        {decision?.selected_upstream_id
          ? upstreamLabel(trace, names, decision.selected_upstream_id)
          : "—"}
      </span>
      <span>
        绑定方式：
        {bindingSourceText(bindingSource, Boolean(decision) || Boolean(bindingSource))}
      </span>
    </span>
  );
}

function CompactDetails({ trace, names }: TraceNameProps) {
  const snapshot = trace.route_trace;
  const decision = snapshot?.resolution?.decision;
  const resolution = snapshot?.resolution;
  const affinity = snapshot?.affinity;
  return (
    <details className="route-trace-compact-details">
      <summary className="route-trace-compact-reason">
        <CompactDecision trace={trace} names={names} />
      </summary>
      <div className="route-trace-compact-body">
        <div className="route-trace-compact-highlights">
          <span className="route-trace-compact-chip">
            规则：
            {resolution
              ? `${ruleScopeLabel(resolution.scope)} · ${matchLabel(resolution.match)}`
              : "未记录"}
          </span>
          <span className="route-trace-compact-chip">
            最近成功：{decision ? (decision.recent_success ? "是" : "否") : "未记录"}
          </span>
          <span className="route-trace-compact-chip">
            档位：{labelOf(tierLabels, decision?.tier ?? snapshot?.candidates[0]?.tier)}
          </span>
          {affinity?.generation != null ? (
            <span className="route-trace-compact-chip">代际：{affinity.generation}</span>
          ) : null}
        </div>
        <CompactCandidates trace={trace} names={names} />
        <details className="route-trace-technical">
          <summary>技术详情</summary>
          <TraceDecision trace={trace} names={names} />
        </details>
      </div>
    </details>
  );
}

function CompactCandidates({ trace, names }: TraceNameProps) {
  const snapshot = trace.route_trace;
  if (!snapshot) return null;
  return (
    <p className="route-trace-compact-candidates">
      <span>候选</span>
      {snapshot.candidates.map((candidate, index) => (
        <span
          key={`${candidate.upstream_id}-${candidate.upstream_model}`}
          title={candidate.reason_code}
        >
          <span>#{candidate.order ?? index + 1}</span>
          <span title={candidate.upstream_id}>
            {upstreamLabel(trace, names, candidate.upstream_id)}
          </span>
          <span>{labelOf(candidateReasonLabels, candidate.reason_code)}</span>
        </span>
      ))}
      {(snapshot.excluded ?? []).map((excluded) => (
        <span key={`${excluded.upstream_id}-${excluded.reason}`} title={excluded.reason}>
          <span title={excluded.upstream_id}>
            {upstreamLabel(trace, names, excluded.upstream_id)}
          </span>
          <span>{labelOf(excludedReasonLabels, excluded.reason)}</span>
        </span>
      ))}
      {snapshot.truncated ? <span>已截断</span> : null}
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
  const names = useTraceUpstreamNames(traces);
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
                    (trace.route_trace.excluded ?? [])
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
              {trace.trace_source === "closed" ? (
                <StatusBadge tone="neutral">已关闭</StatusBadge>
              ) : null}
              {onOpenRequest ? (
                <Button variant="secondary" onClick={() => onOpenRequest(trace.request_id)}>
                  查看请求
                </Button>
              ) : null}
            </header>
            {compact ? (
              <CompactDetails trace={trace} names={names} />
            ) : (
              <TraceDecision trace={trace} names={names} />
            )}
            {compact ? null : <TraceCandidates trace={trace} names={names} />}
            <TraceAttempts trace={trace} compact={compact} terminalContent={terminalContent} />
          </li>
        ))}
      </ol>
    </div>
  );
}
