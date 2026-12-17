use super::types::{
    Config, MatchType, RequestCompressionAlgorithm, RequestCompressionLevel, ValidationOptions,
};
use crate::glob;
use crate::proxy::compat;
use chrono::{DateTime, NaiveDate, Utc};
use std::collections::HashSet;
use std::net::IpAddr;
use std::path::Path;
use url::Url;
use uuid::Uuid;

#[derive(Debug, thiserror::Error)]
#[error("invalid configuration at {0}")]
pub struct ConfigError(pub String);
pub(super) type Result<T> = std::result::Result<T, ConfigError>;
pub(super) fn require(ok: bool, path: &str) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(ConfigError(path.into()))
    }
}
fn text(s: &str, max: usize, path: &str) -> Result<()> {
    require(
        !s.is_empty() && s.chars().count() <= max && !s.chars().any(char::is_control),
        path,
    )
}
fn range(n: u64, min: u64, max: u64, path: &str) -> Result<()> {
    require((min..=max).contains(&n), path)
}
fn unique<'a>(items: impl Iterator<Item = &'a str>, path: &str) -> Result<()> {
    let mut seen = HashSet::new();
    for item in items {
        require(seen.insert(item), path)?;
    }
    Ok(())
}
fn canonical_uuid(id: &str, path: &str) -> Result<()> {
    require(Uuid::parse_str(id).is_ok_and(|u| u.to_string() == id), path)
}
/// 出站端点只能是 `socks5h://<host>:<port>`：不解析本地域名、不带凭据、路径、查询或片段。
fn socks5h_endpoint(raw: &str, path: &str) -> Result<()> {
    let invalid = || ConfigError(path.into());
    let authority = raw.strip_prefix("socks5h://").ok_or_else(invalid)?;
    require(raw.chars().count() <= 256, path)?;
    let (host, port) = authority.rsplit_once(':').ok_or_else(invalid)?;
    require(
        !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()),
        path,
    )?;
    let port: u32 = port.parse().map_err(|_| invalid())?;
    // The published schema fixes the floor at 1024: an internal SOCKS5 inbound
    // below that would need a privileged bind, which the singleton never does.
    require((1024..=65535).contains(&port), path)?;
    if let Some(inner) = host.strip_prefix('[') {
        let inner = inner.strip_suffix(']').ok_or_else(invalid)?;
        require(inner.contains(':') && inner.parse::<IpAddr>().is_ok(), path)?;
    } else {
        // 未加方括号的 IPv4 也走 DNS 名校验；字符集拒绝凭据、路径、查询、片段与裸 IPv6。
        require(
            host.bytes()
                .next()
                .is_some_and(|b| b.is_ascii_alphanumeric())
                && host
                    .bytes()
                    .last()
                    .is_some_and(|b| b.is_ascii_alphanumeric())
                && host
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-'),
            path,
        )?;
    }
    Ok(())
}
const DAY_MS: u64 = 86_400_000;

const MODEL_ROUTE_FIELDS: [&str; 8] = [
    "id",
    "pattern",
    "match_type",
    "target_model_id",
    "upstream_id",
    "position",
    "enabled",
    "description",
];
const UPSTREAM_POLICY_FIELDS: [&str; 4] = [
    "upstream_id",
    "default_action",
    "allow_patterns",
    "deny_patterns",
];
const EGRESS_PROXY_FIELDS: [&str; 3] = ["id", "endpoint", "enabled"];

/// 路由与策略对象拒绝未知字段；serde 只能报告“json”，这里补上字段路径。
fn reject_unknown_fields(value: &serde_json::Value) -> Result<()> {
    for (array, known) in [
        ("model_routes", &MODEL_ROUTE_FIELDS[..]),
        ("upstream_policies", &UPSTREAM_POLICY_FIELDS[..]),
        ("egress_proxies", &EGRESS_PROXY_FIELDS[..]),
    ] {
        let Some(items) = value.get(array).and_then(serde_json::Value::as_array) else {
            continue;
        };
        for (index, item) in items.iter().enumerate() {
            let Some(object) = item.as_object() else {
                continue;
            };
            if let Some(field) = object.keys().find(|key| !known.contains(&key.as_str())) {
                return Err(ConfigError(format!("{array}[{index}].{field}")));
            }
        }
    }
    // 未知的路由匹配类型和策略动作是安全语义，必须拒绝并定位到字段。
    for (index, route) in value
        .get("model_routes")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
    {
        if let Some(match_type) = route.get("match_type").and_then(serde_json::Value::as_str)
            && !matches!(match_type, "exact" | "glob")
        {
            return Err(ConfigError(format!("model_routes[{index}].match_type")));
        }
    }
    for (index, policy) in value
        .get("upstream_policies")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
    {
        if let Some(action) = policy
            .get("default_action")
            .and_then(serde_json::Value::as_str)
            && !matches!(action, "allow" | "deny")
        {
            return Err(ConfigError(format!(
                "upstream_policies[{index}].default_action"
            )));
        }
    }
    Ok(())
}

impl Config {
    pub fn parse(bytes: &[u8], instance: &str, options: &ValidationOptions) -> Result<Self> {
        let value: serde_json::Value =
            serde_json::from_slice(bytes).map_err(|_| ConfigError("json".into()))?;
        reject_unknown_fields(&value)?;
        // Shape errors carry the field path so the publisher gets a locatable
        // 422 instead of a path-free 400 meant for malformed JSON.
        let config: Self = serde_path_to_error::deserialize(value).map_err(|error| {
            let path = error.path().to_string();
            if path.is_empty() || path == "." {
                ConfigError("json".into())
            } else {
                ConfigError(path)
            }
        })?;
        let effective = config.validation_options(*options);
        config.validate(instance, &effective)?;
        Ok(config)
    }

    /// 快照中的策略存在时覆盖部署默认值；缺失时保持环境变量的行为。
    pub fn validation_options(&self, deployment: ValidationOptions) -> ValidationOptions {
        self.upstream_egress
            .map_or(deployment, |policy| ValidationOptions {
                allow_insecure_upstreams: policy.allow_insecure,
            })
    }
    pub fn validate(&self, instance: &str, options: &ValidationOptions) -> Result<()> {
        self.validate_identity(instance)?;
        require(
            self.upstream_egress.is_none() || self.features.upstream_insecure_egress,
            "features.upstream_insecure_egress",
        )?;
        self.validate_unique_ids()?;
        self.validate_downstream_keys()?;
        self.validate_models()?;
        self.validate_upstreams(options)?;
        self.validate_upstream_tiers()?;
        self.validate_image_attempt_budget()?;
        self.validate_egress_proxies()?;
        self.validate_upstream_models()?;
        self.validate_routing_capabilities()?;
        self.validate_retry()?;
        self.validate_status_rewrite()?;
        self.validate_usage()?;
        self.validate_limits()?;
        Ok(())
    }

    fn validate_identity(&self, instance: &str) -> Result<()> {
        require(
            self.protocol_version == 1 && matches!(self.config_schema_version, 2..=4),
            "config_schema_version",
        )?;
        canonical_uuid(&self.instance_id, "instance_id")?;
        require(self.instance_id == instance, "instance_id")?;
        range(self.revision, 1, i64::MAX as u64, "revision")?;
        let issued = DateTime::parse_from_rfc3339(&self.issued_at)
            .map_err(|_| ConfigError("issued_at".into()))?;
        require(
            issued.offset().local_minus_utc() == 0
                && issued <= Utc::now() + chrono::Duration::minutes(5),
            "issued_at",
        )?;
        require(
            self.features.status_rewrite == self.status_rewrite.enabled,
            "features.status_rewrite",
        )
    }

    fn validate_unique_ids(&self) -> Result<()> {
        unique(
            self.models.iter().map(|m| m.model_id.as_str()),
            "models.model_id",
        )?;
        unique(self.upstreams.iter().map(|u| u.id.as_str()), "upstreams.id")?;
        unique(
            self.downstream_keys.iter().map(|k| k.id.as_str()),
            "downstream_keys.id",
        )?;
        unique(
            self.downstream_keys.iter().map(|k| k.sha256.as_str()),
            "downstream_keys.sha256",
        )
    }

    fn validate_downstream_keys(&self) -> Result<()> {
        for k in &self.downstream_keys {
            canonical_uuid(&k.id, "downstream_keys.id")?;
            text(&k.name, 128, "downstream_keys.name")?;
            require(
                k.sha256.len() == 64
                    && k.sha256
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
                "downstream_keys.sha256",
            )?;
            range(k.max_inflight, 1, 10000, "downstream_keys.max_inflight")?;
            for m in &k.allowed_models {
                text(m, 256, "downstream_keys.allowed_models")?;
                require(
                    m == "*" || self.models.iter().any(|v| &v.model_id == m),
                    "downstream_keys.allowed_models",
                )?;
            }
            require(
                !k.allowed_models.iter().any(|m| m == "*") || k.allowed_models == ["*"],
                "downstream_keys.allowed_models",
            )?;
        }
        Ok(())
    }

    fn validate_models(&self) -> Result<()> {
        for m in &self.models {
            text(&m.model_id, 256, "models.model_id")?;
            if let Some(t) = m.created_at {
                require((0..=253_402_300_799).contains(&t), "models.created_at")?;
            }
            if let Some(d) = &m.shutdown_date {
                require(
                    NaiveDate::parse_from_str(d, "%Y-%m-%d").is_ok_and(|v| v.to_string() == *d),
                    "models.shutdown_date",
                )?;
            }
            for p in [
                m.billing.input_usd_per_mtok,
                m.billing.cached_input_usd_per_mtok,
                m.billing.output_usd_per_mtok,
            ]
            .into_iter()
            .flatten()
            {
                require(p.is_finite() && p >= 0.0, "models.billing")?;
            }
        }
        Ok(())
    }

    fn validate_upstreams(&self, options: &ValidationOptions) -> Result<()> {
        for (i, u) in self.upstreams.iter().enumerate() {
            canonical_uuid(&u.id, "upstreams.id")?;
            text(&u.name, 128, "upstreams.name")?;
            validate_upstream_url(&u.base_url, options)?;
            require(
                !u.api_key.is_empty() && axum::http::HeaderValue::from_str(&u.api_key).is_ok(),
                "upstreams.api_key",
            )?;
            for t in [
                u.connect_timeout_ms,
                u.first_byte_timeout_ms,
                u.idle_timeout_ms,
            ]
            .into_iter()
            .flatten()
            {
                range(t, 100, DAY_MS, "upstreams.timeout_ms")?;
            }
            if let Some(compatibility) = &u.compatibility {
                compat::validate_compatibility(compatibility)
                    .map_err(|path| ConfigError(format!("upstreams[{i}].compatibility.{path}")))?;
            }
        }
        require(
            self.features.http_compression
                || (self.request_compression_level == RequestCompressionLevel::Balanced
                    && self.upstreams.iter().all(|u| {
                        u.request_compression_algorithm == RequestCompressionAlgorithm::Identity
                    })),
            "features.http_compression",
        )?;
        require(
            self.features.protocol_conversion
                || self.upstreams.iter().all(|u| u.wire_protocol.is_none()),
            "features.protocol_conversion",
        )?;
        self.validate_compatibility_features()
    }

    /// Every non-empty compatibility field depends on the matching capability.
    /// A snapshot must never publish an override the core would silently drop.
    fn validate_compatibility_features(&self) -> Result<()> {
        for upstream in &self.upstreams {
            let Some(compatibility) = &upstream.compatibility else {
                continue;
            };
            for (used, declared, feature) in [
                (
                    !compatibility.endpoint_paths.is_empty(),
                    self.features.upstream_endpoint_paths,
                    "upstream_endpoint_paths",
                ),
                (
                    !compatibility.request_headers.is_empty(),
                    self.features.upstream_request_headers,
                    "upstream_request_headers",
                ),
                (
                    !compatibility.body_defaults.is_empty(),
                    self.features.upstream_body_defaults,
                    "upstream_body_defaults",
                ),
                (
                    !compatibility.rewrite_ops.is_empty()
                        || compatibility.transform_options.is_some(),
                    self.features.upstream_rewrite_ops,
                    "upstream_rewrite_ops",
                ),
                (
                    compatibility.session_header.is_some(),
                    self.features.upstream_session_header,
                    "upstream_session_header",
                ),
            ] {
                require(!used || declared, &format!("features.{feature}"))?;
            }
        }
        Ok(())
    }

    /// Schema 3 makes the upstream tier canonical and keeps `enabled` as the
    /// core's routability flag: blocked and disabled are both false, last_resort
    /// is true. Schema 4 adds the binding tier. Schema 2 has no tier and keeps
    /// the old boolean meaning.
    fn validate_upstream_tiers(&self) -> Result<()> {
        for (i, upstream) in self.upstreams.iter().enumerate() {
            let path = format!("upstreams[{i}].tier");
            match self.config_schema_version {
                2 => require(upstream.tier.is_none(), &path)?,
                3 | 4 => {
                    require(upstream.tier.is_some(), &path)?;
                    require(
                        upstream.enabled == upstream.routable(),
                        &format!("upstreams[{i}].enabled"),
                    )?;
                }
                _ => unreachable!("identity already rejected the schema"),
            }
        }
        Ok(())
    }

    fn validate_upstream_models(&self) -> Result<()> {
        // One system model appears at most once per upstream; one upstream
        // model may serve several system models.
        for r in &self.upstream_models {
            require(
                self.upstream_models
                    .iter()
                    .filter(|other| {
                        other.upstream_id == r.upstream_id && other.model_id == r.model_id
                    })
                    .count()
                    == 1,
                "upstream_models.model_duplicate",
            )?;
            require(
                self.models.iter().any(|m| m.model_id == r.model_id)
                    && self.upstreams.iter().any(|u| u.id == r.upstream_id),
                "upstream_models.reference",
            )?;
            require(
                !r.upstream_model_id.is_empty() && r.upstream_model_id.chars().count() <= 256,
                "upstream_models.upstream_model_id",
            )?;
            match self.config_schema_version {
                2 | 3 => require(r.tier.is_none(), "upstream_models.tier")?,
                4 => {}
                _ => unreachable!("identity already rejected the schema"),
            }
        }
        Ok(())
    }

    fn validate_routing_capabilities(&self) -> Result<()> {
        // 路由与策略没有安全的“忽略”默认，必须由能力标记守护。
        require(
            self.features.model_name_routing || self.model_routes.is_empty(),
            "features.model_name_routing",
        )?;
        require(
            self.features.upstream_model_policy || self.upstream_policies.is_empty(),
            "features.upstream_model_policy",
        )?;
        self.validate_upstream_policies()?;
        self.validate_model_routes()
    }

    fn validate_retry(&self) -> Result<()> {
        range(self.retry.max_attempts.into(), 1, 10, "retry.max_attempts")?;
        let mut statuses = HashSet::new();
        for s in &self.retry.retry_statuses {
            require(
                known_status(*s) && statuses.insert(s),
                "retry.retry_statuses",
            )?;
        }
        for b in &self.retry.backoff_ms {
            range(*b, 0, 60000, "retry.backoff_ms")?;
        }
        range(
            self.retry.retry_after_max_ms,
            0,
            60000,
            "retry.retry_after_max_ms",
        )
    }

    fn validate_status_rewrite(&self) -> Result<()> {
        let policy = &self.status_rewrite;
        require(policy.schema_version == 1, "status_rewrite.schema_version")?;
        require(
            policy.never_rewrite.after_commit
                && [400, 401, 403, 404, 409, 422]
                    .iter()
                    .all(|s| policy.never_rewrite.statuses.contains(s))
                && policy
                    .never_rewrite
                    .statuses
                    .iter()
                    .all(|s| (400..=599).contains(s)),
            "status_rewrite.never_rewrite",
        )?;
        unique(
            policy.rules.iter().map(|r| r.id.as_str()),
            "status_rewrite.rules.id",
        )?;
        self.validate_status_rewrite_rules()
    }

    fn validate_status_rewrite_rules(&self) -> Result<()> {
        let policy = &self.status_rewrite;
        for r in &policy.rules {
            text(&r.id, 128, "status_rewrite.rules.id")?;
            let m = &r.r#match;
            let resp = &r.response;
            require(
                !m.committed
                    && m.retry_exhausted
                    && (m.upstream_status.is_some() || m.error_class.is_some()),
                "status_rewrite.rules.match",
            )?;
            if let Some(ss) = &m.upstream_status {
                require(
                    ss.iter().all(|s| {
                        (*s == 408 || *s == 429 || (500..=599).contains(s))
                            && !policy.never_rewrite.statuses.contains(s)
                    }),
                    "status_rewrite.rules.match.upstream_status",
                )?;
            }
            range(
                resp.status.into(),
                500,
                599,
                "status_rewrite.rules.response.status",
            )?;
            text(&resp.code, 128, "status_rewrite.rules.response.code")?;
            if let Some(s) = &resp.message {
                require(
                    s.chars().count() <= 1024,
                    "status_rewrite.rules.response.message",
                )?;
            }
            if let Some(t) = resp.default_retry_after_seconds {
                range(
                    t,
                    0,
                    3600,
                    "status_rewrite.rules.response.default_retry_after_seconds",
                )?;
            }
        }
        Ok(())
    }

    fn validate_usage(&self) -> Result<()> {
        let usage = &self.usage;
        let spool = &usage.spool;
        let endpoint =
            Url::parse(&usage.endpoint).map_err(|_| ConfigError("usage.endpoint".into()))?;
        require(
            matches!(endpoint.scheme(), "http" | "https")
                && endpoint.host_str().is_some()
                && endpoint.username().is_empty()
                && endpoint.password().is_none()
                && endpoint.fragment().is_none(),
            "usage.endpoint",
        )?;
        require(
            !usage.token.is_empty() && axum::http::HeaderValue::from_str(&usage.token).is_ok(),
            "usage.token",
        )?;
        range(usage.batch_max_events, 1, 1000, "usage.batch_max_events")?;
        range(
            usage.queue_max_events,
            1,
            10_000_000,
            "usage.queue_max_events",
        )?;
        range(spool.max_bytes, 1048576, 1 << 40, "usage.spool.max_bytes")?;
        range(
            spool.segment_bytes,
            1048576,
            spool.max_bytes,
            "usage.spool.segment_bytes",
        )?;
        range(
            spool.min_free_bytes,
            0,
            1 << 50,
            "usage.spool.min_free_bytes",
        )?;
        range(spool.max_age_hours, 1, 168, "usage.spool.max_age_hours")?;
        range(
            spool.fsync_interval_ms,
            0,
            DAY_MS,
            "usage.spool.fsync_interval_ms",
        )?;
        require(Path::new(&spool.dir).is_absolute(), "usage.spool.dir")
    }

    fn validate_limits(&self) -> Result<()> {
        let l = &self.limits;
        for (n, max, p) in [
            (
                l.max_request_body_bytes,
                1 << 30,
                "limits.max_request_body_bytes",
            ),
            (l.max_inflight, 1_000_000, "limits.max_inflight"),
            (l.per_key_max_inflight, 10000, "limits.per_key_max_inflight"),
            (
                l.precommit_buffer_bytes,
                1 << 30,
                "limits.precommit_buffer_bytes",
            ),
            (
                l.nonstream_inspect_bytes,
                1 << 30,
                "limits.nonstream_inspect_bytes",
            ),
            (
                l.image_max_request_body_bytes,
                1 << 30,
                "limits.image_max_request_body_bytes",
            ),
            (
                l.image_nonstream_inspect_bytes,
                1 << 30,
                "limits.image_nonstream_inspect_bytes",
            ),
            (
                l.image_sse_event_bytes,
                1 << 30,
                "limits.image_sse_event_bytes",
            ),
            (
                l.image_first_byte_timeout_ms,
                DAY_MS,
                "limits.image_first_byte_timeout_ms",
            ),
            (
                l.image_idle_timeout_ms,
                DAY_MS,
                "limits.image_idle_timeout_ms",
            ),
        ] {
            range(n, 1, max, p)?;
        }
        range(
            l.request_max_duration_ms,
            1000,
            DAY_MS,
            "limits.request_max_duration_ms",
        )?;
        range(
            l.shutdown_grace_ms,
            1000,
            DAY_MS,
            "limits.shutdown_grace_ms",
        )
    }

    /// 生图尝试预算：范围 1–10，且大于 1 的值必须由 `features.image_attempt_budget` 守护。
    fn validate_image_attempt_budget(&self) -> Result<()> {
        for (i, upstream) in self.upstreams.iter().enumerate() {
            let path = format!("upstreams[{i}].image_max_attempts");
            range(upstream.image_max_attempts.into(), 1, 10, &path)?;
            require(
                upstream.image_max_attempts == 1 || self.features.image_attempt_budget,
                &path,
            )?;
        }
        Ok(())
    }

    /// 出站代理是安全语义：能力标记必须守护字段，id 必须唯一且规范，绑定不能悬空。
    fn validate_egress_proxies(&self) -> Result<()> {
        // 控制面在能力关闭时省略这些字段；收到即拒绝，不能按直连路由。
        require(
            self.features.egress_proxy || self.egress_proxies.is_empty(),
            "egress_proxies",
        )?;
        unique(
            self.egress_proxies.iter().map(|p| p.id.as_str()),
            "egress_proxies",
        )?;
        for (i, proxy) in self.egress_proxies.iter().enumerate() {
            canonical_uuid(&proxy.id, &format!("egress_proxies[{i}].id"))?;
            socks5h_endpoint(&proxy.endpoint, &format!("egress_proxies[{i}].endpoint"))?;
        }
        for (i, upstream) in self.upstreams.iter().enumerate() {
            // 两种形状互斥：控制面按核心能力只发布其中一种。
            require(
                upstream.egress_proxy_id.is_none() || upstream.egress_proxy_ids.is_empty(),
                &format!("upstreams[{i}]"),
            )?;
            if let Some(id) = &upstream.egress_proxy_id {
                let path = format!("upstreams[{i}].egress_proxy_id");
                require(self.features.egress_proxy, &path)?;
                require(self.egress_proxies.iter().any(|p| p.id == *id), &path)?;
            }
            // 选择策略属于池形状；未声明池能力时不得携带，连显式 `sticky`
            // 也不行，否则旧核心会忽略一个它无法执行的字段。
            if upstream.egress_selection.is_some() {
                let path = format!("upstreams[{i}].egress_selection");
                require(self.features.egress_proxy_pool, &path)?;
                require(self.features.egress_proxy, &path)?;
                // 策略只对非空池有意义；空池与单值形状都必须省略它。
                require(!upstream.egress_proxy_ids.is_empty(), &path)?;
            }
            if upstream.egress_proxy_ids.is_empty() {
                continue;
            }
            // 池形状只有声明出站与池两个能力的核心才收到；收到即逐成员校验。
            let path = format!("upstreams[{i}].egress_proxy_ids");
            require(self.features.egress_proxy, &path)?;
            require(self.features.egress_proxy_pool, &path)?;
            unique(upstream.egress_proxy_ids.iter().map(String::as_str), &path)?;
            for (j, id) in upstream.egress_proxy_ids.iter().enumerate() {
                let member = format!("{path}[{j}]");
                canonical_uuid(id, &member)?;
                require(self.egress_proxies.iter().any(|p| p.id == *id), &member)?;
            }
        }
        Ok(())
    }

    fn validate_upstream_policies(&self) -> Result<()> {
        unique(
            self.upstream_policies
                .iter()
                .map(|p| p.upstream_id.as_str()),
            "upstream_policies.upstream_id",
        )?;
        for (i, policy) in self.upstream_policies.iter().enumerate() {
            let base = format!("upstream_policies[{i}]");
            let upstream = format!("{base}.upstream_id");
            canonical_uuid(&policy.upstream_id, &upstream)?;
            require(
                self.upstreams.iter().any(|u| u.id == policy.upstream_id),
                &upstream,
            )?;
            for (field, patterns) in [
                ("allow_patterns", &policy.allow_patterns),
                ("deny_patterns", &policy.deny_patterns),
            ] {
                let mut seen = HashSet::new();
                for (j, pattern) in patterns.iter().enumerate() {
                    let path = format!("{base}.{field}[{j}]");
                    require(glob::validate(pattern), &path)?;
                    require(seen.insert(pattern.as_str()), &path)?;
                }
            }
        }
        Ok(())
    }

    fn validate_model_routes(&self) -> Result<()> {
        unique(
            self.model_routes.iter().map(|r| r.id.as_str()),
            "model_routes.id",
        )?;
        // 同一作用域内 position 唯一；跨作用域可以重号，因为作用域互不竞争。
        let mut positions = HashSet::new();
        for (i, route) in self.model_routes.iter().enumerate() {
            let base = format!("model_routes[{i}]");
            let pattern = format!("{base}.pattern");
            canonical_uuid(&route.id, &format!("{base}.id"))?;
            match route.match_type {
                // 精确别名沿用模型 ID 的字符串约束；Glob 只接受受限语言。
                MatchType::Exact => text(&route.pattern, 256, &pattern)?,
                MatchType::Glob => require(glob::validate(&route.pattern), &pattern)?,
            }
            require(
                self.models
                    .iter()
                    .any(|m| m.model_id == route.target_model_id),
                &format!("{base}.target_model_id"),
            )?;
            if let Some(upstream_id) = &route.upstream_id {
                require(
                    self.upstreams.iter().any(|u| u.id == *upstream_id),
                    &format!("{base}.upstream_id"),
                )?;
            }
            // pattern 不再与系统模型 ID 互斥，也不设唯一性或重叠约束：顺序决定谁生效。
            require(
                positions.insert((route.upstream_id.as_deref(), route.position)),
                &format!("{base}.position"),
            )?;
            if let Some(description) = &route.description {
                require(
                    description.chars().count() <= 1024,
                    &format!("{base}.description"),
                )?;
            }
        }
        Ok(())
    }
}

fn known_status(s: u16) -> bool {
    matches!(s,100..=103|200..=208|226|300..=305|307|308|400..=418|421..=426|428|429|431|451|500..=508|510|511)
}
pub fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let [a, b, _, _] = v.octets();
            !(v.is_private()
                || v.is_loopback()
                || v.is_link_local()
                || v.is_unspecified()
                || v.is_multicast()
                || v.is_broadcast()
                || a == 0
                || a >= 240
                || (a == 100 && (64..=127).contains(&b))
                || (a == 198 && (b == 18 || b == 19)))
        }
        IpAddr::V6(v) => v.to_ipv4_mapped().map_or_else(
            || {
                let s = v.segments();
                !v.is_loopback() && !v.is_unspecified() && (s[0] & 0xe000) == 0x2000
            },
            |v| public_ip(IpAddr::V4(v)),
        ),
    }
}
pub fn validate_upstream_url(raw: &str, options: &ValidationOptions) -> Result<Url> {
    let u = Url::parse(raw).map_err(|_| ConfigError("upstreams.base_url".into()))?;
    require(
        (u.scheme() == "https" || (options.allow_insecure_upstreams && u.scheme() == "http"))
            && u.host_str().is_some()
            && u.username().is_empty()
            && u.password().is_none()
            && u.query().is_none()
            && u.fragment().is_none(),
        "upstreams.base_url",
    )?;
    let host = u.host_str().unwrap_or_default().trim_matches(['[', ']']);
    if options.allow_insecure_upstreams {
        require(!blocked_relaxed_host(host), "upstreams.base_url")?;
        if let Ok(ip) = host.parse::<IpAddr>() {
            require(!blocked_insecure_ip(ip), "upstreams.base_url")?;
        }
    } else {
        require(!blocked_strict_host(host), "upstreams.base_url")?;
        if let Ok(ip) = host.parse::<IpAddr>() {
            require(public_ip(ip), "upstreams.base_url")?;
        }
    }
    Ok(u)
}

/// 放宽策略仍拒绝的地址类别：link-local（含云元数据）、CGNAT（含
/// 100.100.100.200）、unspecified、multicast 与广播。私网、loopback 和
/// IPv6 ULA 正是放宽策略要放开的对象。
pub fn blocked_insecure_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            v.is_link_local()
                || v.is_unspecified()
                || v.is_multicast()
                || v.is_broadcast()
                || (v.octets()[0] == 100 && (64..=127).contains(&v.octets()[1]))
        }
        IpAddr::V6(v) => v.to_ipv4_mapped().map_or_else(
            || v.is_unspecified() || v.is_multicast() || v.is_unicast_link_local(),
            |v| blocked_insecure_ip(IpAddr::V4(v)),
        ),
    }
}

fn blocked_strict_host(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host == "metadata.google.internal"
}

fn blocked_relaxed_host(host: &str) -> bool {
    host.trim_end_matches('.')
        .eq_ignore_ascii_case("metadata.google.internal")
}
