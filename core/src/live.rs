//! Bounded in-flight request registry for the realtime dashboard.
//!
//! Records are metadata only: no request or response content, no headers. The
//! registry keeps the newest [`MAX_ACTIVE`] requests; requests displaced by the
//! bound stay counted as active so `overflow` reports how many are missing from
//! the snapshot.
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, MutexGuard},
};

pub const MAX_ACTIVE: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Queued,
    Requesting,
    Responding,
}

/// One in-flight downstream request. Serialized as the `active[]` element of
/// `GET /internal/v1/live`.
#[derive(Clone, Debug, Serialize)]
pub struct ActiveRecord {
    pub request_id: String,
    pub instance_id: String,
    pub downstream_key_id: Option<String>,
    pub prompt_cache_key: Option<String>,
    pub requested_model: Option<String>,
    pub resolved_model: Option<String>,
    pub upstream_id: Option<String>,
    pub upstream_model: Option<String>,
    pub phase: Phase,
    pub started_at: DateTime<Utc>,
    pub ttft_ms: Option<u64>,
    pub attempt_count: u32,
    pub request_bytes: u64,
    pub request_bytes_downstream: Option<u64>,
    pub request_bytes_decoded: Option<u64>,
    pub request_bytes_upstream: Option<u64>,
    pub request_content_encoding_downstream: Option<String>,
    pub request_content_encoding_upstream: Option<String>,
    pub request_compression_algorithm: Option<String>,
    pub request_compression_mode: Option<String>,
    pub request_compression_level: Option<String>,
    pub request_body_rewritten: Option<bool>,
    pub response_bytes: u64,
    pub response_bytes_downstream: Option<u64>,
    pub response_bytes_upstream: Option<u64>,
    pub response_bytes_decoded: Option<u64>,
    pub response_content_encoding_upstream: Option<String>,
    pub response_content_encoding_downstream: Option<String>,
    pub response_compression_mode: Option<String>,
    pub egress_mode: Option<String>,
    pub egress_proxy_id: Option<String>,
    pub error_class: Option<String>,
    /// Registration order; identifies the record for updates and removal
    /// without relying on a client-supplied request ID.
    #[serde(skip)]
    seq: u64,
}

/// Fields known at registration, before an upstream attempt exists.
pub struct ActiveRequest {
    pub request_id: String,
    pub downstream_key_id: Option<String>,
    pub prompt_cache_key: Option<String>,
    pub requested_model: Option<String>,
    pub resolved_model: Option<String>,
    pub request_bytes: u64,
    pub started_at: DateTime<Utc>,
}

impl ActiveRequest {
    fn into_record(self, instance_id: &str, seq: u64) -> ActiveRecord {
        ActiveRecord {
            request_id: self.request_id,
            instance_id: instance_id.to_owned(),
            downstream_key_id: self.downstream_key_id,
            prompt_cache_key: self.prompt_cache_key,
            requested_model: self.requested_model,
            resolved_model: self.resolved_model,
            upstream_id: None,
            upstream_model: None,
            phase: Phase::Queued,
            started_at: self.started_at,
            ttft_ms: None,
            attempt_count: 0,
            request_bytes: self.request_bytes,
            request_bytes_downstream: Some(self.request_bytes),
            request_bytes_decoded: None,
            request_bytes_upstream: None,
            request_content_encoding_downstream: None,
            request_content_encoding_upstream: None,
            request_compression_algorithm: None,
            request_compression_mode: None,
            request_compression_level: None,
            request_body_rewritten: None,
            response_bytes: 0,
            response_bytes_downstream: Some(0),
            response_bytes_upstream: None,
            response_bytes_decoded: None,
            response_content_encoding_upstream: None,
            response_content_encoding_downstream: None,
            response_compression_mode: None,
            egress_mode: None,
            egress_proxy_id: None,
            error_class: None,
            seq,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct LiveSnapshot {
    pub instance_id: String,
    pub captured_at: DateTime<Utc>,
    /// Active requests displaced by [`MAX_ACTIVE`] and therefore not returned.
    pub overflow: usize,
    pub active: Vec<ActiveRecord>,
}

pub struct LiveRegistry {
    instance_id: String,
    inner: Mutex<Inner>,
}

struct Inner {
    active: VecDeque<ActiveRecord>,
    /// Every registered request still in flight, including displaced ones.
    total: usize,
    next_seq: u64,
}

impl LiveRegistry {
    pub fn new(instance_id: String) -> Self {
        Self {
            instance_id,
            inner: Mutex::new(Inner {
                active: VecDeque::with_capacity(MAX_ACTIVE),
                total: 0,
                next_seq: 0,
            }),
        }
    }

    /// Registers a request and returns the guard that removes it on drop. The
    /// guard owns removal so every terminal path (success, error, disconnect,
    /// abort) cleans up.
    pub fn register(self: &Arc<Self>, request: ActiveRequest) -> ActiveGuard {
        let mut inner = self.lock();
        inner.total += 1;
        if inner.active.len() >= MAX_ACTIVE {
            inner.active.pop_front();
        }
        let seq = inner.next_seq;
        inner.next_seq += 1;
        inner
            .active
            .push_back(request.into_record(&self.instance_id, seq));
        ActiveGuard {
            registry: self.clone(),
            seq,
        }
    }

    pub fn snapshot(&self) -> LiveSnapshot {
        let inner = self.lock();
        LiveSnapshot {
            instance_id: self.instance_id.clone(),
            captured_at: Utc::now(),
            overflow: inner.total.saturating_sub(inner.active.len()),
            active: inner.active.iter().cloned().collect(),
        }
    }

    fn update(&self, seq: u64, update: impl FnOnce(&mut ActiveRecord)) {
        if let Some(record) = self
            .lock()
            .active
            .iter_mut()
            .find(|record| record.seq == seq)
        {
            update(record);
        }
    }

    fn remove(&self, seq: u64) {
        let mut inner = self.lock();
        inner.total = inner.total.saturating_sub(1);
        if let Some(index) = inner.active.iter().position(|record| record.seq == seq) {
            inner.active.remove(index);
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        // A panicking holder must not take the dashboard down with it.
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Registration handle held until the request reaches a terminal state.
pub struct ActiveGuard {
    registry: Arc<LiveRegistry>,
    seq: u64,
}

impl ActiveGuard {
    pub fn update(&self, update: impl FnOnce(&mut ActiveRecord)) {
        self.registry.update(self.seq, update);
    }
}

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        self.registry.remove(self.seq);
    }
}
