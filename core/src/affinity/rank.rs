use super::model::{Resolution, Selection, Source};
use crate::proxy::routing::Candidate;
use axum::http::HeaderMap;
use serde_json::Value;
use sha2::{Digest, Sha256};

fn length_prefixed(hash: &mut Sha256, value: &str) {
    hash.update((value.len() as u32).to_be_bytes());
    hash.update(value.as_bytes());
}

/// Deterministic fresh assignment. The contract fixes this hash so two cores
/// starting from an empty cache choose the same upstream for a conversation.
pub(super) fn rank_key(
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
