use super::model::{Resolution, Selection, Source};
use crate::config::UpstreamTier;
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

fn recent_index(recent: &[String], candidate: &Candidate<'_>) -> usize {
    recent
        .iter()
        .position(|id| id == &candidate.upstream.id)
        .unwrap_or(usize::MAX)
}

/// Higher tiers first, then last_resort. Within each group the conversation's
/// recent successes win, then the tier, then the deterministic affinity hash.
/// `blocked` and `disabled` never reach this function because they are not
/// candidates.
fn order(
    candidates: &mut [Candidate<'_>],
    resolution: &Resolution,
    downstream_key_id: &str,
    prompt_cache_key: &str,
    resolved_model_id: &str,
) {
    candidates.sort_by(|a, b| {
        let a_resort = a.upstream.tier() == UpstreamTier::LastResort;
        let b_resort = b.upstream.tier() == UpstreamTier::LastResort;
        a_resort
            .cmp(&b_resort)
            .then_with(|| {
                recent_index(&resolution.recent_upstreams, a)
                    .cmp(&recent_index(&resolution.recent_upstreams, b))
            })
            .then_with(|| a.upstream.tier().rank().cmp(&b.upstream.tier().rank()))
            .then_with(|| {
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
            })
            .then_with(|| a.upstream.id.cmp(&b.upstream.id))
    });
}

fn has_higher_tier(candidates: &[Candidate<'_>]) -> bool {
    candidates
        .iter()
        .any(|candidate| candidate.upstream.tier() != UpstreamTier::LastResort)
}

fn selection(
    resolution: &Resolution,
    source: Source,
    exact_generation: Option<u64>,
    target_upstream_id: Option<String>,
    hard: bool,
    blocked: bool,
) -> Selection {
    Selection {
        epoch: resolution.epoch,
        source,
        exact_generation,
        target_upstream_id,
        hard,
        blocked,
    }
}

/// Exact bindings win, then a manual fallback. A last_resort exact binding is
/// deferred while any primary/standard candidate exists; the deferral is
/// reported as fault failover so a success can rebind through the existing
/// observation path. Without a binding every candidate is ranked by tier, the
/// conversation's recent successes and the contract hash.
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
        let manual = binding.source == "manual_seed";
        let last_resort = candidates[index].upstream.tier() == UpstreamTier::LastResort;
        if !manual && last_resort && has_higher_tier(candidates) {
            // A last-resort binding must not hold traffic while a primary or
            // standard candidate is available. Keep the generation token so a
            // complete success can replace the old binding.
            order(
                candidates,
                resolution,
                downstream_key_id,
                prompt_cache_key,
                resolved_model_id,
            );
            return selection(
                resolution,
                Source::FaultFailover,
                Some(binding.generation),
                None,
                false,
                false,
            );
        }
        let candidate = candidates.remove(index);
        order(
            candidates,
            resolution,
            downstream_key_id,
            prompt_cache_key,
            resolved_model_id,
        );
        candidates.insert(0, candidate);
        return selection(
            resolution,
            if manual {
                Source::Manual
            } else {
                Source::Exact
            },
            Some(binding.generation),
            Some(binding.upstream_id.clone()),
            manual,
            false,
        );
    }
    if let Some(binding) = &resolution.exact
        && binding.source != "manual_seed"
    {
        // The automatic exact target is not routable. This is fault failover,
        // not a fallback recovery: rank the remaining candidates fresh and
        // replace the exact bucket only after a complete success.
        order(
            candidates,
            resolution,
            downstream_key_id,
            prompt_cache_key,
            resolved_model_id,
        );
        return selection(
            resolution,
            Source::FaultFailover,
            Some(binding.generation),
            None,
            false,
            false,
        );
    }
    if let Some(binding) = &resolution.exact
        && binding.source == "manual_seed"
    {
        return selection(
            resolution,
            Source::Manual,
            Some(binding.generation),
            Some(binding.upstream_id.clone()),
            true,
            true,
        );
    }
    if let Some(fallback) = &resolution.fallback {
        if let Some(index) = candidates
            .iter()
            .position(|candidate| candidate.upstream.id == fallback.upstream_id)
        {
            let candidate = candidates.remove(index);
            order(
                candidates,
                resolution,
                downstream_key_id,
                prompt_cache_key,
                resolved_model_id,
            );
            candidates.insert(0, candidate);
            return selection(
                resolution,
                Source::Manual,
                None,
                Some(fallback.upstream_id.clone()),
                true,
                false,
            );
        }
        return selection(
            resolution,
            Source::Manual,
            None,
            Some(fallback.upstream_id.clone()),
            true,
            true,
        );
    }
    order(
        candidates,
        resolution,
        downstream_key_id,
        prompt_cache_key,
        resolved_model_id,
    );
    selection(resolution, Source::Fresh, None, None, false, false)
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
