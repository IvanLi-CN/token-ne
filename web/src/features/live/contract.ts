/**
 * Wire contract of the live channel (`docs/specs/realtime-dashboard/contracts/live-events.md`).
 *
 * Payloads stay structurally typed and optional where the server may omit a
 * measurement. `null` always means unknown; zero is a real reading. Panels keep
 * that distinction: unknown renders as "—", never as a fabricated zero.
 */
import type { UsageTotals } from "../overview/usage";

export const liveTopicNames = [
  "live.summary",
  "live.active",
  "live.records",
  "live.conversations",
  "live.models",
  "live.errors",
  "live.routing",
  "live.egress",
  "live.system",
  "live.upstreams",
  "live.timeseries",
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
  range?: string;
  timezone?: string;
  window?: { from: string; to: string };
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

/** `RequestSummary` plus the fields the live contract adds. */
export interface LiveRecord {
  event_id: string;
  request_id: string;
  occurred_at: string;
  endpoint?: string | null;
  requested_model?: string | null;
  resolved_model?: string | null;
  upstream_model?: string | null;
  upstream_id?: string | null;
  upstream_name?: string | null;
  downstream_key_id?: string | null;
  downstream_key_name?: string | null;
  prompt_cache_key?: string | null;
  source?: string | null;
  egress_mode?: "direct" | "proxy" | null;
  egress_proxy_id?: string | null;
  affinity_source?:
    | "fresh"
    | "exact"
    | "manual"
    | "fault_failover"
    | "temporary_failover"
    | "disabled"
    | null;
  affinity_epoch?: number | null;
  affinity_generation?: number | null;
  affinity_upstream_id?: string | null;
  stream?: boolean | null;
  http_status?: number | null;
  outcome: string;
  attempt_count: number;
  ttft_ms?: number | null;
  duration_ms?: number | null;
  upstream_ttfb_ms?: number | null;
  total_tokens?: number | null;
  input_tokens?: number | null;
  cached_input_tokens?: number | null;
  cache_write_tokens?: number | null;
  audio_input_tokens?: number | null;
  output_tokens?: number | null;
  reasoning_tokens?: number | null;
  audio_output_tokens?: number | null;
  cost_usd?: number | null;
  error_class?: string | null;
  error_code?: string | null;
  status_rewritten_from?: number | null;
  request_bytes?: number | null;
  response_bytes?: number | null;
  request_bytes_downstream?: number | null;
  request_bytes_decoded?: number | null;
  request_bytes_upstream?: number | null;
  request_content_encoding_downstream?: string | null;
  request_content_encoding_upstream?: string | null;
  request_compression_algorithm?: string | null;
  request_compression_mode?: string | null;
  request_compression_level?: string | null;
  request_body_rewritten?: boolean | null;
  response_bytes_upstream?: number | null;
  response_bytes_decoded?: number | null;
  response_bytes_downstream?: number | null;
  response_content_encoding_upstream?: string | null;
  response_content_encoding_downstream?: string | null;
  response_compression_mode?: string | null;
}

export interface LiveRecordsPayload {
  records: LiveRecord[];
  next_cursor?: string | null;
}

export interface LiveConversation {
  key: string;
  downstream_key_id?: string | null;
  prompt_cache_key?: string | null;
  models: string[];
  requests: number;
  success_requests: number;
  failure_requests: number;
  total_tokens?: number;
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_write_tokens?: number;
  output_tokens?: number;
  reasoning_tokens?: number;
  cost_usd?: number | null;
  first_at?: string;
  last_at?: string;
  recent?: LiveRecord[];
  sparkline?: Array<{ bucket: string; requests: number }>;
  /** Per-model effective affinity target. `null` means the snapshot could not
   * be built; `[]` means the conversation carries no affinity key. */
  affinity?: ConversationAffinity[] | null;
}

export interface LiveConversationsPayload {
  conversations: LiveConversation[];
  has_more: boolean;
  /** Hub tick that produced every affinity summary in this frame. */
  captured_at?: string | null;
}

export interface ConversationAffinitySwitch {
  from_upstream_id?: string | null;
  from_upstream_name?: string | null;
  to_upstream_id?: string | null;
  to_upstream_name?: string | null;
  reason: "temporary_failover" | "fault_failover";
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
  state: "available" | "disabled" | "proxy_unavailable";
  selected?: boolean;
  attempt?: number;
  reason?: string | null;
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
    | "disabled"
    | null;
  affinity_epoch?: number | null;
  affinity_generation?: number | null;
  affinity_upstream_id?: string | null;
  result: string;
  candidates?: RoutingCandidate[];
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
  egress_proxy_id?: string | null;
  runtime_state?: EgressRuntimeState | null;
  bound_models: number;
  windows: { m5: LiveUpstreamWindow; h1: LiveUpstreamWindow };
  last_error?: string | null;
  last_test?: { ok: boolean; at?: string | null; error_class?: string | null } | null;
  /** Conversations in the 5-minute working set whose effective target is this
   * upstream for at least one model. One conversation may count for several. */
  affinity_conversations?: number | null;
  /** Deduplicated models of those conversations. */
  affinity_models?: string[] | null;
}

export interface LiveUpstreamsPayload {
  upstreams: LiveUpstreamCard[];
  captured_at?: string | null;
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
  points: LiveTimeseriesPoint[];
}

export type LiveTopicPayloads = {
  "live.summary": LiveSummaryPayload;
  "live.active": LiveActivePayload;
  "live.records": LiveRecordsPayload;
  "live.conversations": LiveConversationsPayload;
  "live.models": LiveModelsPayload;
  "live.errors": LiveErrorPayload;
  "live.routing": LiveRoutingPayload;
  "live.egress": LiveEgressPayload;
  "live.system": LiveSystemPayload;
  "live.upstreams": LiveUpstreamsPayload;
  "live.timeseries": LiveTimeseriesPayload;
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
