use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

// 不派生 Debug，防止配置内的上游和控制面凭据进入日志。
#[derive(Clone, Serialize, Deserialize)]
pub struct Config {
    pub protocol_version: u32,
    pub config_schema_version: u32,
    pub instance_id: String,
    pub revision: u64,
    pub issued_at: String,
    pub features: Features,
    /// 全局请求压缩级别；上游只覆盖算法。
    #[serde(default)]
    pub request_compression_level: RequestCompressionLevel,
    pub downstream_keys: Vec<DownstreamKey>,
    pub models: Vec<Model>,
    pub upstreams: Vec<Upstream>,
    #[serde(default)]
    pub egress_proxies: Vec<EgressProxy>,
    pub upstream_models: Vec<UpstreamModel>,
    #[serde(default)]
    pub model_routes: Vec<ModelRoute>,
    #[serde(default)]
    pub upstream_policies: Vec<UpstreamPolicy>,
    pub retry: Retry,
    pub status_rewrite: StatusRewrite,
    pub usage: Usage,
    pub limits: Limits,
    /// 手动修复产生的单调亲和纪元；手动操作后旧核缓存失效。
    #[serde(default)]
    pub affinity_manual_epoch: u64,
    /// 自动档位移交阈值；缺失表示功能引入前的行为。
    #[serde(default)]
    pub affinity_preferences: Option<AffinityPreferences>,
    /// 管理员保存的放宽出站策略；缺失时沿用部署环境变量。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present"
    )]
    pub upstream_egress: Option<UpstreamEgress>,
}

/// A present `null` is not the same as an absent override: it would silently
/// fall back to the deployment default while the publisher believed a policy
/// was in force. Reject it at the config boundary.
fn deserialize_present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    match Option::<T>::deserialize(deserializer)? {
        Some(value) => Ok(Some(value)),
        None => Err(<D::Error as serde::de::Error>::custom("must be an object")),
    }
}

/// 系统设置下发的上游出站策略。字段存在即覆盖部署默认值。
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct UpstreamEgress {
    pub allow_insecure: bool,
}

/// Global automatic tier-handover thresholds. The block is an incremental
/// optional snapshot field: absence preserves the pre-preference behavior.
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct AffinityPreferences {
    pub last_resort_max_context_tokens: u64,
    pub standard_max_context_tokens: u64,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Features {
    pub chat_completions: bool,
    pub responses: bool,
    pub embeddings: bool,
    pub stream_usage_injection: bool,
    pub status_rewrite: bool,
    #[serde(default)]
    pub model_name_routing: bool,
    #[serde(default)]
    pub upstream_model_policy: bool,
    #[serde(default)]
    pub egress_proxy: bool,
    /// 出站代理池能力；未声明它的核心只会收到单值 `egress_proxy_id` 形状。
    #[serde(default)]
    pub egress_proxy_pool: bool,
    /// 生图端点能力开关；控制面只为声明 `images` 的核心发布 true。
    #[serde(default)]
    pub images: bool,
    /// 请求/响应 HTTP 压缩能力；旧核心缺省为 false。
    #[serde(default)]
    pub http_compression: bool,
    /// 上游线协议转换能力；非空 `wire_protocol` 依赖该标记。
    #[serde(default)]
    pub protocol_conversion: bool,
    /// 生图尝试预算能力；未声明的核心只能收到 `image_max_attempts` 为 1 的快照。
    #[serde(default)]
    pub image_attempt_budget: bool,
    #[serde(default)]
    pub conversation_affinity: bool,
    /// 端点路径覆盖能力；非空 `compatibility.endpoint_paths` 依赖该标记。
    #[serde(default)]
    pub upstream_endpoint_paths: bool,
    /// 网关生成请求头覆盖能力；非空 `compatibility.request_headers` 依赖该标记。
    #[serde(default)]
    pub upstream_request_headers: bool,
    /// 请求体默认值能力；非空 `compatibility.body_defaults` 依赖该标记。
    #[serde(default)]
    pub upstream_body_defaults: bool,
    /// 声明式重写与通用变换能力；`rewrite_ops` 或 `transform_options` 依赖该标记。
    #[serde(default)]
    pub upstream_rewrite_ops: bool,
    /// 会话头派生能力；非空 `compatibility.session_header` 依赖该标记。
    #[serde(default)]
    pub upstream_session_header: bool,
    /// 路由轨迹能力开关；控制面只在核心声明且功能启用时发布 true。
    #[serde(default)]
    pub route_trace: bool,
    /// 放宽出站策略能力；快照携带 `upstream_egress` 时必须为 true。
    #[serde(default)]
    pub upstream_insecure_egress: bool,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct DownstreamKey {
    pub id: String,
    pub name: String,
    pub sha256: String,
    pub enabled: bool,
    pub allowed_models: Vec<String>,
    pub max_inflight: u64,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Model {
    pub model_id: String,
    pub enabled: bool,
    #[serde(default)]
    pub kind: ModelKind,
    pub shutdown_date: Option<String>,
    // OpenAI 目录的 `created` 取自模型创建时间（Unix 秒）；缺失时按 0 发布。
    pub created_at: Option<i64>,
    pub billing: Billing,
}
#[derive(Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ModelKind {
    #[default]
    Chat,
    Image,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Billing {
    // Option 本身接受缺失，使用自定义反序列化要求三个 nullable 字段显式出现。
    #[serde(deserialize_with = "required_nullable")]
    pub input_usd_per_mtok: Option<f64>,
    #[serde(deserialize_with = "required_nullable")]
    pub cached_input_usd_per_mtok: Option<f64>,
    #[serde(deserialize_with = "required_nullable")]
    pub output_usd_per_mtok: Option<f64>,
}
fn required_nullable<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<f64>, D::Error> {
    Option::deserialize(d)
}
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AuthStyle {
    Bearer,
    ApiKey,
}

/// Manual routing tier for one upstream. The order is the automatic candidate
/// order: primary, standard, last_resort. blocked and disabled never become
/// candidates; blocked keeps catalog sync, disabled stops it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpstreamTier {
    Primary,
    #[default]
    Standard,
    LastResort,
    Blocked,
    Disabled,
}

impl UpstreamTier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Primary => "primary",
            Self::Standard => "standard",
            Self::LastResort => "last_resort",
            Self::Blocked => "blocked",
            Self::Disabled => "disabled",
        }
    }

    pub fn rank(self) -> u8 {
        match self {
            Self::Primary => 0,
            Self::Standard => 1,
            Self::LastResort => 2,
            Self::Blocked => 3,
            Self::Disabled => 4,
        }
    }

    pub fn routable(self) -> bool {
        matches!(self, Self::Primary | Self::Standard | Self::LastResort)
    }
}
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RequestCompressionAlgorithm {
    Follow,
    #[default]
    Identity,
    Gzip,
    Deflate,
    Zstd,
}
impl RequestCompressionAlgorithm {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Follow => "follow",
            Self::Identity => "identity",
            Self::Gzip => "gzip",
            Self::Deflate => "deflate",
            Self::Zstd => "zstd",
        }
    }
}
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RequestCompressionLevel {
    Fast,
    #[default]
    Balanced,
    Best,
}
impl RequestCompressionLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fast => "fast",
            Self::Balanced => "balanced",
            Self::Best => "best",
        }
    }
}

/// 上游声明的固定线协议；缺失表示沿用下游端点协议与路径。
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WireProtocol {
    OpenaiChatCompletions,
    OpenaiResponses,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Upstream {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub auth_style: AuthStyle,
    pub api_key: String,
    pub enabled: bool,
    /// Canonical tier. Schema 2 snapshots omit it and fall back to `enabled`;
    /// schema 3 snapshots always carry it.
    #[serde(default)]
    pub tier: Option<UpstreamTier>,
    pub connect_timeout_ms: Option<u64>,
    pub first_byte_timeout_ms: Option<u64>,
    pub idle_timeout_ms: Option<u64>,
    #[serde(default)]
    pub wire_protocol: Option<WireProtocol>,
    #[serde(default)]
    pub egress_proxy_id: Option<String>,
    /// 出站代理池：空表示直连；非空时永不回退直连，单个成员不可用只让该成员
    /// 退出选择窗口。控制面按核心能力在两种形状中选一个，二者互斥。
    #[serde(default)]
    pub egress_proxy_ids: Vec<String>,
    /// 从池中挑成员的策略；缺失按 `sticky`。只有声明 `egress_proxy_pool` 的
    /// 快照才允许携带，因此用 `Option` 区分「未携带」与显式的 `sticky`。
    #[serde(default)]
    pub egress_selection: Option<EgressSelection>,
    #[serde(default)]
    pub request_compression_algorithm: RequestCompressionAlgorithm,
    /// 该上游允许图像端点对同一候选发起的最大尝试次数，含首次；1 表示不重试。
    #[serde(default = "default_image_max_attempts")]
    pub image_max_attempts: u32,
    /// 控制面预设写入的通用兼容覆盖；core 只按数据执行，不识别厂商。
    #[serde(default)]
    pub compatibility: Option<Compatibility>,
}

impl Upstream {
    /// 该上游的出站代理池成员。单值形状等价于一成员池，因此两种形状走同一条
    /// 选路路径。返回迭代器，热路径不为直连上游分配容器。
    pub fn egress_pool(&self) -> impl Iterator<Item = &str> {
        let ids = if !self.egress_proxy_ids.is_empty() {
            self.egress_proxy_ids.as_slice()
        } else {
            self.egress_proxy_id.as_slice()
        };
        ids.iter().map(String::as_str)
    }

    /// 该上游是否绑定了池成员（任一形状）。
    pub fn has_egress_pool(&self) -> bool {
        !self.egress_proxy_ids.is_empty() || self.egress_proxy_id.is_some()
    }

    /// 未携带选择策略时按 `sticky` 执行。
    pub fn egress_selection(&self) -> EgressSelection {
        self.egress_selection.unwrap_or_default()
    }

    pub fn tier(&self) -> UpstreamTier {
        self.tier.unwrap_or(if self.enabled {
            UpstreamTier::Standard
        } else {
            UpstreamTier::Disabled
        })
    }

    pub fn routable(&self) -> bool {
        self.tier().routable()
    }
}
fn default_image_max_attempts() -> u32 {
    1
}

/// 上游兼容覆盖。字段集是封闭的：未知字段必须在解析时失败，不能被静默忽略。
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Compatibility {
    #[serde(default, deserialize_with = "null_or_default")]
    pub endpoint_paths: BTreeMap<String, String>,
    #[serde(default, deserialize_with = "null_or_default")]
    pub request_headers: BTreeMap<String, String>,
    #[serde(default, deserialize_with = "null_or_default")]
    pub body_defaults: BTreeMap<String, Value>,
    #[serde(default, deserialize_with = "null_or_default")]
    pub rewrite_ops: Vec<RewriteOp>,
    #[serde(default)]
    pub transform_options: Option<TransformOptions>,
    #[serde(default)]
    pub session_header: Option<SessionHeader>,
}

/// The control plane decodes JSON null into a nil map, slice or pointer. Accept
/// the same shape so a snapshot it publishes never fails here.
fn null_or_default<'de, D, T>(deserializer: D) -> std::result::Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

/// 一条声明式重写。`path` 用于 set/set_if_absent/delete，`from`/`to` 用于
/// rename/copy；`when` 按顺序在执行前求值。
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RewriteOp {
    pub op: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub from: String,
    #[serde(default)]
    pub to: String,
    #[serde(default, deserialize_with = "deserialize_present_value")]
    pub value: Option<Value>,
    #[serde(default)]
    pub when: Option<RewriteWhen>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RewriteWhen {
    pub path: String,
    #[serde(default, deserialize_with = "deserialize_present_bool")]
    pub exists: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_present_value")]
    pub equals: Option<Value>,
    #[serde(default, deserialize_with = "deserialize_present_value")]
    pub not_equals: Option<Value>,
}

/// A present JSON null is not the same as an absent `exists`; the control plane
/// rejects it, so the core must not silently accept it either.
fn deserialize_present_bool<'de, D>(deserializer: D) -> std::result::Result<Option<bool>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(bool::deserialize(deserializer)?))
}

/// Distinguish a missing field from a present JSON null: the control plane's
/// `json.RawMessage` keeps both apart and a rewrite may legitimately set null.
fn deserialize_present_value<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<Value>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Value::deserialize(deserializer)?))
}

/// 厂商无关的通用变换；全部为可选，缺省不改变请求体。
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TransformOptions {
    #[serde(default)]
    pub reasoning_effort_map: BTreeMap<String, String>,
    #[serde(default)]
    pub max_tokens_field: String,
    #[serde(default)]
    pub response_format_downgrade: bool,
    #[serde(default)]
    pub tool_choice_auto: bool,
    #[serde(default)]
    pub developer_to_system: bool,
    #[serde(default)]
    pub force_array_stop: bool,
    #[serde(default)]
    pub merge_consecutive_tool_calls: bool,
    #[serde(default)]
    pub user_id_normalize: bool,
    #[serde(default)]
    pub request_id_fallback: bool,
}

/// 由现有会话亲和键派生的上游会话头；下游客户端无需发送任何 session header。
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionHeader {
    pub name: String,
    pub source: SessionHeaderSource,
    pub hash: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionHeaderSource {
    Affinity,
    Uuid,
}
/// 从出站代理池挑成员的策略；缺省 `sticky`。
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EgressSelection {
    /// 以上游为作用域：选定后保持，直到连续代理侧失败或该成员不可用。
    #[default]
    Sticky,
    /// 以上游为作用域：每条请求取最久未用的可用且不在冷却的成员。
    Lru,
    /// 以亲和键为作用域：为该键粘住，新键取最久未用的可用且不在冷却的成员。
    LoadBalance,
}

impl EgressSelection {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sticky => "sticky",
            Self::Lru => "lru",
            Self::LoadBalance => "load_balance",
        }
    }
}

/// 出站代理绑定。冻结为封闭字段集：拼错的出站安全字段不能被静默忽略。
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EgressProxy {
    pub id: String,
    pub endpoint: String,
    /// 控制面计算后的有效路由资格；`false` 时不产生候选。
    pub enabled: bool,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct UpstreamModel {
    pub upstream_id: String,
    pub model_id: String,
    // 上游真正上报的模型 ID；请求按它发往上游。
    pub upstream_model_id: String,
    pub enabled: bool,
    /// 绑定档位覆盖；`None` 继承上游档位。schema 4 总是携带该键（null 表示
    /// 继承），schema 2/3 省略它并沿用 `enabled`。
    #[serde(default)]
    pub tier: Option<UpstreamTier>,
}

impl UpstreamModel {
    /// 绑定的有效档位。schema 4 使用绑定覆盖，否则沿用旧 `enabled` 语义。
    pub fn effective_tier(&self, upstream: &Upstream, schema: u32) -> UpstreamTier {
        if schema >= 4 {
            self.tier.unwrap_or_else(|| upstream.tier())
        } else if self.enabled {
            upstream.tier()
        } else {
            UpstreamTier::Disabled
        }
    }
}
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MatchType {
    Exact,
    Glob,
}
/// 名称路由规则。未知字段必须拒绝：拼错的路由字段不能静默失效。
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelRoute {
    pub id: String,
    pub pattern: String,
    pub match_type: MatchType,
    pub target_model_id: String,
    // 作用域：空表示全局；非空表示该上游专属并覆盖全局。
    pub upstream_id: Option<String>,
    // 作用域内的尝试顺序；数组顺序即语义，字段只用于快照自检。
    pub position: u32,
    pub enabled: bool,
    pub description: Option<String>,
}
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PolicyAction {
    Allow,
    Deny,
}
/// 上游承接策略。没有策略行等价于 `allow` 且两个列表为空。
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpstreamPolicy {
    pub upstream_id: String,
    pub default_action: PolicyAction,
    pub allow_patterns: Vec<String>,
    pub deny_patterns: Vec<String>,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Retry {
    pub max_attempts: u32,
    pub retry_statuses: Vec<u16>,
    pub backoff_ms: Vec<u64>,
    pub respect_retry_after: bool,
    pub retry_after_max_ms: u64,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicySource {
    File,
    Db,
    Default,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct StatusRewrite {
    pub schema_version: u32,
    pub policy_source: PolicySource,
    pub policy_hash: String,
    pub enabled: bool,
    pub rules: Vec<RewriteRule>,
    pub never_rewrite: NeverRewrite,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct NeverRewrite {
    pub statuses: Vec<u16>,
    pub after_commit: bool,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct RewriteRule {
    pub id: String,
    pub r#match: RewriteMatch,
    pub response: RewriteResponse,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct RewriteMatch {
    pub upstream_status: Option<Vec<u16>>,
    pub error_class: Option<Vec<ErrorClass>>,
    pub committed: bool,
    pub retry_exhausted: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorClass {
    ConnectError,
    DnsError,
    TlsError,
    FirstByteTimeout,
    IdleTimeout,
    UpstreamHttpError,
    UpstreamStreamError,
    /// 2xx 响应通过了协议扫描，但缺少请求过的 usage，属于上游软错误。
    UpstreamSoftError,
    LocalValidationError,
    ClientDisconnected,
    Aborted,
    Unknown,
}
impl ErrorClass {
    /// Wire name shared by usage events and the live snapshot.
    pub fn as_str(&self) -> &'static str {
        match self {
            ErrorClass::ConnectError => "connect_error",
            ErrorClass::DnsError => "dns_error",
            ErrorClass::TlsError => "tls_error",
            ErrorClass::FirstByteTimeout => "first_byte_timeout",
            ErrorClass::IdleTimeout => "idle_timeout",
            ErrorClass::UpstreamHttpError => "upstream_http_error",
            ErrorClass::UpstreamStreamError => "upstream_stream_error",
            ErrorClass::UpstreamSoftError => "upstream_soft_error",
            ErrorClass::LocalValidationError => "local_validation_error",
            ErrorClass::ClientDisconnected => "client_disconnected",
            ErrorClass::Aborted => "aborted",
            ErrorClass::Unknown => "unknown",
        }
    }

    /// Whether this class describes an upstream fault rather than a local or
    /// client-side stop. Candidate fault marks are recorded only for these
    /// classes: a client disconnect or a local validation error must not demote
    /// a candidate.
    pub fn is_upstream_fault(&self) -> bool {
        matches!(
            self,
            ErrorClass::ConnectError
                | ErrorClass::DnsError
                | ErrorClass::TlsError
                | ErrorClass::FirstByteTimeout
                | ErrorClass::IdleTimeout
                | ErrorClass::UpstreamHttpError
                | ErrorClass::UpstreamStreamError
                | ErrorClass::UpstreamSoftError
        )
    }

    /// Whether a failure of this class can carry a real upstream HTTP status.
    /// `status_rewritten_from` describes an upstream status that was actually
    /// received, so a transport, local or aborted failure must leave it unset
    /// even when response headers arrived first. The control plane rejects the
    /// combination with a 422 and the gateway drops the rejected event, so
    /// writing it for these classes would lose the failure from usage.
    pub fn has_upstream_response(&self) -> bool {
        !matches!(
            self,
            ErrorClass::ConnectError
                | ErrorClass::DnsError
                | ErrorClass::TlsError
                | ErrorClass::FirstByteTimeout
                | ErrorClass::IdleTimeout
                | ErrorClass::LocalValidationError
                | ErrorClass::Aborted
        )
    }
}
#[derive(Clone, Serialize, Deserialize)]
pub struct RewriteResponse {
    pub status: u16,
    pub code: String,
    pub message: Option<String>,
    pub retryable: bool,
    pub preserve_retry_after: Option<bool>,
    pub default_retry_after_seconds: Option<u64>,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Usage {
    pub endpoint: String,
    pub token: String,
    pub batch_max_events: u64,
    pub queue_max_events: u64,
    #[serde(default = "default_rejection_budget")]
    pub rejection_budget_per_minute: u64,
    #[serde(default = "default_rejection_burst")]
    pub rejection_burst: u64,
    pub spool: Spool,
}
fn default_rejection_budget() -> u64 {
    60
}
fn default_rejection_burst() -> u64 {
    120
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Spool {
    pub dir: String,
    pub max_bytes: u64,
    pub min_free_bytes: u64,
    pub max_age_hours: u64,
    pub segment_bytes: u64,
    pub fsync_interval_ms: u64,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Limits {
    pub max_request_body_bytes: u64,
    pub max_inflight: u64,
    pub per_key_max_inflight: u64,
    pub request_max_duration_ms: u64,
    pub shutdown_grace_ms: u64,
    pub precommit_buffer_bytes: u64,
    pub nonstream_inspect_bytes: u64,
    /// 生图端点独占的限额：请求体、上游首字节、上游空闲与用量检查缓冲。
    #[serde(default = "default_image_max_request_body_bytes")]
    pub image_max_request_body_bytes: u64,
    #[serde(default = "default_image_first_byte_timeout_ms")]
    pub image_first_byte_timeout_ms: u64,
    #[serde(default = "default_image_idle_timeout_ms")]
    pub image_idle_timeout_ms: u64,
    #[serde(default = "default_image_nonstream_inspect_bytes")]
    pub image_nonstream_inspect_bytes: u64,
    #[serde(default = "default_image_sse_event_bytes")]
    pub image_sse_event_bytes: u64,
}
fn default_image_max_request_body_bytes() -> u64 {
    128 * 1024 * 1024
}
fn default_image_first_byte_timeout_ms() -> u64 {
    300_000
}
fn default_image_idle_timeout_ms() -> u64 {
    300_000
}
fn default_image_nonstream_inspect_bytes() -> u64 {
    64 * 1024 * 1024
}
fn default_image_sse_event_bytes() -> u64 {
    64 * 1024 * 1024
}
#[derive(Clone, Copy, Default)]
pub struct ValidationOptions {
    pub allow_insecure_upstreams: bool,
}
