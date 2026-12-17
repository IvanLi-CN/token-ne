import { apiRequest } from "../../lib/api";
import type { RequestCompressionAlgorithm } from "../../lib/compression";
import { listData } from "../models/api";
/** 上游模型绑定：上游模型 ID 原样发往上游，`model_id` 是它服务的系统模型。 */
export interface Capability {
  upstream_model_id: string;
  model_id: string;
  /** null inherits the upstream tier; a value is an explicit override. */
  tier: UpstreamTier | null;
}
export interface UpstreamModelFetch {
  data: string[];
}
/** Default values a demo preset may seed into the create form. */
export type WireProtocol = "openai_chat_completions" | "openai_responses";

/** 上游兼容覆盖：由 core 在出站请求上执行的通用字段，不含 per-provider 代码。 */
export interface UpstreamCompatibility {
  /** 按端点种类替换默认的 `/v1/...` 追加路径。 */
  endpoint_paths?: Record<string, string>;
  request_headers?: Record<string, string>;
  body_defaults?: Record<string, unknown>;
  rewrite_ops?: UpstreamRewriteOp[];
  transform_options?: UpstreamTransformOptions;
  session_header?: UpstreamSessionHeader;
}

export interface UpstreamRewriteOp {
  op: "set" | "set_if_absent" | "delete" | "rename" | "copy";
  path?: string;
  from?: string;
  to?: string;
  value?: unknown;
  when?: UpstreamRewriteWhen;
}

export interface UpstreamRewriteWhen {
  path: string;
  exists?: boolean;
  equals?: unknown;
  not_equals?: unknown;
}

export interface UpstreamTransformOptions {
  reasoning_effort_map?: Record<string, string>;
  max_tokens_field?: string;
  response_format_downgrade?: boolean;
  tool_choice_auto?: boolean;
  developer_to_system?: boolean;
  force_array_stop?: boolean;
  merge_consecutive_tool_calls?: boolean;
  user_id_normalize?: boolean;
  request_id_fallback?: boolean;
}

export interface UpstreamSessionHeader {
  name: string;
  source: "affinity" | "uuid";
  hash: boolean;
}

/** 控制面预设目录的一项；只在上游编辑器里作为模板，保存后上游持有具体字段。 */
export interface ProviderPreset {
  id: string;
  label: string;
  base_url: string;
  auth_style: "bearer" | "api_key";
  wire_protocol?: WireProtocol | null;
  compatibility?: UpstreamCompatibility | null;
  docs_url?: string;
  test_model?: string;
  required_capabilities?: string[];
}

export interface ProviderCatalog {
  version: number;
  data: ProviderPreset[];
}

export type UpstreamTier = "primary" | "standard" | "last_resort" | "blocked" | "disabled";

export interface UpstreamDraft {
  name?: string;
  base_url?: string;
  api_key?: string;
  wire_protocol?: WireProtocol | null;
}
export interface UpstreamSource {
  type: "manual" | "hub_companion" | "system_api_key";
  system_api_key_id?: string;
  system_api_key_name?: string;
  hub_key_id?: string;
  hub_key_name?: string;
  hub_project_id?: string;
  hub_listing_id?: string | null;
  hub_channel_ids?: string[];
  hub_model_ids?: string[];
  imported?: boolean;
}
/** 从出站代理池挑成员的策略；服务端缺省按 `sticky`。 */
export type EgressSelection = "sticky" | "lru" | "load_balance";
export interface UpstreamInput {
  name: string;
  kind: "api_key";
  base_url: string;
  auth_style: "bearer" | "api_key";
  /** 固定上游线协议；null 或省略表示沿用下游端点协议。 */
  wire_protocol?: WireProtocol | null;
  enabled: boolean;
  /** 手工路由档位；省略时服务端按 enabled 兼容映射。 */
  tier?: UpstreamTier;
  connect_timeout_ms?: number;
  first_byte_timeout_ms?: number;
  idle_timeout_ms?: number;
  /** 生图端点对同一上游的尝试上限，含首次；1 表示不重试。更新时必须显式给出。 */
  image_max_attempts?: number;
  /** 出站代理池；空数组或省略表示直连。池非空时永不回退直连。 */
  egress_proxy_ids?: string[];
  /** 从池中挑成员的策略；对空池无意义。 */
  egress_selection?: EgressSelection;
  /** 请求压缩策略覆盖；null 表示继承全局默认。 */
  request_compression_algorithm?: RequestCompressionAlgorithm | null;
  /** 保存时的预设模板 id；只是管理面元数据，core 忽略。 */
  provider_preset?: string | null;
  /** 兼容覆盖；null 或省略表示清空。 */
  compatibility?: UpstreamCompatibility | null;
  models: Capability[];
  source?: UpstreamSource;
}
export interface Upstream extends UpstreamInput {
  id: string;
  /** 服务端总是返回这两个字段；空数组表示直连。 */
  egress_proxy_ids: string[];
  egress_selection: EgressSelection;
  api_key_hint?: string | null;
  /** 第二期响应返回；一期响应省略。 */
  capabilities_revision?: number;
  created_at: string;
  updated_at: string;
}
/** 回收站行：归档字段与子表/引用计数只在 state=archived 列表返回。 */
export interface UpstreamTrash extends Upstream {
  archived_at: string | null;
  archived_by: string | null;
  archive_reason: string | null;
  binding_count: number;
  route_count: number;
  price_override_count: number;
  egress_proxy_names: string[];
  external_reference_count: number;
}
export interface UpstreamArchiveActionInput {
  reason?: string | null;
}
export interface UpstreamUpdate extends UpstreamInput {
  api_key?: string | null;
  capabilities_revision?: number;
}
export interface TestResult {
  ok: boolean;
  status: number | null;
  duration_ms: number;
  error?: string | null;
}
export const upstreamsApi = {
  list: (signal?: AbortSignal) => listData<Upstream>("/upstreams", signal),
  names: (ids: string[], signal: AbortSignal) =>
    listData<Pick<Upstream, "id" | "name">>(
      `/upstreams/names?${new URLSearchParams(ids.map((id) => ["id", id]))}`,
      signal,
    ),
  providers: (signal?: AbortSignal) =>
    apiRequest<ProviderCatalog>("/upstream-providers", { signal }),
  listArchived: (signal?: AbortSignal) =>
    listData<UpstreamTrash>("/upstreams?state=archived", signal),
  get: (id: string) => apiRequest<Upstream>(`/upstreams/${encodeURIComponent(id)}`),
  create: (body: UpstreamInput & { api_key: string }) =>
    apiRequest<Upstream>("/upstreams", { method: "POST", body }),
  update: (id: string, body: UpstreamUpdate) =>
    apiRequest<Upstream>(`/upstreams/${encodeURIComponent(id)}`, { method: "PUT", body }),
  setTier: (
    upstreamId: string,
    modelId: string,
    body: { tier: UpstreamTier | null; capabilities_revision: number },
  ) =>
    apiRequest<Upstream>(
      `/upstreams/${encodeURIComponent(upstreamId)}/models/${encodeURIComponent(modelId)}/tier`,
      { method: "PUT", body },
    ),
  archive: (id: string, body?: UpstreamArchiveActionInput) =>
    apiRequest<void>(`/upstreams/${encodeURIComponent(id)}/archive`, { method: "POST", body }),
  restore: (id: string, body?: UpstreamArchiveActionInput) =>
    apiRequest<void>(`/upstreams/${encodeURIComponent(id)}/restore`, { method: "POST", body }),
  purge: (id: string, body?: UpstreamArchiveActionInput) =>
    apiRequest<void>(`/upstreams/${encodeURIComponent(id)}/purge`, { method: "POST", body }),
  /** 读取上游 `GET /v1/models`；不写库。编辑态传 `upstream_id` 复用已保存的密钥。 */
  fetchModels: (body: {
    base_url: string;
    auth_style: string;
    api_key?: string | null;
    upstream_id?: string;
  }) => apiRequest<UpstreamModelFetch>("/upstreams/models/fetch", { method: "POST", body }),
  test: (id: string) =>
    apiRequest<TestResult>(`/upstreams/${encodeURIComponent(id)}/test`, { method: "POST" }),
};

// ---------------------------------------------------------------------------
// 出站代理（FR-25）。凭据只写不读：响应只有 has_credentials。
// ---------------------------------------------------------------------------

export type EgressProtocol = "http" | "socks5" | "shadowsocks" | "vmess" | "vless" | "trojan";
export type EgressTransportNetwork = "tcp" | "ws" | "grpc" | "httpupgrade" | "xhttp";
export type EgressXHTTPMode = "auto" | "packet-up" | "stream-up" | "stream-one";
export type EgressTLSMode = "none" | "tls" | "reality";
export type EgressSource = "manual" | "subscription";
export type EgressSourceState = "active" | "missing";
export type EgressRuntimeState = "pending" | "swapping" | "ready" | "degraded" | "disabled";
export type EgressSwapPhase =
  | "staged_added"
  | "route_staged"
  | "old_removed"
  | "stable_added"
  | "route_stable";

/** transport 是封闭集合：控制面按协议拒绝未知字段，未知传输返回 422。 */
export interface EgressTransportOptions {
  network?: EgressTransportNetwork;
  host?: string;
  path?: string;
  service_name?: string;
  /** 仅 xhttp：auto（默认）、packet-up、stream-up、stream-one。 */
  mode?: EgressXHTTPMode;
  /** 仅 xhttp：Xray SplitHTTP 的 extra，例如 xmux 连接复用参数。 */
  extra?: Record<string, unknown>;
}

/** TLS 选项同样是封闭集合；reality 另要求 server_name、public_key 与 short_id。 */
export interface EgressTLSOptions {
  /** 控制面与 Xray 渲染器共用的字段名是 mode（none|tls|reality）。 */
  mode?: EgressTLSMode;
  server_name?: string;
  allow_insecure?: boolean;
  alpn?: string[];
  fingerprint?: string;
  public_key?: string;
  short_id?: string;
  spider_x?: string;
}

export interface EgressProxy {
  id: string;
  name: string;
  source: EgressSource;
  subscription_id?: string | null;
  /** 订阅中的原始显示名；管理员只在 `name` 上编辑本地别名。 */
  source_name?: string | null;
  source_state: EgressSourceState;
  last_seen_at?: string | null;
  protocol: EgressProtocol;
  server: string;
  port: number;
  transport: EgressTransportOptions;
  tls: EgressTLSOptions;
  /** 管理员期望的启用状态。 */
  enabled: boolean;
  /** 控制面计算后的有效路由资格。 */
  effective_enabled: boolean;
  runtime_state: EgressRuntimeState;
  swap_phase?: EgressSwapPhase | null;
  /** 从未启用或绑定、尚未分配端口时为 null。 */
  inbound_port: number | null;
  last_error?: string | null;
  has_credentials: boolean;
  created_at: string;
  updated_at: string;
}

export interface EgressProxyInput {
  name: string;
  protocol: EgressProtocol;
  server: string;
  port: number;
  transport?: EgressTransportOptions;
  tls?: EgressTLSOptions;
  /** 省略保留、null 清除、对象替换；明文只出现在这一次请求里。 */
  credentials?: Record<string, string> | null;
  enabled: boolean;
}

export interface EgressProxyTestResult {
  ok: boolean;
  status: number | null;
  duration_ms: number;
  error_class: string | null;
}

export const egressApi = {
  list: (signal?: AbortSignal) => listData<EgressProxy>("/egress-proxies", signal),
  create: (body: EgressProxyInput) =>
    apiRequest<EgressProxy>("/egress-proxies", { method: "POST", body }),
  update: (id: string, body: EgressProxyInput) =>
    apiRequest<EgressProxy>(`/egress-proxies/${encodeURIComponent(id)}`, { method: "PUT", body }),
  remove: (id: string) =>
    apiRequest<void>(`/egress-proxies/${encodeURIComponent(id)}`, { method: "DELETE" }),
  test: (id: string) =>
    apiRequest<EgressProxyTestResult>(`/egress-proxies/${encodeURIComponent(id)}/test`, {
      method: "POST",
    }),
};
