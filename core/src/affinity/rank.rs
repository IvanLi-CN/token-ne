use super::model::{Binding, Resolution, Selection, Source};
use crate::config::{AffinityPreferences, UpstreamTier};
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

/// Faulted candidates last. Healthy candidates rank by higher tiers first,
/// then last_resort. Within each group the conversation's recent successes
/// win, then the tier, then the deterministic affinity hash.
/// `blocked` and `disabled` never reach this function because they are not
/// candidates.
fn order(
    candidates: &mut [Candidate<'_>],
    resolution: &Resolution,
    downstream_key_id: &str,
    prompt_cache_key: &str,
    resolved_model_id: &str,
    promote_primary: bool,
    faulted: &dyn Fn(&str) -> bool,
) {
    let faulted_ids: std::collections::HashSet<&str> = candidates
        .iter()
        .filter(|candidate| faulted(&candidate.upstream.id))
        .map(|candidate| candidate.upstream.id.as_str())
        .collect();
    candidates.sort_by(|a, b| {
        let a_faulted = faulted_ids.contains(a.upstream.id.as_str());
        let b_faulted = faulted_ids.contains(b.upstream.id.as_str());
        let promote = if promote_primary {
            let a_primary = a.upstream.tier() == UpstreamTier::Primary;
            let b_primary = b.upstream.tier() == UpstreamTier::Primary;
            b_primary.cmp(&a_primary)
        } else {
            std::cmp::Ordering::Equal
        };
        let a_resort = a.upstream.tier() == UpstreamTier::LastResort;
        let b_resort = b.upstream.tier() == UpstreamTier::LastResort;
        a_faulted
            .cmp(&b_faulted)
            .then_with(|| promote)
            .then_with(|| a_resort.cmp(&b_resort))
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

fn has_higher_tier(candidates: &[Candidate<'_>], faulted: &dyn Fn(&str) -> bool) -> bool {
    candidates.iter().any(|candidate| {
        candidate.upstream.tier() != UpstreamTier::LastResort && !faulted(&candidate.upstream.id)
    })
}

fn has_primary_tier(candidates: &[Candidate<'_>], faulted: &dyn Fn(&str) -> bool) -> bool {
    candidates.iter().any(|candidate| {
        candidate.upstream.tier() == UpstreamTier::Primary && !faulted(&candidate.upstream.id)
    })
}

fn fault_failover(
    candidates: &mut Vec<Candidate<'_>>,
    resolution: &Resolution,
    binding: &Binding,
    downstream_key_id: &str,
    prompt_cache_key: &str,
    resolved_model_id: &str,
    faulted: &dyn Fn(&str) -> bool,
) -> Selection {
    order(
        candidates,
        resolution,
        downstream_key_id,
        prompt_cache_key,
        resolved_model_id,
        false,
        faulted,
    );
    selection(
        resolution,
        Source::FaultFailover,
        Some(binding.generation),
        None,
        false,
        false,
        Some(binding.source.clone()),
        "affinity_fault_failover",
    )
}

fn manual_binding(resolution: &Resolution, binding: &Binding) -> Selection {
    selection(
        resolution,
        Source::Manual,
        Some(binding.generation),
        Some(binding.upstream_id.clone()),
        true,
        true,
        Some(binding.source.clone()),
        "affinity_blocked",
    )
}

fn selection(
    resolution: &Resolution,
    source: Source,
    exact_generation: Option<u64>,
    target_upstream_id: Option<String>,
    hard: bool,
    blocked: bool,
    binding_source: Option<String>,
    reason_code: &'static str,
) -> Selection {
    Selection {
        epoch: resolution.epoch,
        source,
        reason_code,
        exact_generation,
        target_upstream_id,
        binding_source,
        recent_upstreams: resolution.recent_upstreams.clone(),
        hard,
        blocked,
    }
}

/// Exact bindings win, then a manual fallback. An automatic exact binding may
/// hand over to a higher tier when its most recent observed context tokens are
/// within the configured threshold: last_resort yields to primary/standard, and
/// standard upgrades to primary. Missing observations and an absent preferences
/// block keep the pre-preference behavior. Without a binding every candidate is
/// ranked by tier, the conversation's recent successes and the contract hash.
/// A faulted candidate is tried after every healthy candidate; a faulted
/// automatic binding also triggers fault failover.
pub fn rank(
    candidates: &mut Vec<Candidate<'_>>,
    resolution: &Resolution,
    downstream_key_id: &str,
    prompt_cache_key: &str,
    resolved_model_id: &str,
) -> Selection {
    rank_with_preferences(
        candidates,
        resolution,
        downstream_key_id,
        prompt_cache_key,
        resolved_model_id,
        None,
        &|_| false,
    )
}

pub fn rank_with_preferences(
    candidates: &mut Vec<Candidate<'_>>,
    resolution: &Resolution,
    downstream_key_id: &str,
    prompt_cache_key: &str,
    resolved_model_id: &str,
    preferences: Option<&AffinityPreferences>,
    faulted: &dyn Fn(&str) -> bool,
) -> Selection {
    if let Some(binding) = &resolution.exact
        && let Some(index) = candidates
            .iter()
            .position(|candidate| candidate.upstream.id == binding.upstream_id)
    {
        let manual = binding.source == "manual_seed";
        let binding_faulted = faulted(&binding.upstream_id);
        // A binding that just failed must not be pinned by the context
        // preference: try every other candidate first and keep the generation
        // token so a complete success can replace the old binding.
        if !manual && binding_faulted {
            let candidate = candidates.remove(index);
            let selection = fault_failover(
                candidates,
                resolution,
                binding,
                downstream_key_id,
                prompt_cache_key,
                resolved_model_id,
                faulted,
            );
            candidates.push(candidate);
            return selection;
        }
        let tier = candidates[index].upstream.tier();
        // Missing observations keep the pre-preference behavior: last_resort
        // always yields, standard never upgrades. An absent preferences block
        // (an older snapshot) does the same.
        let last_resort_handover = preferences.is_none_or(|preferences| {
            binding
                .last_input_tokens
                .is_none_or(|tokens| tokens <= preferences.last_resort_max_context_tokens)
        });
        let standard_handover = preferences.is_some_and(|preferences| {
            binding
                .last_input_tokens
                .is_some_and(|tokens| tokens <= preferences.standard_max_context_tokens)
        });
        let handover = if manual {
            None
        } else {
            match tier {
                UpstreamTier::LastResort
                    if has_higher_tier(candidates, faulted) && last_resort_handover =>
                {
                    Some((Source::FaultFailover, false))
                }
                UpstreamTier::Standard
                    if has_primary_tier(candidates, faulted) && standard_handover =>
                {
                    Some((Source::TierPreference, true))
                }
                _ => None,
            }
        };
        if let Some((source, promote_primary)) = handover {
            // Keep the generation token so a complete success can replace the
            // old binding through the observation path.
            order(
                candidates,
                resolution,
                downstream_key_id,
                prompt_cache_key,
                resolved_model_id,
                promote_primary,
                faulted,
            );
            return selection(
                resolution,
                source,
                Some(binding.generation),
                None,
                false,
                false,
                Some(binding.source.clone()),
                match source {
                    Source::TierPreference => "affinity_tier_preference",
                    _ => "affinity_last_resort_deferred",
                },
            );
        }
        let candidate = candidates.remove(index);
        order(
            candidates,
            resolution,
            downstream_key_id,
            prompt_cache_key,
            resolved_model_id,
            false,
            faulted,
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
            Some(binding.source.clone()),
            if manual {
                "affinity_manual_binding"
            } else {
                "affinity_exact_binding"
            },
        );
    }
    if let Some(binding) = &resolution.exact
        && binding.source != "manual_seed"
    {
        // The automatic exact target is not routable. This is fault failover,
        // not a fallback recovery: rank the remaining candidates fresh and
        // replace the exact bucket only after a complete success.
        return fault_failover(
            candidates,
            resolution,
            binding,
            downstream_key_id,
            prompt_cache_key,
            resolved_model_id,
            faulted,
        );
    }
    if let Some(binding) = &resolution.exact
        && binding.source == "manual_seed"
    {
        return manual_binding(resolution, binding);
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
                false,
                faulted,
            );
            candidates.insert(0, candidate);
            return selection(
                resolution,
                Source::Manual,
                None,
                Some(fallback.upstream_id.clone()),
                true,
                false,
                Some("fallback".to_owned()),
                "affinity_manual_fallback",
            );
        }
        return selection(
            resolution,
            Source::Manual,
            None,
            Some(fallback.upstream_id.clone()),
            true,
            true,
            Some("fallback".to_owned()),
            "affinity_blocked",
        );
    }
    order(
        candidates,
        resolution,
        downstream_key_id,
        prompt_cache_key,
        resolved_model_id,
        false,
        faulted,
    );
    let reason_code = if candidates.len() > 1
        && candidates[0].upstream.tier() != UpstreamTier::LastResort
        && candidates[1].upstream.tier() == UpstreamTier::LastResort
    {
        "affinity_last_resort_excluded"
    } else if candidates
        .first()
        .is_some_and(|candidate| resolution.recent_upstreams.contains(&candidate.upstream.id))
    {
        "affinity_recent_success"
    } else if candidates.len() > 1 && candidates[0].upstream.tier() != candidates[1].upstream.tier()
    {
        "affinity_tier"
    } else {
        "affinity_hash"
    };
    selection(
        resolution,
        Source::Fresh,
        None,
        None,
        false,
        false,
        None,
        reason_code,
    )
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
