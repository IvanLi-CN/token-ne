import {
  ApiError,
  apiRequest,
  type Billing,
  type ListResponse,
  type PriceRevisionState,
  type PriceTimelineSegment,
} from "../../lib/api";

export type { Billing } from "../../lib/api";
export interface ModelInput {
  model_id: string;
  enabled: boolean;
  shutdown_date: string | null;
  billing: Billing;
}
export interface Model extends ModelInput {
  /** 第二期响应返回；一期响应省略。 */
  billing_state?: PriceRevisionState;
  timeline_version?: number;
  current_price?: PriceTimelineSegment | null;
  next_change?: string | null;
  pricing_gap?: boolean;
  /** 当前绑定的共享价格台账；绑定生效时刻由服务端写入。 */
  price_ledger_id?: string | null;
  price_ledger_bound_at?: string | null;
  /** 台账摘要：上游覆盖数与价格源映射数，供清单展示。 */
  ledger_override_count?: number;
  ledger_mapping_count?: number;
  created_at: string;
  updated_at: string;
}
export interface ModelUpdateInput {
  enabled?: boolean;
  shutdown_date?: string | null;
  billing?: Billing;
  billing_locked?: boolean;
  confirm_locked?: boolean;
  /** 改绑共享价格台账；生效时刻由服务端取提交事务时刻，客户端不得携带。 */
  price_ledger_id?: string;
}
export async function listData<T>(path: `/${string}`, signal?: AbortSignal): Promise<T[]> {
  const result = await apiRequest<ListResponse<T>>(path, { signal });
  if (!Array.isArray(result.data)) throw new ApiError(502, "invalid_response", "列表响应格式无效");
  return result.data;
}
export const modelsApi = {
  list: (signal?: AbortSignal) => listData<Model>("/models", signal),
  get: (id: string, signal?: AbortSignal) =>
    apiRequest<Model>(`/models/${encodeURIComponent(id)}`, { signal }),
  create: (body: ModelInput) => apiRequest<Model>("/models", { method: "POST", body }),
  update: (id: string, body: ModelUpdateInput) =>
    apiRequest<Model>(`/models/${encodeURIComponent(id)}`, { method: "PUT", body }),
  remove: (id: string) =>
    apiRequest<void>(`/models/${encodeURIComponent(id)}`, { method: "DELETE" }),
};
