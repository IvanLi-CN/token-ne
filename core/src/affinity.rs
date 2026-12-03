use crate::{
    proxy::{commit::ForwardingFacts, routing::Candidate},
    telemetry::ControlPlane,
};
use axum::http::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::mpsc;
use uuid::Uuid;

const EMPTY_TTL: Duration = Duration::from_secs(60);
const ERROR_TTL: Duration = Duration::from_secs(5);
const CACHE_LIMIT: usize = 10_000;
const CACHE_BYTES: usize = 16 * 1024 * 1024;
const OBSERVE_QUEUE_EVENTS: usize = 4096;
const OBSERVE_QUEUE_BYTES: usize = 4 * 1024 * 1024;

/// A conversation is identified by the downstream key plus the prompt cache
/// key. The resolved model is part of the binding key, so one conversation can
/// hold a different upstream owner per model.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct AffinityKey {
    pub downstream_key_id: String,
    pub prompt_cache_key: String,
    pub resolved_model_id: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Binding {
    pub upstream_id: String,
    #[serde(default)]
    pub generation: u64,
    #[serde(default)]
    pub source: String,
}

#[derive(Clone, Debug, Deserialize)]
struct Fallback {
    upstream_id: String,
}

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
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct Resolution {
    #[serde(default)]
    pub epoch: u64,
    #[serde(default)]
    fallback: Option<Fallback>,
    #[serde(default)]
    exact: Option<Binding>,
}

impl Resolution {
    pub fn exact_upstream(&self) -> Option<(&str, u64)> {
        self.exact
            .as_ref()
            .map(|binding| (binding.upstream_id.as_str(), binding.generation))
    }
    fn is_empty(&self) -> bool {
        self.fallback.is_none() && self.exact.is_none()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Fresh,
    Exact,
    TemporaryFailover,
    FaultFailover,
    Manual,
    Disabled,
}

impl Source {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fresh => "fresh",
            Self::Exact => "exact",
            Self::TemporaryFailover => "temporary_failover",
            Self::FaultFailover => "fault_failover",
            Self::Manual => "manual",
            Self::Disabled => "disabled",
        }
    }
}

/// Routing decision for one request. `exact_generation` is absent when the
/// first attempt did not use an exact binding, so a fallback recovery cannot
/// be mistaken for an authoritative bind.
#[derive(Clone, Debug)]
pub struct Selection {
    pub epoch: u64,
    pub source: Source,
    pub exact_generation: Option<u64>,
    pub target_upstream_id: Option<String>,
    /// A manual fallback or manual_seed binding must not fail over to another
    /// candidate; the request returns an upstream error instead.
    pub hard: bool,
    /// A hard target that is not currently routable blocks the request instead
    /// of silently selecting another upstream.
    pub blocked: bool,
}

fn length_prefixed(hash: &mut Sha256, value: &str) {
    hash.update((value.len() as u32).to_be_bytes());
    hash.update(value.as_bytes());
}

/// Deterministic fresh assignment. The contract fixes this hash so two cores
/// starting from an empty cache choose the same upstream for a conversation.
fn rank_key(
    downstream_key_id: &str,
    prompt_cache_key: &str,
    resolved_model_id: &str,
    upstream_id: &str,
) -> [u8; 16] {
    let mut hash = Sha256::new();
    hash.update(b"token-ne/affinity-rank/v1");
    for value in [
        downstream_key_id,
        prompt_cache_key,
        resolved_model_id,
        upstream_id,
    ] {
        length_prefixed(&mut hash, value);
    }
    let sum = hash.finalize();
    let mut key = [0u8; 16];
    key.copy_from_slice(&sum[..16]);
    key
}

/// Exact bindings win, then a manual fallback. Without a binding every
/// candidate is ranked by the contract hash; a manual target is a hard
/// constraint and must not fail over.
pub fn rank(
    candidates: &mut Vec<Candidate<'_>>,
    resolution: &Resolution,
    downstream_key_id: &str,
    prompt_cache_key: &str,
    resolved_model_id: &str,
) -> Selection {
    if let Some(binding) = &resolution.exact
        && let Some(index) = candidates
            .iter()
            .position(|candidate| candidate.upstream.id == binding.upstream_id)
    {
        let candidate = candidates.remove(index);
        candidates.insert(0, candidate);
        let manual = binding.source == "manual_seed";
        candidates.sort_by(|a, b| {
            rank_key(
                downstream_key_id,
                prompt_cache_key,
                resolved_model_id,
                &a.upstream.id,
            )
            .cmp(&rank_key(
                downstream_key_id,
                prompt_cache_key,
                resolved_model_id,
                &b.upstream.id,
            ))
            .then_with(|| a.upstream.id.cmp(&b.upstream.id))
        });
        if let Some(index) = candidates
            .iter()
            .position(|candidate| candidate.upstream.id == binding.upstream_id)
        {
            let candidate = candidates.remove(index);
            candidates.insert(0, candidate);
        }
        return Selection {
            epoch: resolution.epoch,
            source: if manual {
                Source::Manual
            } else {
                Source::Exact
            },
            exact_generation: Some(binding.generation),
            target_upstream_id: Some(binding.upstream_id.clone()),
            hard: manual,
            blocked: false,
        };
    }
    if let Some(binding) = &resolution.exact
        && binding.source != "manual_seed"
    {
        // The automatic exact target is not routable. This is fault failover,
        // not a fallback recovery: rank the remaining candidates fresh and
        // replace the exact bucket only after a complete success.
        candidates.sort_by(|a, b| {
            rank_key(
                downstream_key_id,
                prompt_cache_key,
                resolved_model_id,
                &a.upstream.id,
            )
            .cmp(&rank_key(
                downstream_key_id,
                prompt_cache_key,
                resolved_model_id,
                &b.upstream.id,
            ))
            .then_with(|| a.upstream.id.cmp(&b.upstream.id))
        });
        return Selection {
            epoch: resolution.epoch,
            source: Source::FaultFailover,
            exact_generation: Some(binding.generation),
            target_upstream_id: None,
            hard: false,
            blocked: false,
        };
    }
    if let Some(binding) = &resolution.exact
        && binding.source == "manual_seed"
    {
        return Selection {
            epoch: resolution.epoch,
            source: Source::Manual,
            exact_generation: Some(binding.generation),
            target_upstream_id: Some(binding.upstream_id.clone()),
            hard: true,
            blocked: true,
        };
    }
    if let Some(fallback) = &resolution.fallback {
        if let Some(index) = candidates
            .iter()
            .position(|candidate| candidate.upstream.id == fallback.upstream_id)
        {
            let candidate = candidates.remove(index);
            candidates.insert(0, candidate);
            return Selection {
                epoch: resolution.epoch,
                source: Source::Manual,
                exact_generation: None,
                target_upstream_id: Some(fallback.upstream_id.clone()),
                hard: true,
                blocked: false,
            };
        }
        return Selection {
            epoch: resolution.epoch,
            source: Source::Manual,
            exact_generation: None,
            target_upstream_id: Some(fallback.upstream_id.clone()),
            hard: true,
            blocked: true,
        };
    }
    candidates.sort_by(|a, b| {
        rank_key(
            downstream_key_id,
            prompt_cache_key,
            resolved_model_id,
            &a.upstream.id,
        )
        .cmp(&rank_key(
            downstream_key_id,
            prompt_cache_key,
            resolved_model_id,
            &b.upstream.id,
        ))
        .then_with(|| a.upstream.id.cmp(&b.upstream.id))
    });
    Selection {
        epoch: resolution.epoch,
        source: Source::Fresh,
        exact_generation: None,
        target_upstream_id: None,
        hard: false,
        blocked: false,
    }
}

/// Alias and header fallback order is fixed: explicit body fields win, then the
/// accepted sticky/prompt-cache headers, then OMP's X-Session-Id as a
/// last-resort compatibility source. The value is metadata and is normalized
/// exactly like the live conversation key.
pub fn key_from(body: &Value, headers: &HeaderMap) -> Option<String> {
    let metadata = body.get("metadata");
    let sources = [
        body.get("prompt_cache_key"),
        body.get("promptCacheKey"),
        metadata.and_then(|m| m.get("prompt_cache_key")),
        metadata.and_then(|m| m.get("promptCacheKey")),
        body.get("sticky_key"),
        body.get("stickyKey"),
        metadata.and_then(|m| m.get("sticky_key")),
        metadata.and_then(|m| m.get("stickyKey")),
    ];
    for value in sources {
        if let Some(key) = value.and_then(Value::as_str).and_then(normalize) {
            return Some(key);
        }
    }
    for name in [
        "x-sticky-key",
        "sticky-key",
        "x-prompt-cache-key",
        "prompt-cache-key",
        "x-openai-prompt-cache-key",
        "x-session-id",
    ] {
        if let Some(value) = headers.get(name).and_then(|v| v.to_str().ok())
            && let Some(key) = normalize(value)
        {
            return Some(key);
        }
    }
    None
}

fn normalize(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() || value.contains('\0') {
        return None;
    }
    let truncated: String = value.chars().take(256).collect();
    let normalized = truncated.trim_end();
    (!normalized.is_empty()).then(|| normalized.to_owned())
}

#[derive(Clone)]
struct CacheEntry {
    resolution: Resolution,
    expires: Option<Instant>,
    bytes: usize,
    seq: u64,
}

/// Bounded cache with LRU eviction. Manual fallback and manual_seed entries are
/// pinned: automatic entries are evicted first, then the oldest pinned entry
/// only when the hard capacity or byte budget leaves no alternative.
struct LruCache {
    entries: HashMap<AffinityKey, CacheEntry>,
    order: BTreeMap<u64, AffinityKey>,
    next_seq: u64,
    bytes: usize,
    limit: usize,
    byte_limit: usize,
    evictions: u64,
    pinned_evictions: u64,
}

impl LruCache {
    fn new(limit: usize, byte_limit: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: BTreeMap::new(),
            next_seq: 0,
            bytes: 0,
            limit,
            byte_limit,
            evictions: 0,
            pinned_evictions: 0,
        }
    }

    fn len(&self) -> usize {
        self.entries.len()
    }

    fn bytes(&self) -> usize {
        self.bytes
    }

    fn get(&mut self, key: &AffinityKey) -> Option<Resolution> {
        let expired = self
            .entries
            .get(key)
            .is_some_and(|entry| entry.expires.is_some_and(|at| at <= Instant::now()));
        if expired {
            self.remove(key);
            return None;
        }
        let resolution = self.entries.get(key)?.resolution.clone();
        self.touch(key);
        Some(resolution)
    }

    fn insert(&mut self, key: AffinityKey, resolution: Resolution, ttl: Option<Duration>) {
        self.remove(&key);
        let bytes = entry_bytes(&key, &resolution);
        let seq = self.next_seq;
        self.next_seq = self.next_seq.wrapping_add(1);
        self.order.insert(seq, key.clone());
        self.bytes += bytes;
        self.entries.insert(
            key,
            CacheEntry {
                resolution,
                expires: ttl.map(|ttl| Instant::now() + ttl),
                bytes,
                seq,
            },
        );
        self.evict();
    }

    fn remove(&mut self, key: &AffinityKey) {
        if let Some(entry) = self.entries.remove(key) {
            self.bytes = self.bytes.saturating_sub(entry.bytes);
            self.order.remove(&entry.seq);
        }
    }

    fn touch(&mut self, key: &AffinityKey) {
        let Some(entry) = self.entries.get(key) else {
            return;
        };
        let previous = entry.seq;
        if self.order.remove(&previous).is_some() {
            let seq = self.next_seq;
            self.next_seq = self.next_seq.wrapping_add(1);
            self.order.insert(seq, key.clone());
            if let Some(entry) = self.entries.get_mut(key) {
                entry.seq = seq;
            }
        }
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
        self.bytes = 0;
    }

    fn retain(&mut self, mut keep: impl FnMut(&AffinityKey) -> bool) {
        let remove = self
            .entries
            .keys()
            .filter(|key| !keep(key))
            .cloned()
            .collect::<Vec<_>>();
        for key in remove {
            self.remove(&key);
        }
    }

    fn evict(&mut self) {
        while self.entries.len() > self.limit || self.bytes > self.byte_limit {
            let key = self
                .order
                .values()
                .find(|key| !self.pinned(key))
                .cloned()
                .or_else(|| self.order.values().next().cloned());
            let Some(key) = key else {
                return;
            };
            let pinned = self.pinned(&key);
            self.remove(&key);
            self.evictions += 1;
            if pinned {
                self.pinned_evictions += 1;
            }
        }
    }

    fn pinned(&self, key: &AffinityKey) -> bool {
        self.entries.get(key).is_some_and(|entry| {
            entry.resolution.fallback.is_some()
                || entry
                    .resolution
                    .exact
                    .as_ref()
                    .is_some_and(|exact| exact.source == "manual_seed")
        })
    }
}

fn entry_bytes(key: &AffinityKey, resolution: &Resolution) -> usize {
    key.downstream_key_id.len()
        + key.prompt_cache_key.len()
        + key.resolved_model_id.len()
        + resolution
            .fallback
            .as_ref()
            .map_or(0, |fallback| fallback.upstream_id.len())
        + resolution
            .exact
            .as_ref()
            .map_or(0, |exact| exact.upstream_id.len() + exact.source.len())
        + 128
}

#[derive(Clone, Debug, Deserialize, Default)]
struct SnapshotPage {
    #[serde(default)]
    manual_epoch: u64,
    #[serde(default)]
    keys: Vec<SnapshotKey>,
    #[serde(default)]
    next_cursor: String,
}

#[derive(Clone, Debug, Deserialize, Default)]
struct SnapshotKey {
    #[serde(default)]
    epoch: u64,
    #[serde(default)]
    downstream_key_id: String,
    #[serde(default)]
    prompt_cache_key: String,
    #[serde(default)]
    fallback: Option<Fallback>,
    #[serde(default)]
    exacts: Vec<SnapshotBinding>,
}

#[derive(Clone, Debug, Deserialize, Default)]
struct SnapshotBinding {
    #[serde(default)]
    resolved_model_id: String,
    #[serde(default)]
    upstream_id: String,
    #[serde(default)]
    generation: u64,
    #[serde(default)]
    source: String,
}

struct ObserveJob {
    body: Value,
    key: AffinityKey,
    bytes: usize,
}

/// One core-local cache and control-plane client. Manual epochs are global:
/// when the snapshot epoch changes every entry is discarded, and a targeted
/// invalidation additionally drops just the repaired conversation.
pub struct AffinityRuntime {
    control: ControlPlane,
    instance: String,
    cache: Mutex<LruCache>,
    manual_epoch: AtomicU64,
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

fn supersedes(existing: &Resolution, incoming: &Resolution) -> bool {
    if incoming.epoch != existing.epoch {
        return incoming.epoch > existing.epoch;
    }
    let existing_generation = existing
        .exact
        .as_ref()
        .map_or(0, |binding| binding.generation);
    let incoming_generation = incoming
        .exact
        .as_ref()
        .map_or(0, |binding| binding.generation);
    if incoming_generation != existing_generation {
        return incoming_generation > existing_generation;
    }
    incoming.fallback.is_some() && existing.fallback.is_none()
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
                                && !matches!(
                                    response.reason.as_str(),
                                    "not_complete_success" | "temporary_failover"
                                )
                            {
                                runtime.observe_rejected.fetch_add(1, Ordering::Relaxed);
                            }
                            let resolution = Resolution {
                                epoch: response.epoch,
                                fallback: response.fallback,
                                exact: response.exact,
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

    fn cached(&self, key: &AffinityKey) -> Option<Resolution> {
        self.cache.lock().ok()?.get(key)
    }

    fn store(&self, key: AffinityKey, resolution: Resolution, ttl: Option<Duration>, epoch: u64) {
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

    fn store_correction(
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

    fn store_prewarm(&self, key: AffinityKey, resolution: Resolution, epoch: u64) -> bool {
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

    pub async fn resolve(
        &self,
        downstream_key_id: &str,
        prompt_cache_key: &str,
        resolved_model_id: &str,
        requested_model: &str,
    ) -> Resolution {
        let key = AffinityKey {
            downstream_key_id: downstream_key_id.to_owned(),
            prompt_cache_key: prompt_cache_key.to_owned(),
            resolved_model_id: resolved_model_id.to_owned(),
        };
        if let Some(cached) = self.cached(&key) {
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
                downstream_key_id,
                prompt_cache_key,
                resolved_model_id,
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
                self.store(key, resolution.clone(), ttl, epoch);
                resolution
            }
            None => {
                self.resolve_errors.fetch_add(1, Ordering::Relaxed);
                if self.manual_epoch.load(Ordering::Acquire) > 0 {
                    self.manual_unknown.fetch_add(1, Ordering::Relaxed);
                }
                let empty = Resolution::default();
                self.store(key, empty.clone(), Some(ERROR_TTL), epoch);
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
                        }),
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
            "upstream_id": upstream_id,
            "observed_epoch": facts.affinity_epoch.unwrap_or(0),
            "observed_generation": facts.affinity_generation,
            "affinity_source": facts.affinity_source.unwrap_or(Source::Fresh).as_str(),
            "complete_success": complete_success,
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

#[cfg(test)]
mod tests {
    use super::{
        AffinityRuntime, Binding, Fallback, LruCache, Resolution, Source, key_from, rank, rank_key,
    };
    use crate::config::{AuthStyle, Upstream, UpstreamModel};
    use crate::proxy::routing::Candidate;
    use crate::telemetry::ControlPlane;
    use axum::http::HeaderMap;
    use std::sync::atomic::Ordering;

    fn upstream(id: &str) -> Upstream {
        Upstream {
            id: id.into(),
            name: id.into(),
            base_url: "https://example.test".into(),
            auth_style: AuthStyle::Bearer,
            api_key: "key".into(),
            enabled: true,
            connect_timeout_ms: None,
            first_byte_timeout_ms: None,
            idle_timeout_ms: None,
            wire_protocol: None,
            egress_proxy_id: None,
            request_compression_algorithm: Default::default(),
        }
    }

    fn candidate<'a>(upstream: &'a Upstream) -> Candidate<'a> {
        Candidate {
            upstream,
            capability: Box::leak(Box::new(UpstreamModel {
                upstream_id: upstream.id.clone(),
                model_id: "m".into(),
                upstream_model_id: "m".into(),
                enabled: true,
            })),
        }
    }

    fn cache_key(model: &str) -> super::AffinityKey {
        super::AffinityKey {
            downstream_key_id: "00000000-0000-0000-0000-000000000001".into(),
            prompt_cache_key: "prompt".into(),
            resolved_model_id: model.into(),
        }
    }

    fn automatic(_model: &str) -> Resolution {
        Resolution {
            epoch: 1,
            fallback: None,
            exact: Some(Binding {
                upstream_id: "00000000-0000-0000-0000-0000000000a1".into(),
                generation: 1,
                source: "automatic".into(),
            }),
        }
    }

    fn manual(_model: &str) -> Resolution {
        Resolution {
            epoch: 1,
            fallback: Some(Fallback {
                upstream_id: "00000000-0000-0000-0000-0000000000a2".into(),
            }),
            exact: None,
        }
    }

    fn runtime() -> AffinityRuntime {
        AffinityRuntime::new(
            ControlPlane::new("http://127.0.0.1:1", "token".into()).unwrap(),
            "00000000-0000-0000-0000-000000000001".into(),
        )
    }

    #[test]
    fn lru_evicts_least_recent_automatic_before_pinned() {
        let mut cache = LruCache::new(2, usize::MAX);
        cache.insert(cache_key("a"), automatic("a"), None);
        cache.insert(cache_key("b"), automatic("b"), None);
        cache.insert(cache_key("c"), manual("c"), None);
        assert!(
            cache.get(&cache_key("c")).is_some(),
            "pinned entry was evicted"
        );
        assert!(
            cache.get(&cache_key("b")).is_some(),
            "recent automatic entry was evicted"
        );
        assert!(
            cache.get(&cache_key("a")).is_none(),
            "oldest automatic entry survived"
        );
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.evictions, 1);
        assert_eq!(cache.pinned_evictions, 0);
    }

    #[test]
    fn lru_touches_and_respects_byte_budget() {
        let mut cache = LruCache::new(10, 500);
        cache.insert(cache_key("a"), automatic("a"), None);
        cache.insert(cache_key("b"), automatic("b"), None);
        assert!(cache.get(&cache_key("a")).is_some());
        assert!(cache.bytes() <= 500);
        cache.insert(cache_key("c"), automatic("c"), None);
        assert!(cache.bytes() <= 500);
        assert!(cache.len() < 3);
        assert!(cache.get(&cache_key("a")).is_some());
        assert!(cache.get(&cache_key("b")).is_none());
    }

    #[test]
    fn epoch_is_monotonic_and_fences_stale_cache_writes() {
        let runtime = runtime();
        runtime.set_epoch(5);
        runtime.set_epoch(4);
        assert_eq!(runtime.manual_epoch.load(Ordering::Acquire), 5);

        runtime.store(cache_key("a"), manual("a"), None, 4);
        assert!(runtime.cached(&cache_key("a")).is_none());
        runtime.store(cache_key("a"), manual("a"), None, 5);
        assert!(runtime.cached(&cache_key("a")).is_some());

        runtime.invalidate(5, true, &[]);
        assert!(runtime.cached(&cache_key("a")).is_none());
        runtime.store(cache_key("a"), manual("a"), None, 5);
        runtime.set_epoch(6);
        assert!(runtime.cached(&cache_key("a")).is_none());

        runtime.store(cache_key("a"), manual("a"), None, 6);
        let other = super::AffinityKey {
            prompt_cache_key: "other".into(),
            ..cache_key("b")
        };
        runtime.store(other.clone(), manual("b"), None, 6);
        runtime.invalidate(
            7,
            false,
            &[(
                "00000000-0000-0000-0000-000000000001".into(),
                "prompt".into(),
            )],
        );
        assert!(runtime.cached(&cache_key("a")).is_none());
        assert!(runtime.cached(&other).is_some());

        runtime.store(cache_key("a"), manual("a"), None, 7);
        runtime.set_epoch(7);
        assert!(runtime.cached(&cache_key("a")).is_none());

        runtime.set_epoch(8);
        let newer = Resolution {
            epoch: 8,
            fallback: None,
            exact: Some(Binding {
                upstream_id: "00000000-0000-0000-0000-0000000000a1".into(),
                generation: 3,
                source: "automatic".into(),
            }),
        };
        let older = Resolution {
            epoch: 8,
            fallback: None,
            exact: Some(Binding {
                upstream_id: "00000000-0000-0000-0000-0000000000a1".into(),
                generation: 2,
                source: "automatic".into(),
            }),
        };
        runtime.store_prewarm(cache_key("a"), newer, 8);
        runtime.store_prewarm(cache_key("a"), older, 8);
        assert_eq!(
            runtime
                .cached(&cache_key("a"))
                .and_then(|resolution| resolution.exact.map(|binding| binding.generation)),
            Some(3)
        );
        runtime.store(
            cache_key("a"),
            Resolution::default(),
            Some(std::time::Duration::from_secs(60)),
            8,
        );
        assert_eq!(
            runtime
                .cached(&cache_key("a"))
                .and_then(|resolution| resolution.exact.map(|binding| binding.generation)),
            Some(3)
        );
        runtime.store_correction(
            cache_key("a"),
            Resolution::default(),
            Some(std::time::Duration::from_secs(60)),
            8,
        );
        assert!(
            runtime
                .cached(&cache_key("a"))
                .and_then(|r| r.exact)
                .is_none()
        );
    }

    #[test]
    fn key_aliases_prefer_body_then_headers_and_bound_at_256() {
        let body = serde_json::json!({"sticky_key": "dashed"});
        let mut headers = HeaderMap::new();
        headers.insert("x-prompt-cache-key", "header".parse().unwrap());
        assert_eq!(key_from(&body, &headers).as_deref(), Some("dashed"));
        let long = "é".repeat(300);
        let body = serde_json::json!({"prompt_cache_key": long});
        assert_eq!(
            key_from(&body, &HeaderMap::new()).unwrap().chars().count(),
            256
        );
        let boundary = format!("{} b", "a".repeat(255));
        let body = serde_json::json!({"prompt_cache_key": boundary});
        let key = key_from(&body, &HeaderMap::new()).unwrap();
        assert_eq!(key.chars().count(), 255);
        assert!(!key.ends_with(' '));
        assert_eq!(
            key_from(&serde_json::json!({"prompt_cache_key": ""}), &headers).as_deref(),
            Some("header")
        );
        let mut session_headers = HeaderMap::new();
        session_headers.insert("x-session-id", "omp-session".parse().unwrap());
        assert_eq!(
            key_from(&serde_json::json!({}), &session_headers).as_deref(),
            Some("omp-session")
        );
        assert_eq!(
            key_from(
                &serde_json::json!({"prompt_cache_key": "explicit"}),
                &session_headers
            )
            .as_deref(),
            Some("explicit")
        );
        session_headers.insert("x-sticky-key", "header".parse().unwrap());
        assert_eq!(
            key_from(&serde_json::json!({}), &session_headers).as_deref(),
            Some("header")
        );
    }

    #[test]
    fn fresh_rank_is_deterministic_and_manual_is_hard() {
        let upstreams = [
            upstream("00000000-0000-0000-0000-000000000001"),
            upstream("00000000-0000-0000-0000-000000000002"),
        ];
        let mut candidates = upstreams.iter().map(candidate).collect::<Vec<_>>();
        let selection = rank(
            &mut candidates,
            &Resolution::default(),
            "downstream",
            "prompt",
            "model",
        );
        assert!(!selection.hard);
        assert_eq!(selection.source, Source::Fresh);
        let expected = rank_key("downstream", "prompt", "model", &upstreams[0].id)
            .cmp(&rank_key("downstream", "prompt", "model", &upstreams[1].id))
            .then_with(|| upstreams[0].id.cmp(&upstreams[1].id));
        assert_eq!(
            candidates[0].upstream.id,
            if expected.is_lt() {
                upstreams[0].id.clone()
            } else {
                upstreams[1].id.clone()
            }
        );

        let manual = Resolution {
            epoch: 1,
            fallback: Some(super::Fallback {
                upstream_id: upstreams[1].id.clone(),
            }),
            exact: None,
        };
        let selection = rank(&mut candidates, &manual, "downstream", "prompt", "model");
        assert!(selection.hard);
        assert_eq!(selection.source, Source::Manual);
        assert_eq!(candidates[0].upstream.id, upstreams[1].id);

        let exact = Resolution {
            epoch: 2,
            fallback: None,
            exact: Some(Binding {
                upstream_id: upstreams[0].id.clone(),
                generation: 7,
                source: "automatic".into(),
            }),
        };
        let selection = rank(&mut candidates, &exact, "downstream", "prompt", "model");
        assert_eq!(selection.exact_generation, Some(7));
        assert!(!selection.hard);
        assert_eq!(candidates[0].upstream.id, upstreams[0].id);

        let manual_seed = Resolution {
            epoch: 3,
            fallback: None,
            exact: Some(Binding {
                upstream_id: upstreams[1].id.clone(),
                generation: 3,
                source: "manual_seed".into(),
            }),
        };
        let mut candidates = upstreams.iter().map(candidate).collect::<Vec<_>>();
        let selection = rank(
            &mut candidates,
            &manual_seed,
            "downstream",
            "prompt",
            "model",
        );
        assert_eq!(selection.source, Source::Manual);
        assert!(selection.hard);
        assert!(!selection.blocked);
        assert_eq!(selection.exact_generation, Some(3));
        assert_eq!(candidates[0].upstream.id, upstreams[1].id);

        let blocked_seed = Resolution {
            exact: Some(Binding {
                upstream_id: "00000000-0000-0000-0000-0000000000ff".into(),
                generation: 1,
                source: "manual_seed".into(),
            }),
            ..manual_seed.clone()
        };
        let selection = rank(
            &mut candidates,
            &blocked_seed,
            "downstream",
            "prompt",
            "model",
        );
        assert!(selection.blocked);
        assert_eq!(selection.source, Source::Manual);

        let fault = Resolution {
            epoch: 4,
            fallback: None,
            exact: Some(Binding {
                upstream_id: "00000000-0000-0000-0000-0000000000ff".into(),
                generation: 9,
                source: "automatic".into(),
            }),
        };
        let mut candidates = upstreams.iter().map(candidate).collect::<Vec<_>>();
        let selection = rank(&mut candidates, &fault, "downstream", "prompt", "model");
        assert_eq!(selection.source, Source::FaultFailover);
        assert_eq!(selection.exact_generation, Some(9));
        assert!(!selection.hard);
        assert_eq!(selection.target_upstream_id, None);
    }
}
