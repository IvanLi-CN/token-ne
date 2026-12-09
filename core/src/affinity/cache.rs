use super::model::{AffinityKey, Resolution};
use std::collections::{BTreeMap, HashMap};
use std::time::{Duration, Instant};

#[derive(Clone)]
pub(super) struct CacheEntry {
    pub(super) resolution: Resolution,
    expires: Option<Instant>,
    /// Upstreams that failed an attempt for this conversation. The next request
    /// orders them last and never promotes them over a healthy candidate.
    faulted: HashMap<String, Instant>,
    bytes: usize,
    seq: u64,
}

/// Bounded cache with LRU eviction. Manual fallback and manual_seed entries are
/// pinned: automatic entries are evicted first, then the oldest pinned entry
/// only when the hard capacity or byte budget leaves no alternative.
pub(super) struct LruCache {
    pub(super) entries: HashMap<AffinityKey, CacheEntry>,
    pub(super) order: BTreeMap<u64, AffinityKey>,
    pub(super) next_seq: u64,
    pub(super) bytes: usize,
    pub(super) limit: usize,
    pub(super) byte_limit: usize,
    pub(super) evictions: u64,
    pub(super) pinned_evictions: u64,
}

impl LruCache {
    pub(super) fn new(limit: usize, byte_limit: usize) -> Self {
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

    pub(super) fn len(&self) -> usize {
        self.entries.len()
    }

    pub(super) fn bytes(&self) -> usize {
        self.bytes
    }

    pub(super) fn get(&mut self, key: &AffinityKey) -> Option<Resolution> {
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

    pub(super) fn insert(
        &mut self,
        key: AffinityKey,
        resolution: Resolution,
        ttl: Option<Duration>,
    ) {
        // A replacement is usually a rebind after a successful failover.
        // Keep the per-candidate fault marks so the failed candidate stays
        // demoted for the rest of its window.
        let faulted = self
            .entries
            .get(&key)
            .map(|entry| entry.faulted.clone())
            .unwrap_or_default();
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
                faulted,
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

    /// Refresh the observed token count on an existing entry without replacing
    /// the binding. Confirmed observations keep the same generation, which
    /// `supersedes` intentionally ignores.
    pub(super) fn observe_tokens(&mut self, key: &AffinityKey, generation: u64, tokens: u64) {
        let Some(entry) = self.entries.get_mut(key) else {
            return;
        };
        let Some(exact) = entry.resolution.exact.as_mut() else {
            return;
        };
        if exact.generation == generation {
            exact.last_input_tokens = Some(tokens);
        }
    }

    pub(super) fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
        self.bytes = 0;
    }

    /// Mark a candidate upstream as faulted for this conversation.
    pub(super) fn mark_fault(&mut self, key: &AffinityKey, upstream_id: &str, ttl: Duration) {
        let Some(entry) = self.entries.get_mut(key) else {
            return;
        };
        let now = Instant::now();
        entry.faulted.retain(|_, at| *at > now);
        entry.faulted.insert(upstream_id.to_owned(), now + ttl);
    }

    /// Whether a candidate is inside its fault window. Expired marks are
    /// dropped on read so the candidate returns to the normal ranking path.
    pub(super) fn faulted(&mut self, key: &AffinityKey, upstream_id: &str) -> bool {
        let now = Instant::now();
        let Some(entry) = self.entries.get_mut(key) else {
            return false;
        };
        match entry.faulted.get(upstream_id).copied() {
            Some(at) if at > now => true,
            Some(_) => {
                entry.faulted.remove(upstream_id);
                false
            }
            None => false,
        }
    }

    /// Clear one candidate's fault after that upstream completes successfully.
    pub(super) fn clear_fault(&mut self, key: &AffinityKey, upstream_id: &str) {
        if let Some(entry) = self.entries.get_mut(key) {
            entry.faulted.remove(upstream_id);
        }
    }

    pub(super) fn retain(&mut self, mut keep: impl FnMut(&AffinityKey) -> bool) {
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

pub(super) fn supersedes(existing: &Resolution, incoming: &Resolution) -> bool {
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
