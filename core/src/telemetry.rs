use crate::{
    config::ConfigError,
    proxy::upstream::control_client,
    state::{ConfigSource, CoreState},
};
use chrono::Utc;
use serde_json::{Value, json};
use std::{
    sync::{Arc, atomic::Ordering},
    time::Duration,
};
use uuid::Uuid;

pub const FEATURES: [&str; 23] = [
    "chat_completions",
    "responses",
    "embeddings",
    "stream_usage_injection",
    "status_rewrite",
    "model_name_routing",
    "upstream_model_policy",
    "egress_proxy",
    "egress_proxy_pool",
    "live_snapshot",
    "images",
    "conversation_affinity",
    "http_compression",
    "protocol_conversion",
    "image_attempt_budget",
    "upstream_endpoint_paths",
    "upstream_request_headers",
    "upstream_body_defaults",
    "upstream_rewrite_ops",
    "upstream_session_header",
    "route_trace",
    "upstream_insecure_egress",
    "upstream_multi_binding",
];
pub fn meta() -> Value {
    json!({"protocol_version":1,"config_schema_min":2,"config_schema_max":4,"features":FEATURES,"version":crate::version::VERSION,"build":{"commit":option_env!("GIT_COMMIT").unwrap_or("unknown"),"built_at":option_env!("BUILD_TIMESTAMP").unwrap_or("unknown")}})
}
/// 数据面请求指标按端点归类；生图两个路径共用一个 `images` 标签。
pub const ENDPOINTS: [&str; 4] = ["chat_completions", "responses", "embeddings", "images"];

pub(crate) fn endpoint_index(path: &str) -> Option<usize> {
    match path {
        "/v1/chat/completions" => Some(0),
        "/v1/responses" => Some(1),
        "/v1/embeddings" => Some(2),
        "/v1/images/generations" | "/v1/images/edits" => Some(3),
        _ => None,
    }
}
pub fn metrics(state: &CoreState) -> String {
    let snapshot = state.snapshot();
    let revision = snapshot.as_ref().map_or(0, |s| s.config.revision);
    let age = snapshot
        .as_ref()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(&s.config.issued_at).ok())
        .map_or(0, |v| {
            (Utc::now() - v.with_timezone(&Utc)).num_seconds().max(0)
        });
    let spool = state.spool_stats();
    format!(
        "# TYPE token_ne_core_up gauge\ntoken_ne_core_up 1\n# TYPE token_ne_core_inflight_requests gauge\ntoken_ne_core_inflight_requests {}\n# TYPE token_ne_core_config_revision gauge\ntoken_ne_core_config_revision {}\n# TYPE token_ne_core_config_age_seconds gauge\ntoken_ne_core_config_age_seconds {}\n# TYPE token_ne_core_config_override_active gauge\ntoken_ne_core_config_override_active {}\n# TYPE token_ne_core_config_signature_invalid_total counter\ntoken_ne_core_config_signature_invalid_total {}\n# TYPE token_ne_core_requests_total counter\ntoken_ne_core_requests_total {}\n# TYPE token_ne_core_model_not_found_total counter\ntoken_ne_core_model_not_found_total {}\n# TYPE token_ne_core_route_table_absent_total counter\ntoken_ne_core_route_table_absent_total {}\n",
        state.inflight.load(Ordering::Acquire),
        revision,
        age,
        u8::from(state.override_active()),
        state.signature_invalid_total.load(Ordering::Relaxed),
        state.requests_total.load(Ordering::Relaxed),
        state.model_not_found_total.load(Ordering::Relaxed),
        state.route_table_absent_total.load(Ordering::Relaxed)
    ) + &endpoint_metrics(state)
        + &format!(
            "# TYPE token_ne_core_spool_attached gauge\ntoken_ne_core_spool_attached {}\n# TYPE token_ne_core_spool_bytes gauge\ntoken_ne_core_spool_bytes {}\n# TYPE token_ne_core_spool_unacked_events gauge\ntoken_ne_core_spool_unacked_events {}\n# TYPE token_ne_core_spool_oldest_unacked_seconds gauge\ntoken_ne_core_spool_oldest_unacked_seconds {}\n# TYPE token_ne_core_spool_dropped_total counter\ntoken_ne_core_spool_dropped_total {}\n# TYPE token_ne_core_usage_send_total counter\ntoken_ne_core_usage_send_total{{result=\"accepted\"}} {}\ntoken_ne_core_usage_send_total{{result=\"retry\"}} {}\ntoken_ne_core_usage_send_total{{result=\"rejected\"}} {}\n# TYPE token_ne_core_usage_replayed_total counter\ntoken_ne_core_usage_replayed_total {}\n",
            u8::from(state.spool_attached()),
            spool.bytes,
            spool.unacked_events,
            spool.oldest_unacked_seconds.unwrap_or(0),
            spool.dropped_total,
            spool.send_accepted,
            spool.send_retry,
            spool.send_rejected,
            spool.replayed
        )
}
fn endpoint_metrics(state: &CoreState) -> String {
    let mut out = String::from("# TYPE token_ne_core_endpoint_requests_total counter\n");
    for (label, count) in ENDPOINTS.iter().zip(state.endpoint_requests.iter()) {
        out.push_str(&format!(
            "token_ne_core_endpoint_requests_total{{endpoint=\"{label}\"}} {}\n",
            count.load(Ordering::Relaxed)
        ));
    }
    out
}
#[derive(Clone)]
pub struct ControlPlane {
    client: reqwest::Client,
    base: url::Url,
    token: String,
}
#[derive(Debug, PartialEq, Eq)]
pub enum PullResult {
    Applied,
    Unchanged,
    Unavailable,
    Rejected(u16),
}

/// The configuration a core starts with. Every failed pull is logged with its
/// category and falls back to the local encrypted cache.
#[derive(Debug, PartialEq, Eq)]
pub enum StartupConfig {
    ControlPlane,
    Override,
    Cached,
    None,
}

/// Reports a pull outcome as a log reason, or `None` when the pull succeeded.
fn pull_failure(result: Result<PullResult, ConfigError>) -> Option<String> {
    match result {
        Ok(PullResult::Applied) | Ok(PullResult::Unchanged) => None,
        Ok(PullResult::Unavailable) => Some("unavailable".into()),
        Ok(PullResult::Rejected(status)) => Some(format!("rejected status={status}")),
        Err(error) => Some(format!("error={error}")),
    }
}

/// Resolves the manual-override startup path, which never touches the control plane.
fn startup_override(state: &CoreState) -> Option<StartupConfig> {
    if !state.override_active() {
        return None;
    }
    if state.load_override().is_err() {
        tracing::warn!("manual override invalid; readiness unavailable");
        return Some(StartupConfig::None);
    }
    Some(StartupConfig::Override)
}

/// Tries the signed cache after a failed pull, logging why readiness is lost.
fn startup_cache(state: &CoreState, reason: &str) -> StartupConfig {
    match state.load_cache() {
        Ok(true) => {
            tracing::warn!(%reason, "using cached configuration");
            StartupConfig::Cached
        }
        Ok(false) => {
            tracing::warn!(%reason, "no configuration cache configured; readiness unavailable");
            StartupConfig::None
        }
        Err(_) => {
            tracing::warn!(%reason, "no usable configuration cache; readiness unavailable");
            StartupConfig::None
        }
    }
}

/// Acquires the first configuration before the data plane starts. A rejected or
/// errored pull must never be swallowed: it is logged and, when no snapshot is
/// applied, the signed cache is tried before the instance reports not ready.
pub async fn acquire_initial_config(
    state: &CoreState,
    control: Option<&ControlPlane>,
) -> StartupConfig {
    if let Some(config) = startup_override(state) {
        return config;
    }
    let failed = match control {
        Some(control) => pull_failure(control.pull(state).await),
        None => Some("no control plane configured".into()),
    };
    let Some(reason) = failed else {
        return StartupConfig::ControlPlane;
    };
    tracing::warn!(%reason, "configuration pull failed");
    if state.snapshot().is_some() {
        return StartupConfig::ControlPlane;
    }
    startup_cache(state, &reason)
}
impl ControlPlane {
    pub fn new(base: &str, token: String) -> Result<Self, ConfigError> {
        let base =
            url::Url::parse(base).map_err(|_| ConfigError("CORE_CONTROL_PLANE_URL".into()))?;
        if !matches!(base.scheme(), "http" | "https")
            || base.host_str().is_none()
            || !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some()
            || base.fragment().is_some()
            || token.is_empty()
        {
            return Err(ConfigError(
                "CORE_CONTROL_PLANE_URL or CORE_CONTROL_TOKEN".into(),
            ));
        }
        Ok(Self {
            client: control_client().map_err(|_| ConfigError("control.client".into()))?,
            base,
            token,
        })
    }
    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base.as_str().trim_end_matches('/'), path)
    }
    pub async fn pull(&self, state: &CoreState) -> Result<PullResult, ConfigError> {
        if state.override_active() {
            return Err(ConfigError("override_active".into()));
        }
        let mut url = self.base.clone();
        url.set_path(&format!(
            "{}/internal/v1/config",
            self.base.path().trim_end_matches('/')
        ));
        url.query_pairs_mut()
            .append_pair("instance_id", &state.instance_id);
        let mut request = self
            .client
            .get(url)
            .bearer_auth(&self.token)
            .header("x-token-ne-protocol-version", "1")
            .header("x-token-ne-request-id", Uuid::now_v7().to_string());
        // 缓存/override 不发送条件头，必须从控制面取得完整配置才能改变来源。
        if let Some(s) = state
            .snapshot()
            .filter(|s| s.source == ConfigSource::ControlPlane)
        {
            request = request.header("if-none-match", &s.etag);
        }
        let response = match request.send().await {
            Ok(r) => r,
            Err(_) => return Ok(PullResult::Unavailable),
        };
        match response.status().as_u16() {
            304 => Ok(
                if state
                    .snapshot()
                    .is_some_and(|s| s.source == ConfigSource::ControlPlane)
                {
                    PullResult::Unchanged
                } else {
                    PullResult::Rejected(304)
                },
            ),
            200 => {
                let etag = response
                    .headers()
                    .get("etag")
                    .and_then(|h| h.to_str().ok())
                    .map(str::to_owned);
                let signature = response
                    .headers()
                    .get("x-token-ne-config-signature")
                    .and_then(|h| h.to_str().ok())
                    .map(str::to_owned);
                // 配置读取设上限，不能使用不受限的 Response::bytes。
                let mut response = response;
                let mut bytes = Vec::new();
                while let Some(chunk) = response
                    .chunk()
                    .await
                    .map_err(|_| ConfigError("control.body".into()))?
                {
                    if bytes.len() + chunk.len() > 32 * 1024 * 1024 {
                        return Err(ConfigError("control.body_size".into()));
                    }
                    bytes.extend_from_slice(&chunk);
                }
                let config = crate::config::Config::parse(
                    &bytes,
                    &state.instance_id,
                    &state.options.validation,
                )?;
                if etag.as_deref() != Some(&format!("\"{}\"", config.revision)) {
                    return Err(ConfigError("control.etag".into()));
                }
                state.apply(&bytes, ConfigSource::ControlPlane, signature.as_deref())?;
                Ok(PullResult::Applied)
            }
            500..=599 => Ok(PullResult::Unavailable),
            status => Ok(PullResult::Rejected(status)),
        }
    }
    pub async fn heartbeat(&self, state: &CoreState) -> Result<(), ConfigError> {
        let body = json!({"protocol_version":1,"message_id":Uuid::now_v7(),"sent_at":Utc::now(),"type":"heartbeat","payload":state.status()});
        self.client
            .put(self.url(&format!(
                "/internal/v1/cores/{}/heartbeat",
                state.instance_id
            )))
            .bearer_auth(&self.token)
            .header("x-token-ne-protocol-version", "1")
            .header("x-token-ne-request-id", Uuid::now_v7().to_string())
            .json(&body)
            .send()
            .await
            .map_err(|_| ConfigError("control.heartbeat".into()))?
            .error_for_status()
            .map_err(|_| ConfigError("control.heartbeat_status".into()))?;
        Ok(())
    }
    async fn affinity(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, ConfigError> {
        let mut request = self
            .client
            .request(method, self.url(path))
            .bearer_auth(&self.token)
            .header("x-token-ne-protocol-version", "1")
            .header("x-token-ne-request-id", Uuid::now_v7().to_string());
        if let Some(body) = body {
            request = request.json(&body);
        }
        let mut response = request
            .send()
            .await
            .map_err(|_| ConfigError("control.affinity".into()))?
            .error_for_status()
            .map_err(|_| ConfigError("control.affinity_status".into()))?;
        let mut body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| ConfigError("control.affinity_body".into()))?
        {
            if body.len() + chunk.len() > (16 << 20) {
                return Err(ConfigError("control.affinity_body_size".into()));
            }
            body.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&body).map_err(|_| ConfigError("control.affinity_body".into()))
    }
    pub async fn affinity_resolve(
        &self,
        instance_id: &str,
        downstream_key_id: &str,
        prompt_cache_key: &str,
        resolved_model_id: &str,
        requested_model: &str,
    ) -> Result<Value, ConfigError> {
        self.affinity(
            reqwest::Method::POST,
            "/internal/v1/affinity/resolve",
            Some(json!({"instance_id":instance_id,"downstream_key_id":downstream_key_id,"prompt_cache_key":prompt_cache_key,"resolved_model_id":resolved_model_id,"requested_model":requested_model})),
        )
        .await
    }
    pub async fn affinity_observe(&self, observation: Value) -> Result<Value, ConfigError> {
        self.affinity(
            reqwest::Method::POST,
            "/internal/v1/affinity/observe",
            Some(observation),
        )
        .await
    }
    pub async fn affinity_snapshot(&self, cursor: Option<&str>) -> Result<Value, ConfigError> {
        let mut path = "/internal/v1/affinity/snapshot?limit=1000".to_owned();
        if let Some(cursor) = cursor.filter(|c| !c.is_empty()) {
            let encoded: String = url::form_urlencoded::byte_serialize(cursor.as_bytes()).collect();
            path.push_str("&cursor=");
            path.push_str(&encoded);
        }
        self.affinity(reqwest::Method::GET, &path, None).await
    }
    pub async fn run(
        self,
        state: Arc<CoreState>,
        mut shutdown: tokio::sync::watch::Receiver<bool>,
    ) {
        let mut tick = tokio::time::interval(Duration::from_secs(10));
        loop {
            tokio::select! {
                _=shutdown.changed()=>break,
                _=tick.tick()=> {
                    self.refresh_config(&state).await;
                    if self.heartbeat(&state).await.is_err() {tracing::warn!("control heartbeat unavailable");}
                }
            }
        }
    }

    /// Applies the override or pulls the control-plane configuration. Deleting an
    /// override must also reacquire the full control-plane configuration.
    async fn refresh_config(&self, state: &CoreState) {
        if state.override_active() {
            if state.load_override().is_err() {
                tracing::warn!("manual override reload failed");
            }
            return;
        }
        let Some(reason) = pull_failure(self.pull(state).await) else {
            return;
        };
        if state.snapshot().is_some() {
            tracing::warn!(%reason, "configuration pull failed; keeping the applied configuration");
            return;
        }
        match state.load_cache() {
            Ok(true) => {
                tracing::warn!(%reason, "configuration pull failed; using cached configuration")
            }
            Ok(false) => {
                tracing::warn!(%reason, "configuration pull failed; no configuration cache configured")
            }
            Err(_) => {
                tracing::warn!(%reason, "configuration pull failed; no usable configuration cache")
            }
        }
    }
}
