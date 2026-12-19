import { ApiError, apiRequest, type ListResponse } from "../../lib/api";
import type { Window } from "../overview/time-range";
import { requireRows } from "../overview/usage";

// 请求列表与实时记录共用同一份载荷：行内 token 维度与错误字段随行返回，
// 记录表才能不经详情请求就给出缓存命中率与失败归因。传输事实来自列表列清单。
/**
 * HTTP 压缩事实：列表与详情载荷共用的那一组字段；导入历史或未声明能力的
 * core 记录为 null，界面显示 `—` 而不是补零。
 */
export type CompressionFacts = {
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
};

export type RequestSummary = CompressionFacts & {
  event_id: string;
  request_id: string;
  occurred_at: string;
  endpoint?: string | null;
  requested_model?: string | null;
  resolved_model?: string | null;
  upstream_model?: string | null;
  upstream_id?: string | null;
  upstream_name?: string | null;
  upstream_archived?: boolean;
  prompt_cache_key?: string | null;
  downstream_key_id?: string | null;
  downstream_key_name?: string | null;
  downstream_key_archived?: boolean;
  source?: string | null;
  request_count?: number | null;
  egress_mode?: "direct" | "proxy" | null;
  egress_proxy_id?: string | null;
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
  /** Old target of a fault takeover; only `fault_failover` carries one. */
  affinity_previous_upstream_id?: string | null;
  stream?: boolean | null;
  http_status?: number | null;
  outcome: string;
  attempt_count: number;
  ttft_ms?: number | null;
  duration_ms?: number | null;
  total_tokens?: number | null;
  cost_usd?: number | null;
  input_tokens?: number | null;
  cached_input_tokens?: number | null;
  cache_write_tokens?: number | null;
  output_tokens?: number | null;
  reasoning_tokens?: number | null;
  error_class?: string | null;
  error_code?: string | null;
};
/** One billed token component: how many tokens and what they cost. */
export type CostPart = {
  tokens: number;
  /** Decimal dollars, or null when the revision had no rate for it. */
  usd: string | null;
};

/** The request cost split by token component, from the billed revision. */
export type CostParts = {
  input_text: CostPart;
  cached_input: CostPart;
  cache_write: CostPart;
  audio_input: CostPart;
  image_input: CostPart;
  cached_image_input: CostPart;
  output_text: CostPart;
  reasoning: CostPart;
  audio_output: CostPart;
  image_output: CostPart;
};

/** One upstream send recorded by the route trace. */
export type AttemptFact = {
  attempt_index: number;
  upstream_id: string;
  upstream_name?: string | null;
  upstream_model?: string | null;
  egress_mode?: "direct" | "proxy" | null;
  egress_proxy_id?: string | null;
  http_status?: number | null;
  error_class?: string | null;
  error_code?: string | null;
  retry: boolean;
  terminal: boolean;
  ttfb_ms?: number | null;
  duration_ms?: number | null;
  started_at: string;
};

export type RouteCandidate = {
  upstream_id: string;
  upstream_model: string;
  tier?: string;
  order?: number;
  state: "available" | "disabled" | "proxy_unavailable" | "protocol_demoted" | string;
  selected: boolean;
  reason?: string | null;
  reason_code?: string;
};

export type RouteDecisionReason = {
  code: string;
  selected_candidate_order: number;
  selected_upstream_id: string;
  selected_upstream_model?: string;
  tier?: string;
  binding_source?: string | null;
  binding_generation?: number | null;
  recent_success?: boolean;
};

export type RouteResolution = {
  requested_model?: string | null;
  resolved_model?: string | null;
  rule_id?: string | null;
  scope: "upstream" | "global" | "model_id";
  position?: number | null;
  match: "exact" | "glob" | "model_id";
  decision?: RouteDecisionReason | null;
};

export type RouteAffinity = {
  source: string;
  epoch?: number | null;
  generation?: number | null;
  target_upstream_id?: string | null;
  binding_source?: string | null;
  recent_upstreams?: string[];
  hard?: boolean;
  blocked?: boolean;
};

export type RouteExcluded = {
  upstream_id: string;
  upstream_model: string;
  reason: string;
};

export type RouteSnapshot = {
  requested_model: string;
  resolved_model: string;
  resolution?: RouteResolution | null;
  affinity?: RouteAffinity | null;
  candidates: RouteCandidate[];
  excluded?: RouteExcluded[] | null;
  truncated?: boolean;
};

export type RequestDetail = RequestSummary & {
  attempts?: AttemptFact[];
  route_trace?: RouteSnapshot | null;
  trace_source?: "recorded" | "recomputed" | "missing" | "closed";
  error_message?: string | null;
  upstream_error_code?: string | null;
  upstream_error_type?: string | null;
  upstream_error_message?: string | null;
  audio_input_tokens?: number | null;
  audio_output_tokens?: number | null;
  image_input_tokens?: number | null;
  cached_image_input_tokens?: number | null;
  image_output_tokens?: number | null;
  attempt_ttfb_ms?: number | null;
  attempt_duration_ms?: number | null;
  /** Deprecated aliases kept for older control planes. */
  upstream_ttfb_ms?: number | null;
  upstream_duration_ms?: number | null;
  /** Tokens billed at the text rates; the detail counters include the rest. */
  text_input_tokens?: number | null;
  text_output_tokens?: number | null;
  cost_parts?: CostParts | null;
  request_bytes?: number | null;
  response_bytes?: number | null;
  status_rewritten_from?: number | null;
  rewritten_code?: string | null;
  reasoning_effort?: string | null;
  price_source?: string | null;
  price_source_id?: string | null;
};
export type RequestFilters = Window & {
  model?: string[];
  resolved_model?: string;
  upstream?: string[];
  downstream_key?: string[];
  /** HTTP status codes, kept under the API's historical `status` name. */
  status?: string[];
  outcome?: string[];
  source?: string;
};

export type ModelAttributionCorrectionItem = {
  event_id: string;
  old_model?: string | null;
  new_model: string;
  old_cost?: string | null;
  old_revision_id?: string | null;
  new_cost?: string | null;
  new_revision_id?: string | null;
};

export type ModelAttributionCorrection = {
  id: string;
  actor: string;
  reason: string;
  target_model: string;
  status: "applied" | "undone";
  event_count: number;
  recalc_batch_id?: string | null;
  items?: ModelAttributionCorrectionItem[];
  created_at: string;
  undone_at?: string | null;
  undone_by?: string | null;
};

export type ModelAttributionCorrectionPreview = {
  selected: number;
  updated: number;
  no_op: number;
  unknown_cost: number;
  target_model: { model_id: string; enabled: boolean };
};

export type ModelAttributionCorrectionApplyResult = {
  batch_id: string;
  status: "applied";
  selected: number;
  updated: number;
  no_op: number;
  unknown_cost: number;
  target_model: string;
  recalc_batch_id?: string | null;
};

export type ModelAttributionCorrectionFilters = {
  status?: string;
  actor?: string;
  from?: string;
  to?: string;
};

export const requestsApi = {
  list: async (
    filters: Partial<RequestFilters>,
    cursor: string | null,
    signal: AbortSignal,
    limit = 50,
  ) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (filters.from) params.set("from", filters.from);
    if (filters.to) params.set("to", filters.to);
    for (const value of filters.model ?? []) params.append("model", value);
    if (filters.resolved_model) params.set("resolved_model", filters.resolved_model);
    for (const value of filters.upstream ?? []) params.append("upstream", value);
    for (const value of filters.downstream_key ?? []) params.append("downstream_key", value);
    for (const value of filters.status ?? []) params.append("status", value);
    for (const value of filters.outcome ?? []) params.append("outcome", value);
    if (filters.source) params.set("source", filters.source);
    if (cursor) params.set("cursor", cursor);
    const result = await apiRequest<ListResponse<RequestSummary>>(`/requests?${params}`, {
      signal,
    });
    requireRows(result);
    return result;
  },
  detail: async (id: string, signal: AbortSignal) => {
    const result = await apiRequest<RequestDetail>(`/requests/${encodeURIComponent(id)}`, {
      signal,
    });
    if (result?.request_id !== id)
      throw new ApiError(502, "invalid_response", "请求详情的标识无效。");
    return result;
  },
  previewCorrection: async (eventIDs: string[], modelID: string, signal: AbortSignal) =>
    apiRequest<ModelAttributionCorrectionPreview>("/usage/model-attribution-corrections/preview", {
      method: "POST",
      body: { event_ids: eventIDs, model_id: modelID },
      signal,
    }),
  applyCorrection: async (eventIDs: string[], modelID: string, reason: string) =>
    apiRequest<ModelAttributionCorrectionApplyResult>("/usage/model-attribution-corrections", {
      method: "POST",
      body: { event_ids: eventIDs, model_id: modelID, reason },
    }),
  corrections: async (
    filters: ModelAttributionCorrectionFilters,
    cursor: string | null,
    signal: AbortSignal,
    limit = 50,
  ) => {
    const params = new URLSearchParams({ ...filters, limit: String(limit) });
    if (cursor) params.set("cursor", cursor);
    const result = await apiRequest<ListResponse<ModelAttributionCorrection>>(
      `/usage/model-attribution-corrections?${params}`,
      { signal },
    );
    requireRows(result);
    return result;
  },
  correction: async (id: string, signal: AbortSignal) =>
    apiRequest<ModelAttributionCorrection>(
      `/usage/model-attribution-corrections/${encodeURIComponent(id)}`,
      { signal },
    ),
  undoCorrection: async (id: string) =>
    apiRequest<{ batch_id: string; status: "undone" }>(
      `/usage/model-attribution-corrections/${encodeURIComponent(id)}/undo`,
      { method: "POST" },
    ),
};

export function outcomeLabel(outcome: string) {
  switch (outcome) {
    case "success":
      return "成功";
    case "upstream_error":
      return "上游错误";
    case "local_error":
      return "本地错误";
    case "client_disconnected":
      return "客户端断开";
    case "aborted":
      return "已中止";
    default:
      return "未知状态";
  }
}

export function outcomeTone(outcome: string) {
  if (outcome === "success") return "success";
  if (outcome === "upstream_error" || outcome === "local_error") return "error";
  return "warning";
}
