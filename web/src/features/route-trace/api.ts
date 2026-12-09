import { ApiError, apiRequest, type ListResponse } from "../../lib/api";
import type { AttemptFact, RouteSnapshot } from "../requests/api";

export type RouteTraceRequest = {
  request_id: string;
  event_id: string;
  occurred_at: string;
  requested_model?: string | null;
  resolved_model?: string | null;
  outcome: string;
  upstream_id?: string | null;
  upstream_name?: string | null;
  trace_source: "recorded" | "recomputed" | "missing" | "closed";
  attempts: AttemptFact[];
  route_trace?: RouteSnapshot | null;
  attempts_here?: number;
  attempts_total?: number;
  relation?: "terminal" | "failover_away" | "failover_in" | null;
  terminal_upstream_id?: string | null;
};

export type RouteRejection = {
  id: string;
  occurred_at: string;
  core_instance: string;
  request_id: string;
  downstream_key_id?: string | null;
  requested_model?: string | null;
  endpoint?: string | null;
  reason: string;
  detail?: string | null;
  http_status: number;
  count: number;
  sampled: boolean;
};

export type RouteTraceQuery = {
  downstream_key_id?: string;
  prompt_cache_key?: string;
  upstream_id?: string;
  scope?: "terminal" | "touched";
  limit?: number;
  before?: string;
  before_event_id?: string;
};

export type RouteTraceCounts = { terminal: number; touched: number };
export type RouteTracePage = { data: RouteTraceRequest[]; counts: RouteTraceCounts };

type TraceResponse = ListResponse<RouteTraceRequest> & { counts?: RouteTraceCounts };

async function tracePage(query: RouteTraceQuery, signal: AbortSignal): Promise<RouteTracePage> {
  const params = new URLSearchParams();
  if (query.downstream_key_id) params.set("downstream_key_id", query.downstream_key_id);
  if (query.prompt_cache_key) params.set("prompt_cache_key", query.prompt_cache_key);
  if (query.upstream_id) params.set("upstream_id", query.upstream_id);
  if (query.scope) params.set("scope", query.scope);
  if (query.limit) params.set("limit", String(query.limit));
  if (query.before) params.set("before", query.before);
  if (query.before_event_id) params.set("before_event_id", query.before_event_id);
  const result = await apiRequest<TraceResponse>(`/route-traces?${params.toString()}`, { signal });
  if (!Array.isArray(result?.data))
    throw new ApiError(502, "invalid_response", "路由轨迹接口返回的数据格式无效。");
  return { data: result.data, counts: result.counts ?? { terminal: 0, touched: 0 } };
}

export const routeTraceApi = {
  traces: async (query: RouteTraceQuery, signal: AbortSignal) =>
    (await tracePage(query, signal)).data,
  tracesPage: tracePage,
  rejections: async (window: string, signal: AbortSignal) => {
    const result = await apiRequest<ListResponse<RouteRejection>>(
      `/route-rejections?window=${encodeURIComponent(window)}&limit=50`,
      { signal },
    );
    if (!Array.isArray(result?.data))
      throw new ApiError(502, "invalid_response", "拒绝记录接口返回的数据格式无效。");
    return result.data;
  },
};

export function routeTraceDisabled(error: unknown) {
  return error instanceof ApiError && error.code === "feature_disabled";
}

export function routeTraceErrorMessage(error: unknown) {
  if (routeTraceDisabled(error)) return "路由轨迹已关闭。";
  return error instanceof Error ? error.message : "请求失败。";
}
