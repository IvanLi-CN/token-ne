/**
 * Wire contract of the live channel (`docs/specs/realtime-dashboard/contracts/live-events.md`).
 *
 * Payloads stay structurally typed and optional where the server may omit a
 * measurement. `null` always means unknown; zero is a real reading. Panels keep
 * that distinction: unknown renders as "—", never as a fabricated zero.
 */
import type { UsageTotals } from "../overview/usage";
import type { RequestSummary } from "../requests/api";

export const liveTopicNames = [
  "live.summary",
  "live.active",
  "live.records",
  "live.conversations",
  "live.sessions",
  "live.models",
  "live.errors",
  "live.routing",
  "live.egress",
  "live.system",
  "live.upstreams",
  "live.timeseries",
  "live.heatmap",
  "live.upstream-detail",
] as const;

export type LiveTopicName = (typeof liveTopicNames)[number];

export type LiveParams = Record<string, unknown>;

export interface LiveTopicSpec {
  name: LiveTopicName;
  params?: LiveParams;
}

export interface LiveFrame {
  type: "snapshot" | "replay" | "live" | "unavailable";
  topic: string;
  cursor: string;
  payload: unknown;
  error_code?: string;
  message?: string;
}

export interface LiveUnavailable {
  code: string;
  message: string;
}

export type LiveInstance = {
  instance_id: string;
  state?: string;
  weight?: number;
  inflight?: number;
  config_revision?: number | null;
  heartbeat_age_ms?: number | null;
  live_supported?: boolean;
  /** False when the core reports no usage spool; null/absent means unknown. */
  spool_attached?: boolean | null;
};

export type LiveSummaryComparison = Record<
  | "requests"
  | "total_tokens"
  | "cost_usd"
  | "p95_ttft_ms"
  | "p95_latency_ms"
  | "success_rate"
  | "tpm"
  | "spend_per_min"
  | "p50_latency_ms"
  | "avg_attempts"
  | "inflight"
  | "queued"
  | "parallel_conversations"
  | "success_requests"
  | "failure_requests"
  | "avg_ttft_ms"
  | "p50_ttft_ms"
  | "cached_input_tokens"
  | "cache_write_tokens",
  number | null
>;

export type LiveSummaryTotals = UsageTotals & {
  requests: number;
  total_tokens: number;
  cost_usd: number | null;
  cost_known_requests?: number;
  cost_unknown_requests?: number;
  success_rate?: number | null;
  p50_ttft_ms?: number | null;
  p95_ttft_ms?: number | null;
  p50_latency_ms?: number | null;
  p95_latency_ms?: number | null;
  avg_attempts?: number | null;
  /** Present on some deployments; the contract only fixes the comparison keys. */
  [dimension: string]: number | null | undefined;
};

export interface LiveSummaryPayload {
  /** Selected Live statistics window; `all` has no comparison baseline. */
  window?: string;
  timezone?: string;
  bounds?: { from: string | null; to: string };
  totals: LiveSummaryTotals;
  rates?: { tpm?: number | null; spend_per_min?: number | null };
  active?: { inflight?: number; queued?: number; parallel_conversations?: number };
  comparisons?: Partial<LiveSummaryComparison>;
}

export interface ActiveRecord {
  request_id: string;
  instance_id: string;
  downstream_key_id?: string | null;
  prompt_cache_key?: string | null;
  requested_model?: string | null;
  resolved_model?: string | null;
  upstream_id?: string | null;
  upstream_model?: string | null;
  phase?: "queued" | "requesting" | "responding";
  started_at?: string;
  ttft_ms?: number | null;
  attempt_count?: number;
  request_bytes?: number;
  response_bytes?: number;
  egress_mode?: "direct" | "proxy" | null;
  egress_proxy_id?: string | null;
  error_class?: string | null;
  /** Set only by the control plane when a record vanished from a reachable
   * core before its terminal event; a core never sends it. */
  unknown?: boolean;
}

export interface LiveActivePayload {
  captured_at?: string;
  overflow?: number;
  instances?: LiveInstance[];
  records: ActiveRecord[];
}

/**
 * 实时记录话题发送的就是请求列表载荷本身（同一个 `store.RequestSummary`），
 * 不额外增加字段；这里保留名字只是为了让实时面板的语义可读。
 */
export type LiveRecord = RequestSummary;

export interface LiveRecordsPayload {
  records: LiveRecord[];
  next_cursor?: string | null;
}

export type ConversationStatus = "active" | "idle" | "ended" | "unknown";

export interface LiveConversation {
  key: string;
  downstream_key_id?: string | null;
  prompt_cache_key?: string | null;
  session_key?: string;
  source?: "gateway" | "omp";
  title?: string | null;
  title_source?: "user" | "auto" | null;
  cwd?: string | null;
  project_label?: string | null;
  model?: string | null;
  provider?: string | null;
  thinking_level?: string | null;
  status?: ConversationStatus;
  status_inferred?: boolean;
  client_name?: string | null;
  client_version?: string | null;
  omp?: LiveSessionOMP | null;
  metadata_linkage?: "linked" | "unlinked" | "none";
  started_at?: string | null;
  ended_at?: string | null;
  plugin_reported_at?: string | null;
  cost_known_requests?: number;
  cost_unknown_requests?: number;
  metadata?: Record<string, unknown>;
  models: string[];
  requests: number;
  success_requests: number;
  failure_requests: number;
  total_tokens?: number;
  input_tokens?: number;
  cached_input_tokens?: number;
  cached_input_tokens_paired?: number;
  input_tokens_paired?: number;
  cache_write_tokens?: number;
  output_tokens?: number;
  reasoning_tokens?: number;
  cost_usd?: number | null;
  cost_known_requests?: number;
  first_at?: string;
  last_at?: string;
  recent?: LiveRecord[];
  sparkline?: Array<{ bucket: string; requests: number }>;
  /** Per-model effective affinity target. `null` means the snapshot could not
   * be built; `[]` means the conversation carries no affinity key. */
  affinity?: ConversationAffinity[] | null;
}

/** Client metadata reported by the optional OMP plugin. */
export interface LiveSessionOMP {
  session_id: string;
  title?: string | null;
  title_source?: "user" | "auto" | null;
  cwd?: string | null;
  project_label?: string | null;
  parent_session?: string | null;
  fork_trigger?: string | null;
  agent_kind?: "main" | "sub" | null;
  agent_name?: string | null;
  model?: string | null;
  provider?: string | null;
  thinking_level?: string | null;
  status?: ConversationStatus;
  started_at?: string | null;
  ended_at?: string | null;
  plugin_reported_at?: string | null;
  metadata?: Record<string, unknown>;
}

export interface LiveSessionsPayload {
  captured_at?: string | null;
  conversations: LiveConversation[];
  has_more: boolean;
  next_cursor?: string | null;
}

export interface LiveConversationsPayload {
  conversations: LiveConversation[];
  has_more: boolean;
  window?: string;
  /** Hub tick that produced every affinity summary in this frame. */
  captured_at?: string | null;
  /** The tick's five-minute read was cut: the list holds part of the window. */
  working_set_truncated?: boolean;
}

export interface ConversationAffinitySwitch {
  from_upstream_id?: string | null;
  from_upstream_name?: string | null;
  to_upstream_id?: string | null;
  to_upstream_name?: string | null;
  reason: "temporary_failover" | "fault_failover" | "tier_preference";
}

/** One model's effective affinity target inside a live conversation. */
export interface ConversationAffinity {
  model: string;
  effective_upstream_id?: string | null;
  effective_upstream_name?: string | null;
  source: "exact" | "manual_seed" | "fallback" | "fresh";
  generation?: number | null;
  switch?: ConversationAffinitySwitch | null;
}

export interface LiveModelMetric {
  model: string;
  requests: number;
  tpm?: number | null;
  streaming_requests?: number;
  avg_response_ms?: number | null;
  avg_ttft_ms?: number | null;
  wall_clock_ms?: number | null;
  cumulative_ms?: number | null;
  parallelism?: number | null;
}

export interface LiveModelsPayload {
  models: LiveModelMetric[];
}

export interface LiveErrorPayload {
  scope: string;
  total_failures: number;
  actionable_failure_rate: number | null;
  attempt_count?: number;
  rewritten_count?: number;
  top: Array<{ reason: string; count: number }>;
}

export interface RoutingCandidate {
  upstream_id: string;
  upstream_name?: string | null;
  upstream_model?: string | null;
  tier?: string;
  order?: number;
  state: "available" | "disabled" | "proxy_unavailable" | "protocol_demoted";
  selected?: boolean;
  attempt?: number;
  reason?: string | null;
  reason_code?: string;
}

export interface RoutingDecision {
  at: string;
  request_id: string;
  model?: string | null;
  upstream_id?: string | null;
  upstream_name?: string | null;
  upstream_model?: string | null;
  attempt?: number;
  retry_reason?: string | null;
  status_rewritten_from?: number | null;
  egress_mode?: "direct" | "proxy" | null;
  affinity_source?:
    | "fresh"
    | "exact"
    | "manual"
    | "fault_failover"
    | "temporary_failover"
    | "tier_preference"
    | "disabled"
    | null;
  affinity_epoch?: number | null;
  affinity_generation?: number | null;
  affinity_upstream_id?: string | null;
  result: string;
  candidates?: RoutingCandidate[];
  trace_source?: "recorded" | "recomputed" | "missing" | "closed";
  candidate_count?: number;
  first_retry_error?: string | null;
}

export interface LiveRoutingPayload {
  decisions: RoutingDecision[];
  lanes?: RoutingLane[];
}

export interface RoutingLane {
  model: string;
  upstream_id: string;
  upstream_name?: string | null;
  upstream_model?: string | null;
  decisions: number;
  successes: number;
  failures: number;
  first_at: string;
  last_at: string;
}

export type EgressRuntimeState = "pending" | "swapping" | "ready" | "degraded" | "disabled";

export interface EgressWindowCount {
  direct?: number;
  proxy?: number;
}

export interface EgressProfileRuntime {
  id: string;
  name: string;
  runtime_state: EgressRuntimeState;
  effective_enabled: boolean;
  bound_upstreams: number;
  last_test?: { ok: boolean; at?: string | null; error_class?: string | null } | null;
  affected_upstreams?: Array<{ id: string; name: string }>;
  last_error?: string | null;
  windows?: {
    m5?: EgressWindowCount;
    h1?: EgressWindowCount;
    h24?: EgressWindowCount;
    d7?: EgressWindowCount;
  };
  trend?: Array<{ bucket: string; direct?: number; proxy?: number }>;
}

export interface LiveEgressPayload {
  profiles: EgressProfileRuntime[];
  truncated?: number;
}

export interface LiveUpstreamWindow {
  requests: number;
  success: number;
  failure: number;
}

export interface LiveUpstreamCard {
  id: string;
  name: string;
  enabled: boolean;
  /** 池内每个成员在控制面视角下的状态；选择与冷却在 core 本地，不出现在这里。 */
  egress_proxies: LiveUpstreamEgressMember[];
  bound_models: number;
  windows: { m5: LiveUpstreamWindow; h1: LiveUpstreamWindow };
  last_error?: string | null;
  last_test?: { ok: boolean; at?: string | null; error_class?: string | null } | null;
  /** Conversations in the 5-minute working set whose effective target is this
   * upstream for at least one model. One conversation may count for several. */
  affinity_conversations?: number | null;
  /** Deduplicated models of those conversations. */
  affinity_models?: string[] | null;
  /** One row per (model, effective target) among those conversations. `null`
   * means the snapshot was unavailable and MUST render as unknown, never 0. */
  affinity_targets?: LiveUpstreamAffinityTarget[] | null;
  /** Today's totals and the five-minute rates; absent on an older control
   * plane, which the card renders as unknown. */
  usage?: LiveUpstreamUsage | null;
  /** This tick's in-flight records; absent when the tick carried none. */
  inflight?: LiveUpstreamInflight | null;
  /** Newest terminal calls, capped by the frame budget. `null`/absent means the
   * rows were unavailable or dropped, never "this upstream had no calls". */
  recent?: LiveUpstreamRecentInvocation[] | null;
}

/** 上游池成员：`effective` 是控制面计算的有效路由资格。 */
export interface LiveUpstreamEgressMember {
  id: string;
  name: string;
  runtime_state: EgressRuntimeState | null;
  effective: boolean;
}

export interface LiveUpstreamAffinityTarget {
  model: string;
  effective_upstream_id?: string | null;
  effective_upstream_name?: string | null;
  conversation_count: number;
}

/**
 * The card's usage block: business-day totals for the KPI tiles and the
 * five-minute figures its header rates read. A null cost means no priced call
 * in the window, and a null latency means no sample; neither renders as zero.
 */
export interface LiveUpstreamUsage {
  requests: number;
  success: number;
  failure: number;
  total_tokens: number;
  input_tokens: number;
  cached_input_tokens: number;
  cached_input_tokens_paired?: number;
  input_tokens_paired?: number;
  output_tokens: number;
  cost_usd?: number | null;
  cost_known_requests?: number;
  failure_cost_usd?: number | null;
  m5_requests: number;
  m5_total_tokens: number;
  m5_cost_usd?: number | null;
  ttft_avg_ms?: number | null;
  ttfb_avg_ms?: number | null;
}

/** In-flight records of this upstream at the same tick, one count per phase. */
export interface LiveUpstreamInflight {
  queued: number;
  requesting: number;
  responding: number;
  unknown: number;
  total: number;
}

/** One compact terminal call on the upstream card. */
export interface LiveUpstreamRecentInvocation {
  event_id: string;
  request_id: string;
  occurred_at: string;
  endpoint?: string | null;
  requested_model?: string | null;
  resolved_model?: string | null;
  upstream_model?: string | null;
  outcome: string;
  http_status?: number | null;
  ttft_ms?: number | null;
  duration_ms?: number | null;
  prompt_cache_key?: string | null;
  downstream_key_id?: string | null;
  downstream_key_name?: string | null;
  total_tokens?: number | null;
  input_tokens?: number | null;
  cached_input_tokens?: number | null;
  cost_usd?: number | null;
  error_class?: string | null;
  error_code?: string | null;
}

export interface LiveUpstreamsPayload {
  upstreams: LiveUpstreamCard[];
  captured_at?: string | null;
  window?: string;
  /** The tick's five-minute read was cut, so the counters cover part of it. */
  working_set_truncated?: boolean;
  /** Recent-call rows were dropped to keep the frame inside the byte budget. */
  recent_truncated?: boolean;
  /** Active records this tick's bounded snapshot omitted; when non-zero, the
   * per-card in-flight phase counts are lower bounds. */
  inflight_overflow?: number;
}

/** Latency block of one upstream-detail row; every value may be unknown. */
export interface UpstreamDetailLatency {
  ttft_avg_ms?: number | null;
  ttft_p95_ms?: number | null;
  ttfb_avg_ms?: number | null;
  ttfb_p95_ms?: number | null;
  duration_avg_ms?: number | null;
  duration_p95_ms?: number | null;
}

/** One batched metrics row: a conversation or a model of this upstream. */
export interface UpstreamDetailMetrics {
  scope: "conversation" | "model";
  /** Conversation key (`ck:<downstream_key_id>:<prompt_cache_key>`) or model name. */
  key: string;
  m5: UpstreamDetailLatency;
  window: UpstreamDetailLatency;
}

export interface UpstreamDetailConversation {
  key: string;
  downstream_key_id?: string | null;
  prompt_cache_key?: string | null;
  models: string[];
  requests: number;
  success_requests: number;
  failure_requests: number;
  total_tokens?: number | null;
  cached_input_tokens?: number | null;
  cached_input_tokens_paired?: number | null;
  input_tokens_paired?: number | null;
  cost_usd?: number | null;
  cost_known_requests?: number | null;
  first_at?: string | null;
  last_at?: string | null;
}

export interface UpstreamDetailModel {
  model: string;
  requests: number;
  total_tokens?: number | null;
  cached_input_tokens?: number | null;
  cached_input_tokens_paired?: number | null;
  input_tokens_paired?: number | null;
  cost_usd?: number | null;
  cost_known_requests?: number | null;
  last_at?: string | null;
}

export type UpstreamDetailSection = "conversations" | "models";

export interface LiveUpstreamDetailPayload {
  captured_at?: string | null;
  upstream_id: string;
  section: UpstreamDetailSection;
  window?: string;
  limit: number;
  next_cursor?: string | null;
  has_more?: boolean;
  truncated?: number;
  /** The selected-window member list was cut, so counts are incomplete. */
  window_truncated?: boolean;
  conversations?: UpstreamDetailConversation[];
  models?: UpstreamDetailModel[];
  metrics?: UpstreamDetailMetrics[];
}

export interface LiveSpool {
  /** False when a serving core reports no usage spool; null means unknown. */
  attached?: boolean | null;
  unacked_events?: number;
  bytes?: number;
  oldest_unacked_at?: string | null;
}

export interface LiveSystemPayload {
  last_event_at?: string | null;
  ingest_lag_ms?: number | null;
  spool?: LiveSpool | null;
  instances?: LiveInstance[];
  connection?: { status?: string; last_message_at?: string | null; skipped?: number };
  active_overflow?: number;
}

export interface LiveTimeseriesPoint {
  bucket: string;
  requests?: number;
  total_tokens?: number;
  cost_usd?: number | null;
  upload_bytes?: number;
  download_bytes?: number;
}

export interface LiveTimeseriesPayload {
  metric?: string;
  window?: string;
  interval?: string;
  points: LiveTimeseriesPoint[];
}

export type LiveTopicPayloads = {
  "live.summary": LiveSummaryPayload;
  "live.active": LiveActivePayload;
  "live.records": LiveRecordsPayload;
  "live.conversations": LiveConversationsPayload;
  "live.sessions": LiveSessionsPayload;
  "live.models": LiveModelsPayload;
  "live.errors": LiveErrorPayload;
  "live.routing": LiveRoutingPayload;
  "live.egress": LiveEgressPayload;
  "live.system": LiveSystemPayload;
  "live.upstreams": LiveUpstreamsPayload;
  "live.timeseries": LiveTimeseriesPayload;
  "live.heatmap": LiveTimeseriesPayload;
  "live.upstream-detail": LiveUpstreamDetailPayload;
};

export function isLiveTopicName(value: string): value is LiveTopicName {
  return (liveTopicNames as readonly string[]).includes(value);
}

/**
 * Base64url JSON without padding, as the contract requires. `btoa` is used
 * directly because topic specs are machine names and numeric parameters only.
 */
export function encodeTopics(specs: readonly LiveTopicSpec[]): string {
  const json = JSON.stringify(
    specs.map((spec) =>
      spec.params ? { name: spec.name, params: spec.params } : { name: spec.name },
    ),
  );
  return window.btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function topicKey(spec: LiveTopicSpec): string {
  return JSON.stringify([spec.name, spec.params ?? {}]);
}

export function topicsKey(specs: readonly LiveTopicSpec[]): string {
  return JSON.stringify(specs.map((spec) => [spec.name, spec.params ?? {}]));
}

/** Record payloads append on live frames; everything else replaces wholesale. */
export function mergeRecordsPayload(
  previous: LiveRecordsPayload | undefined,
  next: LiveRecordsPayload,
  limit: number,
): LiveRecordsPayload {
  if (!previous) return { ...next, records: next.records.slice(0, limit) };
  const seen = new Set(previous.records.map((record) => record.event_id));
  const added = next.records.filter((record) => {
    if (seen.has(record.event_id)) return false;
    seen.add(record.event_id);
    return true;
  });
  return {
    records: [...added, ...previous.records].slice(0, limit),
    next_cursor: next.next_cursor ?? previous.next_cursor ?? null,
  };
}

export function recordsLimit(spec: LiveTopicSpec | undefined): number {
  const value = spec?.params?.limit;
  return typeof value === "number" && [20, 50, 100].includes(value) ? value : 50;
}

export function payloadRecords(payload: unknown): LiveRecord[] {
  if (!payload || typeof payload !== "object" || !("records" in payload)) return [];
  const value = payload.records;
  return Array.isArray(value) ? (value as LiveRecord[]) : [];
}
