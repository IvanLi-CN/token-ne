use crate::config::{Config, ConfigCache, ConfigError, ValidationOptions};
use crate::live::{LiveRegistry, LiveSnapshot};
use crate::proxy::egress::EgressSelector;
use crate::ratelimit::RateLimiter;
use crate::spool::{Spool, SpoolStats};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Instant,
};
use subtle::ConstantTimeEq;

fn rejection_minute(occurred_at: &str) -> &str {
    occurred_at.get(..16).unwrap_or(occurred_at)
}

fn same_rejection_bucket(
    a: &crate::proxy::usage::Rejection,
    b: &crate::proxy::usage::Rejection,
) -> bool {
    rejection_minute(&a.occurred_at) == rejection_minute(&b.occurred_at)
        && a.downstream_key_id == b.downstream_key_id
        && a.reason == b.reason
        && a.endpoint == b.endpoint
        && a.http_status == b.http_status
}

/// Keeps the newest 100 facts. Once the per-minute budget is exhausted, a
/// matching fact in the same minute becomes one sampled row with a count;
/// the queue never grows just because the budget was exceeded.
fn enqueue_rejection(
    queue: &mut Vec<crate::proxy::usage::Rejection>,
    mut rejection: crate::proxy::usage::Rejection,
    over_budget: bool,
) {
    if over_budget
        && let Some(existing) = queue
            .iter_mut()
            .find(|existing| same_rejection_bucket(existing, &rejection))
    {
        existing.count = existing.count.saturating_add(rejection.count.max(1));
        existing.sampled = true;
        // The bucket intentionally does not include the requested model: a
        // storm across many model names must stay bounded. Null means the
        // bucket mixed models, not that the model was unknown.
        if existing.requested_model != rejection.requested_model {
            existing.requested_model = None;
        }
        return;
    }
    if queue.len() >= 100 {
        return;
    }
    rejection.count = rejection.count.max(1);
    if over_budget {
        rejection.sampled = true;
    }
    queue.push(rejection);
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConfigSource {
    ControlPlane,
    Cache,
    ManualOverride,
}
#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SignatureState {
    Valid,
    Invalid,
    Missing,
    Off,
}
#[derive(Clone, Copy, Default)]
pub enum SignatureMode {
    Off,
    #[default]
    Warn,
    Enforce,
}
#[derive(Clone, Default)]
pub struct StateOptions {
    pub validation: ValidationOptions,
    pub cache: Option<ConfigCache>,
    pub override_path: Option<PathBuf>,
    pub signature_mode: SignatureMode,
    pub signing_key: Option<Vec<u8>>,
}
pub struct AppliedConfig {
    pub config: Config,
    /// 本快照实际生效的出站策略；快照字段存在时覆盖部署默认值。
    pub validation: ValidationOptions,
    pub bytes: Arc<[u8]>,
    pub hash: String,
    pub etag: String,
    pub source: ConfigSource,
    pub signature_state: SignatureState,
    pub last_controlled_at: Option<DateTime<Utc>>,
}
pub struct CoreState {
    pub instance_id: String,
    pub options: StateOptions,
    /// In-flight requests for `GET /internal/v1/live`; metadata only.
    pub live: Arc<LiveRegistry>,
    /// Automatic per-(upstream, model) 429 cooldowns. Core-local and not part
    /// of the configuration snapshot.
    pub ratelimit: RateLimiter,
    /// 出站代理池的成员选择与冷却；core 本地，不进快照、不落库。
    pub egress: EgressSelector,
    current: RwLock<Option<Arc<AppliedConfig>>>,
    pub draining: AtomicBool,
    pub inflight: AtomicU64,
    keys: Mutex<HashMap<String, u64>>,
    pub signature_invalid_total: AtomicU64,
    pub requests_total: AtomicU64,
    /// 按端点标签分类的请求计数；顺序与 `telemetry::ENDPOINTS` 一致。
    pub endpoint_requests: [AtomicU64; crate::telemetry::ENDPOINTS.len()],
    /// Requests whose name matched neither a route rule nor a system model.
    /// Distinct from `model_not_allowed`, which means the name resolved but the
    /// key may not use it.
    pub model_not_found_total: AtomicU64,
    /// 404s where routing is engaged in the snapshot but this reader was handed
    /// none of the rules. During a rolling upgrade the control plane renders the
    /// older shape for cores that predate position, so this counter is the only
    /// signal that a request failed because the instance is behind, not because
    /// the operator typed a wrong name.
    pub route_table_absent_total: AtomicU64,
    spool: Mutex<Option<Arc<Spool>>>,
    /// Bounded pre-forward rejection queue; the usage sender drains it.
    pub rejections: Arc<Mutex<Vec<crate::proxy::usage::Rejection>>>,
    rejection_bucket: Mutex<(Instant, f64)>,
    pub started_at: DateTime<Utc>,
}
impl CoreState {
    pub fn new(instance_id: String, options: StateOptions) -> Arc<Self> {
        let live = Arc::new(LiveRegistry::new(instance_id.clone()));
        Arc::new(Self {
            instance_id,
            options,
            live,
            ratelimit: RateLimiter::new(),
            egress: EgressSelector::new(),
            current: RwLock::new(None),
            draining: AtomicBool::new(false),
            inflight: AtomicU64::new(0),
            keys: Mutex::new(HashMap::new()),
            signature_invalid_total: AtomicU64::new(0),
            requests_total: AtomicU64::new(0),
            endpoint_requests: std::array::from_fn(|_| AtomicU64::new(0)),
            model_not_found_total: AtomicU64::new(0),
            route_table_absent_total: AtomicU64::new(0),
            spool: Mutex::new(None),
            rejections: Arc::new(Mutex::new(Vec::new())),
            rejection_bucket: Mutex::new((Instant::now(), 120.0)),
            started_at: Utc::now(),
        })
    }
    pub fn snapshot(&self) -> Option<Arc<AppliedConfig>> {
        self.current.read().expect("config lock poisoned").clone()
    }
    pub fn live_snapshot(&self) -> LiveSnapshot {
        self.live.snapshot()
    }
    /// 认证通过即计一次数据面请求，并按端点标签分开累计。
    pub fn count_request(&self, path: &str) {
        self.requests_total.fetch_add(1, Ordering::Relaxed);
        if let Some(index) = crate::telemetry::endpoint_index(path) {
            self.endpoint_requests[index].fetch_add(1, Ordering::Relaxed);
        }
    }
    pub fn attach_spool(&self, spool: Arc<Spool>) {
        *self.spool.lock().expect("spool lock poisoned") = Some(spool);
    }
    pub fn spool_stats(&self) -> SpoolStats {
        self.spool
            .lock()
            .ok()
            .and_then(|s| s.as_ref().and_then(|sp| sp.stats().ok()))
            .unwrap_or_default()
    }
    pub fn spool_attached(&self) -> bool {
        self.spool.lock().map(|s| s.is_some()).unwrap_or(false)
    }
    pub fn record_rejection(&self, rejection: crate::proxy::usage::Rejection) {
        let snapshot = self.snapshot();
        if snapshot
            .as_ref()
            .is_some_and(|snapshot| !snapshot.config.features.route_trace)
        {
            return;
        }
        let budget = snapshot
            .as_ref()
            .map(|snapshot| snapshot.config.usage.rejection_budget_per_minute.max(1))
            .unwrap_or(60);
        let burst = snapshot
            .as_ref()
            .map(|snapshot| snapshot.config.usage.rejection_burst.max(1))
            .unwrap_or(120);
        let Ok(mut bucket) = self.rejection_bucket.lock() else {
            return;
        };
        let now = Instant::now();
        let elapsed = now.duration_since(bucket.0).as_secs_f64();
        bucket.1 = (bucket.1 + elapsed * budget as f64 / 60.0).min(burst as f64);
        bucket.0 = now;
        let over_budget = bucket.1 < 1.0;
        if !over_budget {
            bucket.1 -= 1.0;
        }
        drop(bucket);
        if let Ok(mut queue) = self.rejections.lock() {
            enqueue_rejection(&mut queue, rejection, over_budget);
        }
    }
    pub fn pending_rejections(&self) -> Vec<crate::proxy::usage::Rejection> {
        self.rejections
            .lock()
            .map(|queue| queue.clone())
            .unwrap_or_default()
    }
    pub fn acknowledge_rejections(&self, sent: &[crate::proxy::usage::Rejection]) {
        if let Ok(mut queue) = self.rejections.lock() {
            crate::usage_client::acknowledge_sent(&mut queue, sent);
        }
    }
    pub fn ready(&self) -> bool {
        self.snapshot().is_some() && !self.draining.load(Ordering::Acquire)
    }
    pub fn override_active(&self) -> bool {
        self.options
            .override_path
            .as_ref()
            .is_some_and(|p| p.exists())
    }
    pub fn apply(
        &self,
        bytes: &[u8],
        source: ConfigSource,
        signature: Option<&str>,
    ) -> Result<Arc<AppliedConfig>, ConfigError> {
        if source == ConfigSource::ControlPlane && self.override_active() {
            return Err(ConfigError("override_active".into()));
        }
        let config = Config::parse(bytes, &self.instance_id, &self.options.validation)?;
        let validation = config.validation_options(self.options.validation);
        let signature_state = self.check_signature(bytes, source, signature)?;
        let hash = format!("sha256:{}", hex::encode(Sha256::digest(bytes)));
        let mut current = self.current.write().expect("config lock poisoned");
        if let Some(old) = current.as_ref()
            && source != ConfigSource::ManualOverride
            && (config.revision < old.config.revision
                || (config.revision == old.config.revision && old.bytes.as_ref() != bytes))
        {
            return Err(ConfigError("stale_revision".into()));
        }
        if let Some(old) = current.as_ref()
            && old.bytes.as_ref() == bytes
            && old.source == source
        {
            return Ok(old.clone());
        }
        let last_controlled_at = if source == ConfigSource::ControlPlane {
            Some(Utc::now())
        } else {
            current.as_ref().and_then(|c| c.last_controlled_at)
        };
        let applied = Arc::new(AppliedConfig {
            etag: format!("\"{}\"", config.revision),
            config,
            validation,
            bytes: Arc::from(bytes),
            hash,
            source,
            signature_state,
            last_controlled_at,
        });
        *current = Some(applied.clone());
        // 缓存失败不能撤销已验证的内存配置，也不能将缓存声明为控制面应用确认。
        if source == ConfigSource::ControlPlane
            && let Some(cache) = &self.options.cache
        {
            let envelope = json!({"bytes":base64::Engine::encode(&base64::engine::general_purpose::STANDARD,bytes),"signature":signature});
            if cache
                .write(&serde_json::to_vec(&envelope).expect("cache envelope serializable"))
                .is_err()
            {
                tracing::warn!("config cache write failed");
            }
        }
        Ok(applied)
    }
    /// Verifies a pushed body without applying it. The push handler reports this
    /// state in its ack even when the bytes are identical to the applied
    /// revision, so a rotated key cannot keep claiming `valid`.
    pub fn check_signature(
        &self,
        bytes: &[u8],
        source: ConfigSource,
        signature: Option<&str>,
    ) -> Result<SignatureState, ConfigError> {
        if matches!(self.options.signature_mode, SignatureMode::Off) {
            return Ok(SignatureState::Off);
        }
        let state = match (signature, self.options.signing_key.as_ref()) {
            (None, _) => SignatureState::Missing,
            (Some(s), Some(key)) => {
                let valid = s
                    .strip_prefix("sha256=")
                    .and_then(|v| hex::decode(v).ok())
                    .is_some_and(|digest| {
                        let mut mac = Hmac::<Sha256>::new_from_slice(key)
                            .expect("HMAC accepts arbitrary key");
                        mac.update(bytes);
                        mac.verify_slice(&digest).is_ok()
                    });
                if valid {
                    SignatureState::Valid
                } else {
                    SignatureState::Invalid
                }
            }
            _ => SignatureState::Invalid,
        };
        if !matches!(state, SignatureState::Valid) {
            let unsigned_override = source == ConfigSource::ManualOverride
                && serde_json::from_slice::<Value>(bytes)
                    .ok()
                    .is_some_and(|v| v["allow_unsigned"] == true);
            if matches!(self.options.signature_mode, SignatureMode::Enforce) && !unsigned_override {
                return Err(ConfigError("signature".into()));
            }
            if signature.is_some() || self.options.signing_key.is_some() || unsigned_override {
                self.signature_invalid_total.fetch_add(1, Ordering::Relaxed);
                tracing::warn!("config signature missing or invalid");
            }
        }
        Ok(state)
    }
    pub fn load_override(&self) -> Result<bool, ConfigError> {
        let Some(path) = self.options.override_path.as_ref().filter(|p| p.exists()) else {
            return Ok(false);
        };
        let metadata =
            std::fs::symlink_metadata(path).map_err(|_| ConfigError("override.read".into()))?;
        if !metadata.is_file() {
            return Err(ConfigError("override.file".into()));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o777 != 0o600 {
                return Err(ConfigError("override.permissions".into()));
            }
        }
        let bytes = std::fs::read(path).map_err(|_| ConfigError("override.read".into()))?;
        self.apply(&bytes, ConfigSource::ManualOverride, None)?;
        tracing::warn!("manual configuration override active");
        Ok(true)
    }
    pub fn load_cache(&self) -> Result<bool, ConfigError> {
        let Some(cache) = &self.options.cache else {
            return Ok(false);
        };
        let envelope: Value = serde_json::from_slice(&cache.read()?)
            .map_err(|_| ConfigError("cache.envelope".into()))?;
        let bytes = base64::Engine::decode(
            &base64::engine::general_purpose::STANDARD,
            envelope["bytes"]
                .as_str()
                .ok_or_else(|| ConfigError("cache.envelope".into()))?,
        )
        .map_err(|_| ConfigError("cache.envelope".into()))?;
        self.apply(&bytes, ConfigSource::Cache, envelope["signature"].as_str())?;
        Ok(true)
    }
    pub fn acquire(
        self: &Arc<Self>,
        key: &str,
        total_limit: u64,
        key_limit: u64,
    ) -> Option<InflightGuard> {
        let mut keys = self.keys.lock().expect("key lock poisoned");
        let count = keys.entry(key.to_owned()).or_default();
        if self.draining.load(Ordering::Acquire)
            || *count >= key_limit
            || self.inflight.load(Ordering::Acquire) >= total_limit
        {
            return None;
        }
        *count += 1;
        self.inflight.fetch_add(1, Ordering::AcqRel);
        Some(InflightGuard {
            state: self.clone(),
            key: key.to_owned(),
        })
    }
    pub fn authenticate<'a>(
        &self,
        config: &'a Config,
        token: &str,
    ) -> Option<&'a crate::config::DownstreamKey> {
        let digest = Sha256::digest(token.as_bytes());
        // 始终比较全部 Key，不在首个匹配位置提前返回。
        let mut found = None;
        for key in &config.downstream_keys {
            let expected = hex::decode(&key.sha256).unwrap_or_default();
            if bool::from(digest.as_slice().ct_eq(&expected)) && key.enabled {
                found = Some(key);
            }
        }
        found
    }
    pub fn status(&self) -> Value {
        let snapshot = self.snapshot();
        let config=snapshot.as_ref().map(|s|json!({"revision":s.config.revision,"hash":s.hash,"schema_version":s.config.config_schema_version,"source":s.source,"signature_state":s.signature_state,"override_active":self.override_active()}));
        let policy=snapshot.as_ref().map(|s|json!({"source":s.config.status_rewrite.policy_source,"schema_version":s.config.status_rewrite.schema_version,"hash":s.config.status_rewrite.policy_hash}));
        let spool = self.spool_stats();
        let attached = self.spool_attached();
        let oldest = self.spool.lock().ok().and_then(|s| {
            s.as_ref()
                .and_then(|sp| sp.oldest_unacked_at().ok().flatten())
        });
        json!({"instance_id":self.instance_id,"version":crate::version::VERSION,"config":config,"status_rewrite_policy":policy,"last_controlled_at":snapshot.as_ref().and_then(|s|s.last_controlled_at),"inflight":self.inflight.load(Ordering::Acquire),"requests_total":self.requests_total.load(Ordering::Relaxed),"spool":{"attached":attached,"bytes":spool.bytes,"unacked_events":spool.unacked_events,"oldest_unacked_at":oldest,"oldest_unacked_seconds":spool.oldest_unacked_seconds,"last_ack_seq":spool.last_ack_seq,"dropped_total":spool.dropped_total},"draining":self.draining.load(Ordering::Acquire),"started_at":self.started_at,"features":crate::telemetry::FEATURES})
    }
}
pub struct InflightGuard {
    state: Arc<CoreState>,
    key: String,
}

#[cfg(test)]
mod tests {
    use super::{enqueue_rejection, same_rejection_bucket};
    use crate::proxy::usage::Rejection;

    fn rejection(occurred_at: &str, reason: &str) -> Rejection {
        Rejection {
            occurred_at: occurred_at.into(),
            request_id: "0193f0c2-7b1a-7c3e-9f00-000000000005".into(),
            downstream_key_id: Some("0193f0c2-7b1a-7c3e-9f00-000000000001".into()),
            requested_model: Some("gpt-5".into()),
            endpoint: Some("/v1/chat/completions".into()),
            reason: reason.into(),
            detail: None,
            http_status: 404,
            count: 1,
            sampled: false,
        }
    }

    #[test]
    fn over_budget_same_minute_aggregates_one_sampled_row() {
        let mut queue = Vec::new();
        enqueue_rejection(
            &mut queue,
            rejection("2026-12-09T12:00:01Z", "model_not_found"),
            false,
        );
        enqueue_rejection(
            &mut queue,
            rejection("2026-12-09T12:00:42Z", "model_not_found"),
            true,
        );
        enqueue_rejection(
            &mut queue,
            rejection("2026-12-09T12:00:59Z", "model_not_found"),
            true,
        );
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].count, 3);
        assert!(queue[0].sampled);
    }

    #[test]
    fn different_minute_or_reason_stays_separate() {
        let mut queue = Vec::new();
        enqueue_rejection(
            &mut queue,
            rejection("2026-12-09T12:00:01Z", "model_not_found"),
            true,
        );
        enqueue_rejection(
            &mut queue,
            rejection("2026-12-09T12:01:01Z", "model_not_found"),
            true,
        );
        enqueue_rejection(
            &mut queue,
            rejection("2026-12-09T12:01:02Z", "model_not_allowed"),
            true,
        );
        assert_eq!(queue.len(), 3);
        assert!(queue.iter().all(|row| row.sampled));
        assert!(!same_rejection_bucket(&queue[0], &queue[1]));
    }

    #[test]
    fn mixed_models_share_a_bucket_and_clear_the_model() {
        let mut queue = Vec::new();
        let mut first = rejection("2026-12-09T12:00:01Z", "model_not_found");
        first.requested_model = Some("model-a".into());
        let mut second = first.clone();
        second.requested_model = Some("model-b".into());
        enqueue_rejection(&mut queue, first, true);
        enqueue_rejection(&mut queue, second, true);
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].count, 2);
        assert_eq!(queue[0].requested_model, None);
        assert!(queue[0].sampled);
    }

    #[test]
    fn different_endpoint_or_status_stays_separate() {
        let mut queue = Vec::new();
        let mut first = rejection("2026-12-09T12:00:01Z", "feature_disabled");
        first.endpoint = Some("/v1/chat/completions".into());
        first.http_status = 400;
        let mut second = first.clone();
        second.endpoint = Some("/v1/images/generations".into());
        second.http_status = 403;
        enqueue_rejection(&mut queue, first, true);
        enqueue_rejection(&mut queue, second, true);
        assert_eq!(queue.len(), 2);
    }
}
impl Drop for InflightGuard {
    fn drop(&mut self) {
        let mut keys = self.state.keys.lock().expect("key lock poisoned");
        if let Some(count) = keys.get_mut(&self.key) {
            *count -= 1;
            if *count == 0 {
                keys.remove(&self.key);
            }
        }
        self.state.inflight.fetch_sub(1, Ordering::AcqRel);
    }
}
