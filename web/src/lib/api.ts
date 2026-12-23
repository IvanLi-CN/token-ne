export interface ErrorDetail {
  path: string;
  reason: string;
}
export interface AdminError {
  error: { code: string; message: string; request_id: string; details: ErrorDetail[] };
}
export interface AdminUser {
  id: string;
  username: string;
}
export interface RuntimeVersion {
  version: string;
  commit: string;
  built_at: string;
}
export interface Feature {
  key: string;
  name: string;
  description: string;
  lifecycle: "standard" | "experimental";
  control: FeatureControl;
  value: FeatureValue;
  default_value: FeatureValue;
  enabled?: boolean;
  source: "database" | "default";
  revision: number;
  default_enabled?: boolean;
  local_surface?: string;
  owner?: string;
  exit_criteria?: string;
  remove_after?: string;
}
export type FeatureValue = boolean | string | number;
export interface FeatureControl {
  type: "toggle" | "select" | "number";
  options?: string[];
  min?: number;
  max?: number;
}
export type FeatureUpdateInput =
  | { value: FeatureValue; expected_revision: number }
  | { enabled: boolean; expected_revision: number };
export interface LoginRequest {
  username: string;
  password: string;
}
export interface AuthConfig {
  local_login_enabled: boolean;
  oidc_enabled: boolean;
  oidc_login_available: boolean;
}
export interface OIDCBinding {
  issuer: string;
  subject: string;
  bound_at: string;
}
export interface AuthSettings {
  revision: number;
  oidc_enabled: boolean;
  issuer_url: string | null;
  client_id: string | null;
  client_secret_configured: boolean;
  scopes: string[];
  binding: OIDCBinding | null;
  local_login_enabled: boolean;
  session_ttl_hours: number;
  effective_source: Record<string, string>;
  updated_at: string | null;
  updated_by: string | null;
}
export interface AuthSettingsInput {
  revision: number;
  oidc_enabled: boolean;
  issuer_url: string | null;
  client_id: string | null;
  client_secret?: string;
  current_password?: string;
  scopes: string[];
  local_login_enabled: boolean;
  session_ttl_hours: number;
}

export interface GeneralSettings {
  timezone: string;
  effective_source: Record<string, string>;
}
export interface UpstreamEgressSettings {
  allow_insecure_upstreams: boolean;
  effective_source: Record<string, string>;
}
export interface OIDCDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
}
export interface AuthTestResult {
  ok: boolean;
  discovery?: OIDCDiscovery;
  warnings?: string[];
  error?: { code: string; message: string };
}
export interface OIDCBindStart {
  authorization_url: string;
  expires_at: string;
}
export interface ListResponse<T> {
  data: T[];
  next_cursor?: string | null;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details: ErrorDetail[] = [],
    public requestId = "",
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type RequestOptions = Omit<RequestInit, "body" | "credentials"> & {
  body?: unknown;
  redirectOnUnauthorized?: boolean;
};
let unauthorizedHandler: (() => void) | undefined;
export function onUnauthorized(handler: () => void) {
  unauthorizedHandler = handler;
}

export async function apiRequest<T>(path: `/${string}`, options: RequestOptions = {}): Promise<T> {
  const base = "https://token-ne.invalid";
  const url = new URL(`/api${path}`, base);
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.includes("\\") ||
    url.origin !== base ||
    !url.pathname.startsWith("/api/")
  ) {
    throw new Error("API path must stay within /api");
  }
  const { body, redirectOnUnauthorized = true, ...init } = options;
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(`/api${path}`, {
    ...init,
    headers,
    credentials: "same-origin",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as AdminError | null;
    const error = payload?.error;
    if (response.status === 401 && redirectOnUnauthorized) unauthorizedHandler?.();
    throw new ApiError(
      response.status,
      error?.code ?? "http_error",
      error?.message ?? `请求失败（${response.status}）`,
      Array.isArray(error?.details) ? error.details : [],
      error?.request_id ?? "",
    );
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

function validAdmin(user: AdminUser): AdminUser {
  if (!user || typeof user.id !== "string" || typeof user.username !== "string")
    throw new ApiError(502, "invalid_response", "管理员响应格式无效");
  return user;
}
function validRuntimeVersion(value: RuntimeVersion): RuntimeVersion {
  if (
    !value ||
    typeof value.version !== "string" ||
    typeof value.commit !== "string" ||
    typeof value.built_at !== "string"
  )
    throw new ApiError(502, "invalid_response", "版本响应格式无效");
  return value;
}
export const versionApi = {
  get: (signal?: AbortSignal) =>
    apiRequest<RuntimeVersion>("/version", {
      signal,
      redirectOnUnauthorized: false,
    }).then(validRuntimeVersion),
};
export const authApi = {
  config: (signal?: AbortSignal) =>
    apiRequest<AuthConfig>("/auth/config", { signal, redirectOnUnauthorized: false }),
  me: (signal?: AbortSignal) =>
    apiRequest<AdminUser>("/auth/me", { signal, redirectOnUnauthorized: false }).then(validAdmin),
  login: (body: LoginRequest) =>
    apiRequest<AdminUser>("/auth/login", {
      method: "POST",
      body,
      redirectOnUnauthorized: false,
    }).then(validAdmin),
  logout: () => apiRequest<void>("/auth/logout", { method: "POST" }),
};
export const settingsApi = {
  get: (signal?: AbortSignal) => apiRequest<AuthSettings>("/settings/auth", { signal }),
  update: (body: AuthSettingsInput) =>
    apiRequest<AuthSettings>("/settings/auth", { method: "PUT", body }),
  getGeneral: (signal?: AbortSignal) =>
    apiRequest<GeneralSettings>("/settings/general", { signal }),
  updateGeneral: (timezone: string) =>
    apiRequest<GeneralSettings>("/settings/general", { method: "PUT", body: { timezone } }),
  getUpstreamEgress: (signal?: AbortSignal) =>
    apiRequest<UpstreamEgressSettings>("/settings/upstream-egress", { signal }),
  updateUpstreamEgress: (allowInsecureUpstreams: boolean) =>
    apiRequest<UpstreamEgressSettings>("/settings/upstream-egress", {
      method: "PUT",
      body: { allow_insecure_upstreams: allowInsecureUpstreams },
    }),
  resetUpstreamEgress: () =>
    apiRequest<UpstreamEgressSettings>("/settings/upstream-egress", { method: "DELETE" }),
  test: (body: { issuer_url: string; client_id?: string | null }) =>
    apiRequest<AuthTestResult>("/settings/auth/test", { method: "POST", body }),
  bindStart: () => apiRequest<OIDCBindStart>("/auth/oidc/bind/start", { method: "POST" }),
};
export const featuresApi = {
  list: (signal?: AbortSignal) => readList<Feature>("/features", signal),
  update: (key: string, body: FeatureUpdateInput) =>
    apiRequest<Feature>(`/features/${encodeURIComponent(key)}`, { method: "PUT", body }),
};

// ---------------------------------------------------------------------------
// 第二期管理契约。类型与 openapi.yaml 对齐，页面只通过这一层发请求。
// ---------------------------------------------------------------------------

export interface PriceTier {
  threshold_tokens: number;
  input_usd_per_mtok: number | null;
  cached_input_usd_per_mtok: number | null;
  cache_write_usd_per_mtok: number | null;
  audio_input_usd_per_mtok: number | null;
  audio_output_usd_per_mtok: number | null;
  reasoning_usd_per_mtok: number | null;
  output_usd_per_mtok: number | null;
  image_input_usd_per_mtok: number | null;
  cached_image_input_usd_per_mtok: number | null;
  image_output_usd_per_mtok: number | null;
}
export interface Billing {
  input_usd_per_mtok: number | null;
  cached_input_usd_per_mtok: number | null;
  cache_write_usd_per_mtok?: number | null;
  audio_input_usd_per_mtok?: number | null;
  audio_output_usd_per_mtok?: number | null;
  reasoning_usd_per_mtok?: number | null;
  image_input_usd_per_mtok?: number | null;
  cached_image_input_usd_per_mtok?: number | null;
  image_output_usd_per_mtok?: number | null;
  output_usd_per_mtok: number | null;
  tiers?: PriceTier[];
}
export interface PriceRevisionState {
  source: "manual" | "price_source";
  source_id: string | null;
  locked: boolean;
  price_revision_id: string;
  revision_created_at: string;
  updated_at: string;
  pricing_version?: number;
  effective_from?: string | null;
  next_change_at?: string | null;
  segment_count?: number;
}
export type MatchType = "exact" | "glob";
export interface ModelRoute {
  id: string;
  pattern: string;
  match_type: MatchType;
  target_model_id: string;
  upstream_id: string | null;
  /** 作用域内的执行顺序，从 0 开始；由服务端维护。 */
  position: number;
  enabled: boolean;
  description: string | null;
  created_at: string;
  updated_at: string;
}
export interface ModelRouteInput {
  pattern: string;
  match_type: MatchType;
  target_model_id: string;
  upstream_id?: string | null;
  enabled: boolean;
  description?: string | null;
}
export interface RouteCandidate {
  upstream_id: string;
  upstream_model_id: string;
  allowed?: boolean;
  reason?: string | null;
}
export interface RoutePreview {
  requested_model: string;
  resolved_model: string | null;
  matched_rule: string | null;
  rule_kind: MatchType | null;
  candidates: RouteCandidate[];
}
export interface CatalogItem {
  upstream_id: string;
  upstream_model_id: string;
  object?: string | null;
  owned_by?: string | null;
  provider_created?: number | null;
  first_seen_at: string;
  last_seen_at: string;
  current_in_latest_sync: boolean;
  stale: boolean;
  bound_model_ids: string[];
}
export type CatalogSyncState = "running" | "succeeded" | "failed";
export interface CatalogSyncRun {
  id: string;
  upstream_id: string;
  state: CatalogSyncState;
  started_at: string;
  finished_at: string | null;
  discovered_count: number;
  error: string | null;
}
export interface CatalogSyncBatchItem {
  upstream_id: string;
  state: "started" | "skipped";
  run_id: string | null;
  reason: string | null;
}
export interface CatalogImportInput {
  upstream_model_id: string;
  mode: "create_model" | "bind_existing";
  model_id: string;
}
export interface CatalogImportResult {
  model_id: string;
  capability_created: boolean;
  capabilities_revision: number;
}
export interface CatalogView {
  data: CatalogItem[];
  latest_run: CatalogSyncRun | null;
}
export type CatalogRouteDecision = "allow" | "deny";
export interface UpstreamPolicy {
  upstream_id: string;
  default_action: CatalogRouteDecision;
  allow_patterns: string[];
  deny_patterns: string[];
  updated_at?: string;
}
export interface UpstreamPolicyInput {
  default_action: CatalogRouteDecision;
  allow_patterns: string[];
  deny_patterns: string[];
}
export interface PriceTimelineSegment extends Billing {
  id?: string;
  valid_from: string;
  valid_to: string | null;
  price_revision_id?: string;
  source?: string;
  source_id?: string | null;
  locked: boolean;
}
export interface PriceTimeline {
  id: string;
  ledger_id?: string;
  model_id?: string;
  upstream_id: string | null;
  scope: "global" | "upstream";
  version: number;
  pricing_version: number;
  segments: PriceTimelineSegment[];
  current?: PriceTimelineSegment | null;
  next_change?: string | null;
  pricing_gap: boolean;
}
export interface PriceTimelineInput {
  expected_version: number;
  reason?: string;
  confirm_locked?: boolean;
  confirm_history?: boolean;
  segments: Array<Billing & { valid_from: string; valid_to?: string | null; locked: boolean }>;
  /** A source fill's scope mapping, published with the same draft. */
  source_mapping?: { source_id: string; source_model_id: string };
}
export interface PriceProfile extends Billing, PriceRevisionState {
  model_id: string;
  upstream_id: string;
  timeline_version?: number;
  current_price?: PriceTimelineSegment | null;
  next_change?: string | null;
  pricing_gap: boolean;
}
export interface PriceProfileInput extends Billing {
  locked: boolean;
  confirm_locked?: boolean;
}
export type RecalcBatchStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export interface RecalcSegment {
  id: string;
  job_id: string;
  seq: number;
  valid_from: string;
  valid_to: string | null;
  price_revision_id?: string | null;
  status: "pending" | "running" | "completed" | "failed" | "skipped";
  scanned: number;
  updated: number;
  skipped: number;
  unknown: number;
  error?: string | null;
}
export interface RecalcJob {
  id: string;
  batch_id: string;
  model_id: string;
  from_at?: string | null;
  to_at?: string | null;
  force: boolean;
  target_version: number;
  status: "queued" | "running" | "completed" | "superseded" | "cancelled" | "failed";
  scanned: number;
  updated: number;
  skipped: number;
  unknown: number;
  error?: string | null;
  segments?: RecalcSegment[];
}
export interface RecalcBatch {
  id: string;
  origin: "auto" | "manual" | "correction";
  actor?: string | null;
  requested_models: string[];
  all_models: boolean;
  from_at?: string | null;
  to_at?: string | null;
  force: boolean;
  status: RecalcBatchStatus;
  created_at: string;
  updated_at: string;
  jobs?: RecalcJob[];
}
export interface RecalcRequest {
  models?: string[];
  all_models?: boolean;
  from_at?: string | null;
  to_at?: string | null;
  force?: boolean;
}
export interface PriceSource {
  id: string;
  name: string;
  enabled: boolean;
  last_synced_at: string | null;
}
export type QuoteStatus = "safe" | "needs_review" | "conflict" | "missing" | "ignored";
/** 新报价只产生 explicit/none；历史批次仍可能返回已退役的匹配方式。 */
export type QuoteMatchMethod =
  | "explicit"
  | "none"
  | "upstream_exact"
  | "model_exact"
  | "normalized";
export interface PriceQuote {
  id: string;
  ledger_id: string;
  /** Hydrated by the server so review surfaces never show a bare UUID. */
  ledger_name?: string | null;
  upstream_id: string | null;
  source_id: string;
  source_model_id: string | null;
  match_method: QuoteMatchMethod;
  status: QuoteStatus;
  locked: boolean;
  bound_model_count?: number;
  base_price_revision_id: string | null;
  base_timeline_version: number | null;
  base_updated_at: string | null;
  current: Billing | null;
  proposed: Billing | null;
}
export type PriceRunState = "running" | "ready" | "applied" | "failed";
export interface PriceSyncRun {
  id: string;
  source_id: string;
  state: PriceRunState;
  fetched_at?: string | null;
  applied_at?: string | null;
  price_revision_ids: string[];
  applied_quote_ids: string[];
  error?: string | null;
  items: PriceQuote[];
}
export interface PriceApplyInput {
  quote_ids: string[];
  force_locked?: boolean;
  reviewed_quote_ids?: string[];
}

export interface PriceSnapshotRow {
  source_model_id: string;
  vendor?: string;
  released_at?: string | null;
  input_usd_per_mtok: number | null;
  cached_input_usd_per_mtok: number | null;
  cache_write_usd_per_mtok: number | null;
  output_usd_per_mtok: number | null;
}

export interface PriceSnapshot {
  id: string;
  source_id: string;
  content_hash: string;
  fetched_at: string;
  checked_at: string;
  run_id: string | null;
  dismissed_at: string | null;
  rows?: PriceSnapshotRow[];
}

export interface PriceSnapshotState {
  snapshot: PriceSnapshot | null;
  candidate_count: number;
  retained: number;
  reminder: boolean;
}

export interface PriceSnapshotRefresh extends PriceSnapshotState {
  changed: boolean;
}

async function readList<T>(path: `/${string}`, signal?: AbortSignal): Promise<T[]> {
  const result = await apiRequest<ListResponse<T>>(path, { signal });
  if (!Array.isArray(result.data)) throw new ApiError(502, "invalid_response", "列表响应格式无效");
  return result.data;
}

export const modelRoutesApi = {
  list: (signal?: AbortSignal) => readList<ModelRoute>("/model-routes", signal),
  create: (body: ModelRouteInput) =>
    apiRequest<ModelRoute>("/model-routes", { method: "POST", body }),
  update: (id: string, body: ModelRouteInput) =>
    apiRequest<ModelRoute>(`/model-routes/${encodeURIComponent(id)}`, { method: "PUT", body }),
  remove: (id: string) =>
    apiRequest<void>(`/model-routes/${encodeURIComponent(id)}`, { method: "DELETE" }),
  /** 用完整 id 序列一次提交该作用域的整段顺序；失败由服务端整段回滚。 */
  reorder: async (upstreamId: string | null, routeIds: string[]) => {
    const result = await apiRequest<ListResponse<ModelRoute>>("/model-routes/reorder", {
      method: "POST",
      body: { upstream_id: upstreamId, route_ids: routeIds },
    });
    if (!Array.isArray(result.data))
      throw new ApiError(502, "invalid_response", "重排响应格式无效");
    return result.data;
  },
  preview: (requested_model: string) =>
    apiRequest<RoutePreview>("/model-routes/preview", {
      method: "POST",
      body: { requested_model },
    }),
};

export const catalogApi = {
  get: (upstreamId: string, signal?: AbortSignal) =>
    apiRequest<CatalogView>(`/upstreams/${encodeURIComponent(upstreamId)}/models/catalog`, {
      signal,
    }),
  sync: (upstreamId: string) =>
    apiRequest<CatalogSyncRun>(`/upstreams/${encodeURIComponent(upstreamId)}/models/sync`, {
      method: "POST",
    }),
  syncAll: () =>
    apiRequest<ListResponse<CatalogSyncBatchItem>>("/upstreams/models/sync", {
      method: "POST",
    }).then((result) => {
      if (!Array.isArray(result.data))
        throw new ApiError(502, "invalid_response", "同步响应格式无效");
      return result.data;
    }),
  run: (upstreamId: string, runId: string) =>
    apiRequest<CatalogSyncRun>(
      `/upstreams/${encodeURIComponent(upstreamId)}/model-sync-runs/${encodeURIComponent(runId)}`,
    ),
  importModel: (upstreamId: string, body: CatalogImportInput) =>
    apiRequest<CatalogImportResult>(`/upstreams/${encodeURIComponent(upstreamId)}/models/import`, {
      method: "POST",
      body,
    }),
};

export const upstreamPolicyApi = {
  get: (upstreamId: string, signal?: AbortSignal) =>
    apiRequest<UpstreamPolicy>(`/upstreams/${encodeURIComponent(upstreamId)}/model-policy`, {
      signal,
    }),
  update: (upstreamId: string, body: UpstreamPolicyInput) =>
    apiRequest<UpstreamPolicy>(`/upstreams/${encodeURIComponent(upstreamId)}/model-policy`, {
      method: "PUT",
      body,
    }),
};

export const pricesApi = {
  list: (signal?: AbortSignal) => readList<PriceProfile>("/prices", signal),
  timelines: (signal?: AbortSignal) => readList<PriceTimeline>("/pricing/timelines", signal),
  timeline: (modelId: string, upstreamId?: string, signal?: AbortSignal) =>
    apiRequest<PriceTimeline>(
      upstreamId
        ? `/upstreams/${encodeURIComponent(upstreamId)}/models/${encodeURIComponent(modelId)}/price-timeline`
        : `/models/${encodeURIComponent(modelId)}/price-timeline`,
      { signal },
    ),
  saveTimeline: (modelId: string, body: PriceTimelineInput, upstreamId?: string) =>
    apiRequest<PriceTimeline>(
      upstreamId
        ? `/upstreams/${encodeURIComponent(upstreamId)}/models/${encodeURIComponent(modelId)}/price-timeline`
        : `/models/${encodeURIComponent(modelId)}/price-timeline`,
      { method: "PUT", body },
    ),
  recalc: (body: RecalcRequest) =>
    apiRequest<RecalcBatch>("/pricing/recalc", { method: "POST", body }),
  recalcBatches: (signal?: AbortSignal) => readList<RecalcBatch>("/pricing/recalc/batches", signal),
  recalcBatch: (batchId: string, signal?: AbortSignal) =>
    apiRequest<RecalcBatch>(`/pricing/recalc/batches/${encodeURIComponent(batchId)}`, { signal }),
  cancelRecalc: (batchId: string) =>
    apiRequest<RecalcBatch>(`/pricing/recalc/batches/${encodeURIComponent(batchId)}/cancel`, {
      method: "POST",
    }),
  retryRecalc: (batchId: string) =>
    apiRequest<RecalcBatch>(`/pricing/recalc/batches/${encodeURIComponent(batchId)}/retry`, {
      method: "POST",
    }),
  sources: (signal?: AbortSignal) => readList<PriceSource>("/price-sources", signal),
  snapshotState: (signal?: AbortSignal) =>
    apiRequest<PriceSnapshotState>("/price-snapshots", { signal }),
  refreshSnapshot: () =>
    apiRequest<PriceSnapshotRefresh>("/price-snapshots/refresh", { method: "POST" }),
  snapshotUpdates: (snapshotId: string, signal?: AbortSignal) =>
    apiRequest<PriceSyncRun>(`/price-snapshots/${encodeURIComponent(snapshotId)}/updates`, {
      signal,
    }),
  applySnapshot: (snapshotId: string, body: PriceApplyInput) =>
    apiRequest<PriceSyncRun>(`/price-snapshots/${encodeURIComponent(snapshotId)}/apply`, {
      method: "POST",
      body,
    }),
  dismissSnapshot: (snapshotId: string) =>
    apiRequest<void>(`/price-snapshots/${encodeURIComponent(snapshotId)}/dismiss`, {
      method: "POST",
    }),
  updateProfile: (upstreamId: string, modelId: string, body: PriceProfileInput) =>
    apiRequest<PriceProfile>(
      `/upstreams/${encodeURIComponent(upstreamId)}/models/${encodeURIComponent(modelId)}/price`,
      { method: "PUT", body },
    ),
  removeProfile: (upstreamId: string, modelId: string, confirmLocked = false) =>
    apiRequest<void>(
      `/upstreams/${encodeURIComponent(upstreamId)}/models/${encodeURIComponent(modelId)}/price?confirm_locked=${confirmLocked}`,
      { method: "DELETE" },
    ),
};

/** One ledger scope: the global scope or one upstream override. */
export interface LedgerScopeSummary {
  upstream_id: string | null;
  scope: "global" | "upstream";
  current: Billing | null;
  price_revision_id: string | null;
  locked: boolean;
  /** The controlled source row this scope is mapped to, if any. */
  source_id: string | null;
  source_model_id: string | null;
  updated_at: string | null;
}

/**
 * A shared pricing identity. Lock and `pricing_version` are ledger-level; the
 * global scope summary travels with the list so a row can show the price the
 * ledger actually prices at.
 */
export interface Ledger {
  ledger_id: string;
  name: string;
  locked: boolean;
  pricing_version: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  archived_by?: string | null;
  archive_reason?: string | null;
  bound_model_count: number;
  scope_count: number;
  mapping_count: number;
  global_scope?: LedgerScopeSummary | null;
}

/** `GET /api/price-ledgers/{ledger_id}`: the ledger plus every scope. */
export interface LedgerDetail {
  ledger: Ledger;
  scopes: LedgerScopeSummary[];
}

export interface LedgerCreateInput {
  name: string;
  /** Create the ledger and bind this model in one transaction. */
  bind_model_id?: string;
}

/** A scope's at-most-one controlled source row. */
export interface SourceMapping {
  ledger_id: string;
  upstream_id: string | null;
  source_id: string;
  source_model_id: string;
  updated_at: string;
}

export interface SourceMappingInput {
  source_id: string;
  source_model_id: string;
}

function scopeQuery(upstreamId?: string | null): string {
  return upstreamId ? `?upstream_id=${encodeURIComponent(upstreamId)}` : "";
}

/**
 * Shared price ledgers. A ledger is archived, never purged: its revisions and
 * timeline segments are immutable price history.
 */
export const priceLedgersApi = {
  list: (signal?: AbortSignal) => readList<Ledger>("/price-ledgers", signal),
  get: (ledgerId: string, signal?: AbortSignal) =>
    apiRequest<LedgerDetail>(`/price-ledgers/${encodeURIComponent(ledgerId)}`, { signal }),
  create: (body: LedgerCreateInput) =>
    apiRequest<Ledger>("/price-ledgers", { method: "POST", body }),
  rename: (ledgerId: string, name: string) =>
    apiRequest<Ledger>(`/price-ledgers/${encodeURIComponent(ledgerId)}`, {
      method: "PATCH",
      body: { name },
    }),
  /** `DELETE` is archive, not a hard delete. */
  remove: (ledgerId: string, reason = "") =>
    apiRequest<void>(`/price-ledgers/${encodeURIComponent(ledgerId)}`, {
      method: "DELETE",
      body: { reason },
    }),
  archive: (ledgerId: string, reason = "") =>
    apiRequest<void>(`/price-ledgers/${encodeURIComponent(ledgerId)}/archive`, {
      method: "POST",
      body: { reason },
    }),
  restore: (ledgerId: string) =>
    apiRequest<Ledger>(`/price-ledgers/${encodeURIComponent(ledgerId)}/restore`, {
      method: "POST",
    }),
  lock: (ledgerId: string) =>
    apiRequest<Ledger>(`/price-ledgers/${encodeURIComponent(ledgerId)}/lock`, {
      method: "POST",
    }),
  unlock: (ledgerId: string) =>
    apiRequest<Ledger>(`/price-ledgers/${encodeURIComponent(ledgerId)}/unlock`, {
      method: "POST",
    }),
  mappings: (ledgerId: string, upstreamId?: string | null, signal?: AbortSignal) =>
    readList<SourceMapping>(
      `/price-ledgers/${encodeURIComponent(ledgerId)}/source-mapping${scopeQuery(upstreamId)}`,
      signal,
    ),
  /** Replaces the scope mapping; it never rewrites prices by itself. */
  setMapping: async (
    ledgerId: string,
    upstreamId: string | null | undefined,
    body: SourceMappingInput,
  ) => {
    const result = await apiRequest<ListResponse<SourceMapping>>(
      `/price-ledgers/${encodeURIComponent(ledgerId)}/source-mapping${scopeQuery(upstreamId)}`,
      { method: "PUT", body },
    );
    if (!Array.isArray(result.data))
      throw new ApiError(502, "invalid_response", "价格源映射响应格式无效");
    return result.data;
  },
  deleteMapping: (ledgerId: string, upstreamId?: string | null) =>
    apiRequest<void>(
      `/price-ledgers/${encodeURIComponent(ledgerId)}/source-mapping${scopeQuery(upstreamId)}`,
      { method: "DELETE" },
    ),
};

export interface PriceSourceCatalog {
  source_id: string;
  fetched_at: string;
  vendors: string[];
  data: SourceModel[];
}

/** One controlled source row a ledger scope can be mapped to. */
export interface SourceModel {
  source_model_id: string;
  vendor: string;
  released_at: string | null;
  deprecated_at: string | null;
  billing: Billing;
  model_id: string;
  installed: boolean;
  synced: boolean;
  web_search_usd_per_call?: number | null;
  cache_write_1h_usd_per_mtok?: number | null;
  price_note?: string;
}

export interface SourceModelInstall {
  source_model_id: string;
  model_id: string;
  outcome: "created" | "exists" | "conflict";
  reason?: string;
}

export interface PriceSourceInstall {
  source_id: string;
  data: SourceModelInstall[];
}

export interface PriceSourceCatalogQuery {
  q?: string;
  vendor?: string;
}

export const priceSourceCatalogApi = {
  list: (sourceId: string, query: PriceSourceCatalogQuery = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (query.q) params.set("q", query.q);
    if (query.vendor) params.set("vendor", query.vendor);
    const suffix = params.size ? `?${params.toString()}` : "";
    return apiRequest<PriceSourceCatalog>(
      `/price-sources/${encodeURIComponent(sourceId)}/models${suffix}`,
      { signal },
    );
  },
  install: (sourceId: string, sourceModelIDs: string[]) =>
    apiRequest<PriceSourceInstall>(
      `/price-sources/${encodeURIComponent(sourceId)}/models/install`,
      { method: "POST", body: { source_model_ids: sourceModelIDs } },
    ),
  clearSync: (sourceId: string, sourceModelIDs: string[]) =>
    apiRequest<{ source_id: string; cleared: number }>(
      `/price-sources/${encodeURIComponent(sourceId)}/models/unsync`,
      { method: "POST", body: { source_model_ids: sourceModelIDs } },
    ),
};

export interface ConversationAffinityKey {
  downstream_key_id: string;
  prompt_cache_key: string;
}

export interface ConversationAffinityFallback {
  upstream_id: string;
  upstream_name?: string;
  updated_at: string;
}

export interface ConversationAffinityBinding {
  resolved_model_id: string;
  requested_model: string;
  upstream_id: string;
  upstream_name?: string;
  source: "automatic" | "manual_seed";
  generation: number;
  created_at: string;
  updated_at: string;
  last_used_at: string;
}

export interface ConversationAffinityDetail {
  downstream_key_id: string;
  epoch: number;
  fallback: ConversationAffinityFallback | null;
  bindings: ConversationAffinityBinding[];
  usage?: ConversationAffinityUsage;
}

export interface ConversationAffinityUsage {
  window: string;
  requests: number;
  success_requests: number;
  failure_requests: number;
  total_tokens: number;
  input_tokens: number;
  cached_input_tokens: number;
  cached_input_tokens_paired: number;
  input_tokens_paired: number;
  cache_write_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cost_usd: number | null;
  cost_known_requests: number;
  first_at: string | null;
  last_at: string | null;
  models: string[];
}

function affinityPath(key: ConversationAffinityKey, suffix = "") {
  // WHATWG URL parsing collapses dot segments, including percent-encoded
  // forms, so these keys cannot be represented as a path segment.
  if (key.prompt_cache_key === "." || key.prompt_cache_key === "..") {
    throw new Error("dot-only prompt cache keys cannot be addressed by path");
  }
  return `/affinity-bindings/${encodeURIComponent(key.downstream_key_id)}/${encodeURIComponent(key.prompt_cache_key)}${suffix}` as `/${string}`;
}

export const conversationAffinityApi = {
  /**
   * Scoped call history of one conversation. The affinity key travels as path
   * segments only, never as a query parameter, header or body: the URL of a
   * conversation deep link already carries the raw key, so a second copy would
   * leak it into logs, proxies and `Referer`-style telemetry for no gain.
   */
  requestsPath: (key: ConversationAffinityKey, cursor: string | null, limit: number) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (cursor) params.set("cursor", cursor);
    return `${affinityPath(key, "/requests")}?${params}` as `/${string}`;
  },
  get: (key: ConversationAffinityKey, window?: string, signal?: AbortSignal) => {
    const suffix = window ? `?window=${encodeURIComponent(window)}` : "";
    return apiRequest<ConversationAffinityDetail>(`${affinityPath(key)}${suffix}`, { signal });
  },
  bind: (key: ConversationAffinityKey, upstreamId: string) =>
    apiRequest<ConversationAffinityDetail>(affinityPath(key, "/fallback"), {
      method: "PUT",
      body: { upstream_id: upstreamId },
    }),
  clear: (key: ConversationAffinityKey) =>
    apiRequest<ConversationAffinityDetail>(affinityPath(key, "/fallback"), { method: "DELETE" }),
  reset: (key: ConversationAffinityKey) =>
    apiRequest<ConversationAffinityDetail>(affinityPath(key, "/reset"), { method: "POST" }),
};
