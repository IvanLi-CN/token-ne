use super::FAULT_TTL;
use super::cache::{LruCache, supersedes};
use super::model::{AffinityKey, Binding, Fallback, Resolution, Source};
use super::snapshot::{ObserveJob, SnapshotPage};
use super::{
    CACHE_BYTES, CACHE_LIMIT, EMPTY_TTL, ERROR_TTL, OBSERVE_QUEUE_BYTES, OBSERVE_QUEUE_EVENTS,
};
use crate::proxy::commit::{ForwardingFacts, Outcome};
use crate::telemetry::ControlPlane;
use serde::Deserialize;
use serde_json::json;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU64, Ordering},
};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use uuid::Uuid;

#[derive(Clone, Debug, Default, Deserialize)]
struct ObserveResponse {
    #[serde(default)]
    applied: bool,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    epoch: u64,
    #[serde(default)]
    fallback: Option<Fallback>,
    #[serde(default)]
    exact: Option<Binding>,
    #[serde(default)]
    recent_upstreams: Vec<String>,
}

/// One core-local cache and control-plane client. Manual epochs are global:
/// when the snapshot epoch changes every entry is discarded, and a targeted
/// invalidation additionally drops just the repaired conversation.
pub struct AffinityRuntime {
    control: ControlPlane,
    instance: String,
    cache: Mutex<LruCache>,
    pub(super) manual_epoch: AtomicU64,
    config_epoch: AtomicU64,
    prewarm_started: AtomicU64,
    observe_tx: mpsc::Sender<ObserveJob>,
    observe_rx: Mutex<Option<mpsc::Receiver<ObserveJob>>>,
    observe_bytes: AtomicU64,
    cache_hits: AtomicU64,
    negative_hits: AtomicU64,
    cache_misses: AtomicU64,
    resolve_micros: AtomicU64,
    resolve_errors: AtomicU64,
    manual_unknown: AtomicU64,
    observe_dropped: AtomicU64,
    observe_failed: AtomicU64,
    observe_rejected: AtomicU64,
    prewarm_rows: AtomicU64,
    prewarm_failures: AtomicU64,
    prewarm_micros: AtomicU64,
}

impl AffinityRuntime {
    pub fn new(control: ControlPlane, instance: String) -> Self {
        let (observe_tx, observe_rx) = mpsc::channel(OBSERVE_QUEUE_EVENTS);
        Self {
            control,
            instance,
            cache: Mutex::new(LruCache::new(CACHE_LIMIT, CACHE_BYTES)),
            manual_epoch: AtomicU64::new(0),
            config_epoch: AtomicU64::new(0),
            prewarm_started: AtomicU64::new(0),
            observe_tx,
            observe_rx: Mutex::new(Some(observe_rx)),
            observe_bytes: AtomicU64::new(0),
            cache_hits: AtomicU64::new(0),
            negative_hits: AtomicU64::new(0),
            cache_misses: AtomicU64::new(0),
            resolve_micros: AtomicU64::new(0),
            resolve_errors: AtomicU64::new(0),
            manual_unknown: AtomicU64::new(0),
            observe_dropped: AtomicU64::new(0),
            observe_failed: AtomicU64::new(0),
            observe_rejected: AtomicU64::new(0),
            prewarm_rows: AtomicU64::new(0),
            prewarm_failures: AtomicU64::new(0),
            prewarm_micros: AtomicU64::new(0),
        }
    }

    /// Start the bounded observe queue. The worker is intentionally sequential:
    /// a control-plane outage must backpressure into the bounded queue rather
    /// than create unbounded tasks.
    pub fn start(self: &Arc<Self>) {
        let Some(mut rx) = self.observe_rx.lock().ok().and_then(|mut slot| slot.take()) else {
            return;
        };
        let runtime = self.clone();
        tokio::spawn(async move {
            while let Some(job) = rx.recv().await {
                runtime
                    .observe_bytes
                    .fetch_sub(job.bytes as u64, Ordering::AcqRel);
                let epoch = runtime.manual_epoch.load(Ordering::Acquire);
                match tokio::time::timeout(
                    Duration::from_secs(2),
                    runtime.control.affinity_observe(job.body),
                )
                .await
                {
                    Ok(Ok(value)) => {
                        if let Ok(response) = serde_json::from_value::<ObserveResponse>(value) {
                            if !response.applied
                                && !matches!(response.reason.as_str(), "not_complete_success")
                            {
                                runtime.observe_rejected.fetch_add(1, Ordering::Relaxed);
                            }
                            runtime.record_observed_tokens(&job.key, &response.exact);
                            let resolution = Resolution {
                                epoch: response.epoch,
                                fallback: response.fallback,
                                exact: response.exact,
                                recent_upstreams: response.recent_upstreams,
                            };
                            if response.reason == "stale_epoch" {
                                runtime.invalidate_key(&job.key);
                            }
                            let ttl = resolution.is_empty().then_some(EMPTY_TTL);
                            // Rejections carry the server's authoritative snapshot and
                            // must replace even a higher local generation.
                            if matches!(
                                response.reason.as_str(),
                                "stale_epoch"
                                    | "generation_conflict"
                                    | "unknown_binding"
                                    | "fallback_mismatch"
                            ) {
                                runtime.store_correction(job.key, resolution, ttl, epoch);
                            } else {
                                runtime.store(job.key, resolution, ttl, epoch);
                            }
                        }
                    }
                    Ok(Err(error)) => {
                        runtime.observe_failed.fetch_add(1, Ordering::Relaxed);
                        tracing::debug!(%error, "affinity observation deferred");
                    }
                    Err(_) => {
                        runtime.observe_failed.fetch_add(1, Ordering::Relaxed);
                        tracing::debug!("affinity observation timed out");
                    }
                }
            }
        });
    }

    /// Prewarm lazily when the feature is enabled after startup. The flag makes
    /// repeated requests cheap; a failed page ends the pass and the next
    /// validation still works through resolve.
    pub fn ensure_prewarm(self: &Arc<Self>) {
        if self.prewarm_started.swap(1, Ordering::AcqRel) == 0 {
            tokio::spawn(self.clone().prewarm());
        }
    }

    fn finish_prewarm(&self, started: Instant, failed: bool) {
        self.prewarm_micros.store(
            started.elapsed().as_micros().min(u64::MAX as u128) as u64,
            Ordering::Relaxed,
        );
        if failed {
            self.prewarm_started.store(0, Ordering::Release);
        }
    }

    pub fn metrics(&self) -> String {
        let (size, bytes, evictions, pinned_evictions) = self
            .cache
            .lock()
            .map(|cache| {
                (
                    cache.len(),
                    cache.bytes(),
                    cache.evictions,
                    cache.pinned_evictions,
                )
            })
            .unwrap_or((0, 0, 0, 0));
        format!(
            "# TYPE token_ne_core_affinity_cache_entries gauge\ntoken_ne_core_affinity_cache_entries {size}\n# TYPE token_ne_core_affinity_cache_bytes gauge\ntoken_ne_core_affinity_cache_bytes {bytes}\n# TYPE token_ne_core_affinity_cache_evictions_total counter\ntoken_ne_core_affinity_cache_evictions_total {evictions}\n# TYPE token_ne_core_affinity_cache_pinned_evictions_total counter\ntoken_ne_core_affinity_cache_pinned_evictions_total {pinned_evictions}\n# TYPE token_ne_core_affinity_cache_hits_total counter\ntoken_ne_core_affinity_cache_hits_total {}\n# TYPE token_ne_core_affinity_negative_hits_total counter\ntoken_ne_core_affinity_negative_hits_total {}\n# TYPE token_ne_core_affinity_cache_misses_total counter\ntoken_ne_core_affinity_cache_misses_total {}\n# TYPE token_ne_core_affinity_resolve_duration_seconds gauge\ntoken_ne_core_affinity_resolve_duration_seconds {}\n# TYPE token_ne_core_affinity_resolve_errors_total counter\ntoken_ne_core_affinity_resolve_errors_total {}\n# TYPE token_ne_core_affinity_manual_unknown_total counter\ntoken_ne_core_affinity_manual_unknown_total {}\n# TYPE token_ne_core_affinity_observe_dropped_total counter\ntoken_ne_core_affinity_observe_dropped_total {}\n# TYPE token_ne_core_affinity_observe_failed_total counter\ntoken_ne_core_affinity_observe_failed_total {}\n# TYPE token_ne_core_affinity_observe_rejected_total counter\ntoken_ne_core_affinity_observe_rejected_total {}\n# TYPE token_ne_core_affinity_observe_queued_bytes gauge\ntoken_ne_core_affinity_observe_queued_bytes {}\n# TYPE token_ne_core_affinity_prewarm_rows_total counter\ntoken_ne_core_affinity_prewarm_rows_total {}\n# TYPE token_ne_core_affinity_prewarm_failures_total counter\ntoken_ne_core_affinity_prewarm_failures_total {}\n# TYPE token_ne_core_affinity_prewarm_duration_seconds gauge\ntoken_ne_core_affinity_prewarm_duration_seconds {}\n",
            self.cache_hits.load(Ordering::Relaxed),
            self.negative_hits.load(Ordering::Relaxed),
            self.cache_misses.load(Ordering::Relaxed),
            self.resolve_micros.load(Ordering::Relaxed) as f64 / 1_000_000.0,
            self.resolve_errors.load(Ordering::Relaxed),
            self.manual_unknown.load(Ordering::Relaxed),
            self.observe_dropped.load(Ordering::Relaxed),
            self.observe_failed.load(Ordering::Relaxed),
            self.observe_rejected.load(Ordering::Relaxed),
            self.observe_bytes.load(Ordering::Relaxed),
            self.prewarm_rows.load(Ordering::Relaxed),
            self.prewarm_failures.load(Ordering::Relaxed),
            self.prewarm_micros.load(Ordering::Relaxed) as f64 / 1_000_000.0,
        )
    }

    pub fn set_epoch(&self, epoch: u64) {
        self.manual_epoch.fetch_max(epoch, Ordering::AcqRel);
        let previous = self.config_epoch.fetch_max(epoch, Ordering::AcqRel);
        if epoch > previous
            && let Ok(mut cache) = self.cache.lock()
        {
            cache.clear();
        }
    }

    pub fn invalidate(&self, manual_epoch: u64, clear_all: bool, keys: &[(String, String)]) {
        self.manual_epoch.fetch_max(manual_epoch, Ordering::AcqRel);
        if let Ok(mut cache) = self.cache.lock() {
            if clear_all {
                cache.clear();
                return;
            }
            cache.retain(|key| {
                !keys.iter().any(|(downstream, prompt)| {
                    key.downstream_key_id == *downstream && key.prompt_cache_key == *prompt
                })
            });
        }
    }

    fn invalidate_key(&self, key: &AffinityKey) {
        if let Ok(mut cache) = self.cache.lock() {
            cache.retain(|candidate| {
                candidate.downstream_key_id != key.downstream_key_id
                    || candidate.prompt_cache_key != key.prompt_cache_key
            });
        }
    }

    pub(super) fn cached(&self, key: &AffinityKey) -> Option<Resolution> {
        self.cache.lock().ok()?.get(key)
    }

    pub(super) fn store(
        &self,
        key: AffinityKey,
        resolution: Resolution,
        ttl: Option<Duration>,
        epoch: u64,
    ) {
        if let Ok(mut cache) = self.cache.lock() {
            if self.manual_epoch.load(Ordering::Acquire) != epoch {
                return;
            }
            if let Some(existing) = cache.entries.get(&key)
                && !supersedes(&existing.resolution, &resolution)
            {
                return;
            }
            cache.insert(key, resolution, ttl);
        }
    }

    pub(super) fn store_correction(
        &self,
        key: AffinityKey,
        resolution: Resolution,
        ttl: Option<Duration>,
        epoch: u64,
    ) {
        if let Ok(mut cache) = self.cache.lock() {
            if self.manual_epoch.load(Ordering::Acquire) != epoch {
                return;
            }
            cache.insert(key, resolution, ttl);
        }
    }

    /// A confirmed observation keeps the binding generation but may carry a
    /// newer context token count. `store`/`supersedes` ignore same-generation
    /// snapshots, so refresh the field on the existing entry explicitly.
    pub(super) fn record_observed_tokens(&self, key: &AffinityKey, exact: &Option<Binding>) {
        let Some(binding) = exact else {
            return;
        };
        let Some(tokens) = binding.last_input_tokens else {
            return;
        };
        if let Ok(mut cache) = self.cache.lock() {
            cache.observe_tokens(key, binding.generation, tokens);
        }
    }

    /// Record that a candidate upstream failed an attempt for this conversation.
    pub fn mark_fault(&self, key: &AffinityKey, upstream_id: &str) {
        if let Ok(mut cache) = self.cache.lock() {
            cache.mark_fault(key, upstream_id, FAULT_TTL);
        }
    }

    /// Whether a candidate is inside its fault window for this conversation.
    pub fn faulted(&self, key: &AffinityKey, upstream_id: &str) -> bool {
        let Ok(mut cache) = self.cache.lock() else {
            return false;
        };
        cache.faulted(key, upstream_id)
    }

    pub fn clear_fault(&self, key: &AffinityKey, upstream_id: &str) {
        if let Ok(mut cache) = self.cache.lock() {
            cache.clear_fault(key, upstream_id);
        }
    }

    /// Post-commit failures never pass through the retry loop, so the terminal
    /// observation is their only fault signal.
    pub fn mark_fault_from_facts(&self, facts: &ForwardingFacts) {
        let (Some(prompt_cache_key), Some(resolved_model), Some(upstream_id)) = (
            facts.prompt_cache_key.as_deref(),
            facts.resolved_model.as_deref(),
            facts.upstream_id.as_deref(),
        ) else {
            return;
        };
        let key = AffinityKey {
            downstream_key_id: facts.downstream_key_id.clone(),
            prompt_cache_key: prompt_cache_key.to_owned(),
            resolved_model_id: resolved_model.to_owned(),
        };
        if facts.outcome == Outcome::Success && facts.status.is_some_and(|status| status < 400) {
            self.clear_fault(&key, upstream_id);
            return;
        }
        // `facts.status` is the downstream status after a fixed local mapping
        // or status rewrite. The client-error exclusion must use the real
        // upstream status when one was recorded.
        let upstream_status = facts.status_rewritten_from.or(facts.status);
        if facts.outcome != Outcome::UpstreamError
            || facts.affinity_epoch.is_none()
            || upstream_status.is_some_and(|status| matches!(status, 400 | 404 | 409 | 422))
        {
            return;
        }
        self.mark_fault(&key, upstream_id);
    }

    pub(super) fn store_prewarm(
        &self,
        key: AffinityKey,
        resolution: Resolution,
        epoch: u64,
    ) -> bool {
        let Ok(mut cache) = self.cache.lock() else {
            return false;
        };
        if self.manual_epoch.load(Ordering::Acquire) != epoch {
            return false;
        }
        if let Some(existing) = cache.entries.get(&key)
            && !supersedes(&existing.resolution, &resolution)
        {
            return false;
        }
        cache.insert(key, resolution, None);
        true
    }

    pub async fn resolve(&self, key: &AffinityKey, requested_model: &str) -> Resolution {
        if let Some(cached) = self.cached(key) {
            self.cache_hits.fetch_add(1, Ordering::Relaxed);
            if cached.is_empty() {
                self.negative_hits.fetch_add(1, Ordering::Relaxed);
            }
            return cached;
        }
        self.cache_misses.fetch_add(1, Ordering::Relaxed);
        let epoch = self.manual_epoch.load(Ordering::Acquire);
        let started = Instant::now();
        let fetched: Option<Resolution> = tokio::time::timeout(
            Duration::from_millis(500),
            self.control.affinity_resolve(
                &self.instance,
                &key.downstream_key_id,
                &key.prompt_cache_key,
                &key.resolved_model_id,
                requested_model,
            ),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .and_then(|value| serde_json::from_value(value).ok());
        self.resolve_micros.store(
            started.elapsed().as_micros().min(u64::MAX as u128) as u64,
            Ordering::Relaxed,
        );
        match fetched {
            Some(resolution) => {
                let ttl = resolution.is_empty().then_some(EMPTY_TTL);
                self.store(key.clone(), resolution.clone(), ttl, epoch);
                resolution
            }
            None => {
                self.resolve_errors.fetch_add(1, Ordering::Relaxed);
                if self.manual_epoch.load(Ordering::Acquire) > 0 {
                    self.manual_unknown.fetch_add(1, Ordering::Relaxed);
                }
                let empty = Resolution::default();
                self.store(key.clone(), empty.clone(), Some(ERROR_TTL), epoch);
                empty
            }
        }
    }

    /// Prewarm exact bindings from bounded snapshot pages. Fallback-only keys
    /// stay lazy because the cache is keyed by a resolved model.
    pub async fn prewarm(self: Arc<Self>) {
        let started = Instant::now();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut cursor = None;
        let mut inserted = 0usize;
        let mut epoch_baseline = None;
        for _ in 0..10 {
            if tokio::time::Instant::now() >= deadline {
                self.finish_prewarm(started, true);
                return;
            }
            let mut page = None;
            for attempt in 0..3 {
                if tokio::time::Instant::now() >= deadline {
                    break;
                }
                let attempt_deadline =
                    (tokio::time::Instant::now() + Duration::from_secs(2)).min(deadline);
                page = tokio::time::timeout_at(
                    attempt_deadline,
                    self.control.affinity_snapshot(cursor.as_deref()),
                )
                .await
                .ok()
                .and_then(Result::ok)
                .and_then(|value| serde_json::from_value::<SnapshotPage>(value).ok());
                if page.is_some() {
                    break;
                }
                if tokio::time::Instant::now() >= deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100 << attempt)).await;
            }
            let Some(page) = page else {
                self.prewarm_failures.fetch_add(1, Ordering::Relaxed);
                tracing::debug!("affinity prewarm stopped");
                self.finish_prewarm(started, true);
                return;
            };
            match epoch_baseline {
                None => epoch_baseline = Some(page.manual_epoch),
                Some(baseline) if baseline != page.manual_epoch => {
                    self.prewarm_failures.fetch_add(1, Ordering::Relaxed);
                    self.finish_prewarm(started, true);
                    return;
                }
                Some(_) => {}
            }
            self.set_epoch(page.manual_epoch);
            if self.manual_epoch.load(Ordering::Acquire) != page.manual_epoch {
                self.prewarm_failures.fetch_add(1, Ordering::Relaxed);
                self.finish_prewarm(started, true);
                return;
            }
            for key in page.keys {
                for binding in key.exacts {
                    if binding.upstream_id.is_empty() || binding.resolved_model_id.is_empty() {
                        continue;
                    }
                    let resolution = Resolution {
                        epoch: key.epoch,
                        fallback: key.fallback.as_ref().map(|fallback| Fallback {
                            upstream_id: fallback.upstream_id.clone(),
                        }),
                        exact: Some(Binding {
                            upstream_id: binding.upstream_id,
                            generation: binding.generation,
                            source: binding.source,
                            last_input_tokens: binding.last_input_tokens,
                        }),
                        recent_upstreams: binding.recent_upstreams,
                    };
                    let stored = self.store_prewarm(
                        AffinityKey {
                            downstream_key_id: key.downstream_key_id.clone(),
                            prompt_cache_key: key.prompt_cache_key.clone(),
                            resolved_model_id: binding.resolved_model_id,
                        },
                        resolution,
                        page.manual_epoch,
                    );
                    if stored {
                        inserted += 1;
                        self.prewarm_rows.fetch_add(1, Ordering::Relaxed);
                    }
                    let bytes_full = self
                        .cache
                        .lock()
                        .map(|cache| cache.bytes() >= CACHE_BYTES)
                        .unwrap_or(false);
                    if inserted >= CACHE_LIMIT || bytes_full {
                        self.finish_prewarm(started, false);
                        return;
                    }
                }
            }
            if page.next_cursor.is_empty() {
                break;
            }
            cursor = Some(page.next_cursor);
        }
        self.finish_prewarm(started, false);
    }

    /// Terminal observations are fire-and-forget: a control-plane outage must
    /// not delay or fail the downstream response.
    pub fn observe(self: &Arc<Self>, facts: &ForwardingFacts) {
        if facts.affinity_epoch.is_none() {
            return;
        }
        let Some(resolved_model) = facts.resolved_model.clone() else {
            return;
        };
        let Some(upstream_id) = facts.upstream_id.clone() else {
            return;
        };
        let Some(prompt_cache_key) = facts.prompt_cache_key.clone() else {
            return;
        };
        let complete_success = facts.outcome == crate::proxy::commit::Outcome::Success
            && facts.status.is_some_and(|status| status < 400);
        if !complete_success {
            return;
        }
        let body = json!({
            "instance_id": self.instance,
            // The observation identity is core-owned: downstream request IDs
            // are client-controlled and may repeat across requests.
            "request_id": Uuid::now_v7().to_string(),
            "downstream_key_id": facts.downstream_key_id,
            "prompt_cache_key": prompt_cache_key.clone(),
            "resolved_model_id": resolved_model.clone(),
            "requested_model": facts.requested_model,
            "upstream_id": upstream_id.clone(),
            "observed_epoch": facts.affinity_epoch.unwrap_or(0),
            "observed_generation": facts.affinity_generation,
            "affinity_source": facts.affinity_source.unwrap_or(Source::Fresh).as_str(),
            "complete_success": complete_success,
            "input_tokens": facts.usage.and_then(|usage| usage.input),
        });
        let bytes = serde_json::to_vec(&body).map_or(0, |body| body.len());
        let queued = self.observe_bytes.fetch_add(bytes as u64, Ordering::AcqRel);
        if queued + bytes as u64 > OBSERVE_QUEUE_BYTES as u64 {
            self.observe_bytes.fetch_sub(bytes as u64, Ordering::AcqRel);
            self.observe_dropped.fetch_add(1, Ordering::Relaxed);
            return;
        }
        let job = ObserveJob {
            body,
            key: AffinityKey {
                downstream_key_id: facts.downstream_key_id.clone(),
                prompt_cache_key,
                resolved_model_id: resolved_model,
            },
            bytes,
        };
        if let Err(mpsc::error::TrySendError::Full(job)) = self.observe_tx.try_send(job) {
            self.observe_bytes
                .fetch_sub(job.bytes as u64, Ordering::AcqRel);
            self.observe_dropped.fetch_add(1, Ordering::Relaxed);
        }
    }
}
