use super::cache::LruCache;
use super::model::Fallback;
use super::rank::rank_key;
use super::{AffinityRuntime, Binding, Resolution, Source, key_from, rank, rank_with_preferences};
use crate::config::{AffinityPreferences, AuthStyle, Upstream, UpstreamModel, UpstreamTier};
use crate::proxy::commit::{ForwardingFacts, Outcome};
use crate::proxy::routing::Candidate;
use crate::telemetry::ControlPlane;
use axum::http::HeaderMap;
use std::sync::atomic::Ordering;
use std::time::Duration;

fn upstream(id: &str) -> Upstream {
    Upstream {
        id: id.into(),
        name: id.into(),
        base_url: "https://example.test".into(),
        auth_style: AuthStyle::Bearer,
        api_key: "key".into(),
        enabled: true,
        tier: None,
        connect_timeout_ms: None,
        first_byte_timeout_ms: None,
        idle_timeout_ms: None,
        wire_protocol: None,
        egress_proxy_id: None,
        egress_proxy_ids: Vec::new(),
        egress_selection: crate::config::EgressSelection::Sticky,
        request_compression_algorithm: Default::default(),
        image_max_attempts: 1,
        compatibility: None,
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
            tier: None,
        })),
        tier: upstream.tier(),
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
            last_input_tokens: None,
        }),
        recent_upstreams: Vec::new(),
    }
}

fn manual(_model: &str) -> Resolution {
    Resolution {
        epoch: 1,
        fallback: Some(Fallback {
            upstream_id: "00000000-0000-0000-0000-0000000000a2".into(),
        }),
        exact: None,
        recent_upstreams: Vec::new(),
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
            last_input_tokens: None,
        }),
        recent_upstreams: Vec::new(),
    };
    let older = Resolution {
        epoch: 8,
        fallback: None,
        exact: Some(Binding {
            upstream_id: "00000000-0000-0000-0000-0000000000a1".into(),
            generation: 2,
            source: "automatic".into(),
            last_input_tokens: None,
        }),
        recent_upstreams: Vec::new(),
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
    assert_eq!(selection.reason_code, "affinity_hash");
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
        fallback: Some(Fallback {
            upstream_id: upstreams[1].id.clone(),
        }),
        exact: None,
        recent_upstreams: Vec::new(),
    };
    let selection = rank(&mut candidates, &manual, "downstream", "prompt", "model");
    assert!(selection.hard);
    assert_eq!(selection.source, Source::Manual);
    assert_eq!(selection.reason_code, "affinity_manual_fallback");
    assert_eq!(candidates[0].upstream.id, upstreams[1].id);

    let exact = Resolution {
        epoch: 2,
        fallback: None,
        exact: Some(Binding {
            upstream_id: upstreams[0].id.clone(),
            generation: 7,
            source: "automatic".into(),
            last_input_tokens: None,
        }),
        recent_upstreams: Vec::new(),
    };
    let selection = rank(&mut candidates, &exact, "downstream", "prompt", "model");
    assert_eq!(selection.exact_generation, Some(7));
    assert!(!selection.hard);
    assert_eq!(selection.reason_code, "affinity_exact_binding");
    assert_eq!(candidates[0].upstream.id, upstreams[0].id);

    let manual_seed = Resolution {
        epoch: 3,
        fallback: None,
        exact: Some(Binding {
            upstream_id: upstreams[1].id.clone(),
            generation: 3,
            source: "manual_seed".into(),
            last_input_tokens: None,
        }),
        recent_upstreams: Vec::new(),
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
    assert_eq!(selection.reason_code, "affinity_manual_binding");
    assert_eq!(selection.exact_generation, Some(3));
    assert_eq!(candidates[0].upstream.id, upstreams[1].id);

    let blocked_seed = Resolution {
        exact: Some(Binding {
            upstream_id: "00000000-0000-0000-0000-0000000000ff".into(),
            generation: 1,
            source: "manual_seed".into(),
            last_input_tokens: None,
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
    assert_eq!(selection.reason_code, "affinity_blocked");

    let fault = Resolution {
        epoch: 4,
        fallback: None,
        exact: Some(Binding {
            upstream_id: "00000000-0000-0000-0000-0000000000ff".into(),
            generation: 9,
            source: "automatic".into(),
            last_input_tokens: None,
        }),
        recent_upstreams: Vec::new(),
    };
    let mut candidates = upstreams.iter().map(candidate).collect::<Vec<_>>();
    let selection = rank(&mut candidates, &fault, "downstream", "prompt", "model");
    assert_eq!(selection.source, Source::FaultFailover);
    assert_eq!(selection.reason_code, "affinity_fault_failover");
    assert_eq!(selection.exact_generation, Some(9));
    assert!(!selection.hard);
    assert_eq!(selection.target_upstream_id, None);
}

#[test]
fn binding_tier_drives_rank_primary_promotion() {
    let mut primary = upstream("00000000-0000-0000-0000-000000000001");
    let mut standard = upstream("00000000-0000-0000-0000-000000000002");
    primary.tier = Some(UpstreamTier::Primary);
    standard.tier = Some(UpstreamTier::Standard);
    let primary_capability = UpstreamModel {
        upstream_id: primary.id.clone(),
        model_id: "m".into(),
        upstream_model_id: "m".into(),
        enabled: true,
        tier: None,
    };
    let standard_capability = UpstreamModel {
        upstream_id: standard.id.clone(),
        model_id: "m".into(),
        upstream_model_id: "m".into(),
        enabled: true,
        tier: None,
    };
    let mut candidates = vec![
        Candidate {
            upstream: &primary,
            capability: &primary_capability,
            tier: UpstreamTier::Standard,
        },
        Candidate {
            upstream: &standard,
            capability: &standard_capability,
            tier: UpstreamTier::Primary,
        },
    ];
    let selection = rank(
        &mut candidates,
        &Resolution::default(),
        "downstream",
        "prompt",
        "model",
    );
    assert!(!selection.hard);
    assert_eq!(candidates[0].upstream.id, standard.id);
}

fn upstream_tier(id: &str, tier: crate::config::UpstreamTier) -> Upstream {
    let mut upstream = upstream(id);
    upstream.enabled = tier.routable();
    upstream.tier = Some(tier);
    upstream
}

#[test]
fn tier_order_precedes_the_hash_and_last_resort_is_last() {
    use crate::config::UpstreamTier;
    let last = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::LastResort,
    );
    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::Primary,
    );
    let standard = upstream_tier(
        "00000000-0000-0000-0000-000000000003",
        UpstreamTier::Standard,
    );
    let upstreams = [&last, &primary, &standard];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let selection = rank(
        &mut candidates,
        &Resolution::default(),
        "downstream",
        "prompt",
        "model",
    );
    assert_eq!(selection.source, Source::Fresh);
    assert_eq!(selection.reason_code, "affinity_tier");
    assert_eq!(candidates[0].upstream.id, primary.id);
    assert_eq!(candidates[1].upstream.id, standard.id);
    assert_eq!(candidates[2].upstream.id, last.id);
}

#[test]
fn recent_upstream_wins_within_the_higher_tier() {
    use crate::config::UpstreamTier;
    let first = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Standard,
    );
    let second = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::Standard,
    );
    let upstreams = [&first, &second];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let resolution = Resolution {
        recent_upstreams: vec![second.id.clone()],
        ..Resolution::default()
    };
    let selection = rank(
        &mut candidates,
        &resolution,
        "downstream",
        "prompt",
        "model",
    );
    assert_eq!(selection.source, Source::Fresh);
    assert_eq!(selection.reason_code, "affinity_recent_success");
    assert_eq!(candidates[0].upstream.id, second.id);
}

#[test]
fn last_resort_binding_yields_to_a_higher_tier() {
    use crate::config::UpstreamTier;
    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Primary,
    );
    let last = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::LastResort,
    );
    let upstreams = [&primary, &last];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let resolution = Resolution {
        exact: Some(Binding {
            upstream_id: last.id.clone(),
            generation: 4,
            source: "automatic".into(),
            last_input_tokens: None,
        }),
        ..Resolution::default()
    };
    let selection = rank(
        &mut candidates,
        &resolution,
        "downstream",
        "prompt",
        "model",
    );
    assert_eq!(selection.source, Source::FaultFailover);
    assert_eq!(selection.target_upstream_id, None);
    assert_eq!(candidates[0].upstream.id, primary.id);
}

fn preferences(last_resort: u64, standard: u64) -> AffinityPreferences {
    AffinityPreferences {
        last_resort_max_context_tokens: last_resort,
        standard_max_context_tokens: standard,
    }
}

#[test]
fn last_resort_binding_stays_above_threshold() {
    use crate::config::UpstreamTier;
    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Primary,
    );
    let last = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::LastResort,
    );
    let upstreams = [&primary, &last];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let resolution = Resolution {
        exact: Some(Binding {
            upstream_id: last.id.clone(),
            generation: 4,
            source: "automatic".into(),
            last_input_tokens: Some(100_001),
        }),
        ..Resolution::default()
    };
    let prefs = preferences(100_000, 50_000);
    let selection = rank_with_preferences(
        &mut candidates,
        &resolution,
        "downstream",
        "prompt",
        "model",
        Some(&prefs),
        &|_| false,
    );
    assert_eq!(selection.source, Source::Exact);
    assert_eq!(
        selection.target_upstream_id.as_deref(),
        Some(last.id.as_str())
    );
    assert_eq!(candidates[0].upstream.id, last.id);
}

#[test]
fn last_resort_binding_yields_at_the_threshold() {
    use crate::config::UpstreamTier;
    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Primary,
    );
    let last = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::LastResort,
    );
    let upstreams = [&primary, &last];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let resolution = Resolution {
        exact: Some(Binding {
            upstream_id: last.id.clone(),
            generation: 4,
            source: "automatic".into(),
            last_input_tokens: Some(100_000),
        }),
        ..Resolution::default()
    };
    let prefs = preferences(100_000, 50_000);
    let selection = rank_with_preferences(
        &mut candidates,
        &resolution,
        "downstream",
        "prompt",
        "model",
        Some(&prefs),
        &|_| false,
    );
    assert_eq!(selection.source, Source::FaultFailover);
    assert_eq!(selection.target_upstream_id, None);
    assert_eq!(candidates[0].upstream.id, primary.id);
}

#[test]
fn standard_binding_promotes_primary_within_threshold() {
    use crate::config::UpstreamTier;
    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Primary,
    );
    let standard = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::Standard,
    );
    let upstreams = [&primary, &standard];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let resolution = Resolution {
        exact: Some(Binding {
            upstream_id: standard.id.clone(),
            generation: 5,
            source: "automatic".into(),
            last_input_tokens: Some(50_000),
        }),
        recent_upstreams: vec![standard.id.clone()],
        ..Resolution::default()
    };
    let prefs = preferences(100_000, 50_000);
    let selection = rank_with_preferences(
        &mut candidates,
        &resolution,
        "downstream",
        "prompt",
        "model",
        Some(&prefs),
        &|_| false,
    );
    assert_eq!(selection.source, Source::TierPreference);
    assert_eq!(selection.reason_code, "affinity_tier_preference");
    assert_eq!(selection.target_upstream_id, None);
    assert_eq!(candidates[0].upstream.id, primary.id);
    assert_eq!(candidates[1].upstream.id, standard.id);
}

#[test]
fn standard_binding_stays_above_threshold() {
    use crate::config::UpstreamTier;
    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Primary,
    );
    let standard = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::Standard,
    );
    let upstreams = [&primary, &standard];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let resolution = Resolution {
        exact: Some(Binding {
            upstream_id: standard.id.clone(),
            generation: 5,
            source: "automatic".into(),
            last_input_tokens: Some(50_001),
        }),
        recent_upstreams: vec![standard.id.clone()],
        ..Resolution::default()
    };
    let prefs = preferences(100_000, 50_000);
    let selection = rank_with_preferences(
        &mut candidates,
        &resolution,
        "downstream",
        "prompt",
        "model",
        Some(&prefs),
        &|_| false,
    );
    assert_eq!(selection.source, Source::Exact);
    assert_eq!(
        selection.target_upstream_id.as_deref(),
        Some(standard.id.as_str())
    );
    assert_eq!(candidates[0].upstream.id, standard.id);
}

#[test]
fn missing_observation_keeps_legacy_handover_rules() {
    use crate::config::UpstreamTier;
    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Primary,
    );
    let last = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::LastResort,
    );
    let upstreams = [&primary, &last];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let resolution = Resolution {
        exact: Some(Binding {
            upstream_id: last.id.clone(),
            generation: 4,
            source: "automatic".into(),
            last_input_tokens: None,
        }),
        ..Resolution::default()
    };
    let prefs = preferences(0, 0);
    let selection = rank_with_preferences(
        &mut candidates,
        &resolution,
        "downstream",
        "prompt",
        "model",
        Some(&prefs),
        &|_| false,
    );
    assert_eq!(selection.source, Source::FaultFailover);
    assert_eq!(candidates[0].upstream.id, primary.id);

    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Primary,
    );
    let standard = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::Standard,
    );
    let upstreams = [&primary, &standard];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let resolution = Resolution {
        exact: Some(Binding {
            upstream_id: standard.id.clone(),
            generation: 5,
            source: "automatic".into(),
            last_input_tokens: None,
        }),
        ..Resolution::default()
    };
    let prefs = preferences(u64::MAX, u64::MAX);
    let selection = rank_with_preferences(
        &mut candidates,
        &resolution,
        "downstream",
        "prompt",
        "model",
        Some(&prefs),
        &|_| false,
    );
    assert_eq!(selection.source, Source::Exact);
    assert_eq!(candidates[0].upstream.id, standard.id);
}

#[test]
fn manual_last_resort_binding_stays_hard() {
    use crate::config::UpstreamTier;
    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Primary,
    );
    let last = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::LastResort,
    );
    let upstreams = [&primary, &last];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let resolution = Resolution {
        exact: Some(Binding {
            upstream_id: last.id.clone(),
            generation: 4,
            source: "manual_seed".into(),
            last_input_tokens: None,
        }),
        ..Resolution::default()
    };
    let prefs = preferences(0, 0);
    let selection = rank_with_preferences(
        &mut candidates,
        &resolution,
        "downstream",
        "prompt",
        "model",
        Some(&prefs),
        &|_| false,
    );
    assert!(selection.hard);
    assert_eq!(selection.source, Source::Manual);
    assert_eq!(selection.reason_code, "affinity_manual_binding");
    assert_eq!(candidates[0].upstream.id, last.id);
}

#[test]
fn fresh_last_resort_exclusion_has_a_structured_code() {
    use crate::config::UpstreamTier;
    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Primary,
    );
    let last = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::LastResort,
    );
    let upstreams = [&primary, &last];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let selection = rank(
        &mut candidates,
        &Resolution::default(),
        "downstream",
        "prompt",
        "model",
    );
    assert_eq!(selection.source, Source::Fresh);
    assert_eq!(selection.reason_code, "affinity_last_resort_excluded");
    assert_eq!(candidates[0].upstream.id, primary.id);
}

#[test]
fn automatic_exact_ignores_the_fallback_for_manual_cooldown_checks() {
    let resolution = Resolution {
        epoch: 1,
        fallback: Some(Fallback {
            upstream_id: "fallback".into(),
        }),
        exact: Some(Binding {
            upstream_id: "exact".into(),
            generation: 1,
            source: "automatic".into(),
            last_input_tokens: None,
        }),
        recent_upstreams: Vec::new(),
    };
    assert_eq!(resolution.manual_target(), None);

    let manual = Resolution {
        exact: Some(Binding {
            upstream_id: "pinned".into(),
            generation: 1,
            source: "manual_seed".into(),
            last_input_tokens: None,
        }),
        ..resolution
    };
    assert_eq!(manual.manual_target(), Some("pinned"));

    let fallback = Resolution {
        exact: None,
        fallback: Some(Fallback {
            upstream_id: "fallback".into(),
        }),
        ..manual
    };
    assert_eq!(fallback.manual_target(), Some("fallback"));
}

#[test]
fn observed_tokens_refresh_without_a_generation_bump() {
    let runtime = runtime();
    let resolution = Resolution {
        epoch: 1,
        fallback: None,
        exact: Some(Binding {
            upstream_id: "00000000-0000-0000-0000-0000000000a1".into(),
            generation: 3,
            source: "automatic".into(),
            last_input_tokens: Some(10_000),
        }),
        recent_upstreams: Vec::new(),
    };
    runtime.store(cache_key("a"), resolution, None, 0);
    runtime.record_observed_tokens(
        &cache_key("a"),
        &Some(Binding {
            upstream_id: "00000000-0000-0000-0000-0000000000a1".into(),
            generation: 3,
            source: "automatic".into(),
            last_input_tokens: Some(60_000),
        }),
    );
    assert_eq!(
        runtime
            .cached(&cache_key("a"))
            .and_then(|resolution| resolution.exact)
            .and_then(|binding| binding.last_input_tokens),
        Some(60_000)
    );
}

fn automatic_binding(upstream_id: &str, tokens: u64) -> Resolution {
    Resolution {
        exact: Some(Binding {
            upstream_id: upstream_id.to_owned(),
            generation: 4,
            source: "automatic".into(),
            last_input_tokens: Some(tokens),
        }),
        ..Resolution::default()
    }
}

#[test]
fn faulted_last_resort_binding_hands_over_above_the_threshold() {
    use crate::config::UpstreamTier;
    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Primary,
    );
    let last = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::LastResort,
    );
    let upstreams = [&primary, &last];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let resolution = automatic_binding(&last.id, 100_001);
    let prefs = preferences(100_000, 50_000);
    let selection = rank_with_preferences(
        &mut candidates,
        &resolution,
        "downstream",
        "prompt",
        "model",
        Some(&prefs),
        &|id| id == last.id,
    );
    assert_eq!(selection.source, Source::FaultFailover);
    assert_eq!(selection.target_upstream_id, None);
    assert_eq!(candidates[0].upstream.id, primary.id);
    assert_eq!(candidates[1].upstream.id, last.id);
}

#[test]
fn faulted_standard_binding_is_ordered_after_the_other_candidates() {
    use crate::config::UpstreamTier;
    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Primary,
    );
    let standard = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::Standard,
    );
    let upstreams = [&primary, &standard];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let resolution = automatic_binding(&standard.id, 50_001);
    let prefs = preferences(100_000, 50_000);
    let selection = rank_with_preferences(
        &mut candidates,
        &resolution,
        "downstream",
        "prompt",
        "model",
        Some(&prefs),
        &|id| id == standard.id,
    );
    assert_eq!(selection.source, Source::FaultFailover);
    assert_eq!(selection.target_upstream_id, None);
    assert_eq!(candidates[0].upstream.id, primary.id);
    assert_eq!(candidates[1].upstream.id, standard.id);
}

#[test]
fn faulted_manual_binding_stays_hard() {
    use crate::config::UpstreamTier;
    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Primary,
    );
    let last = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::LastResort,
    );
    let upstreams = [&primary, &last];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let resolution = Resolution {
        exact: Some(Binding {
            upstream_id: last.id.clone(),
            generation: 4,
            source: "manual_seed".into(),
            last_input_tokens: Some(100_001),
        }),
        ..Resolution::default()
    };
    let prefs = preferences(100_000, 50_000);
    let selection = rank_with_preferences(
        &mut candidates,
        &resolution,
        "downstream",
        "prompt",
        "model",
        Some(&prefs),
        &|id| id == last.id,
    );
    assert!(selection.hard);
    assert_eq!(selection.source, Source::Manual);
    assert_eq!(
        selection.target_upstream_id.as_deref(),
        Some(last.id.as_str())
    );
    assert_eq!(candidates[0].upstream.id, last.id);
}

#[test]
fn candidate_fault_is_scoped_to_the_upstream_and_expires() {
    let runtime = runtime();
    let key = cache_key("a");
    runtime.store(
        key.clone(),
        automatic_binding("00000000-0000-0000-0000-0000000000a1", 10_000),
        None,
        0,
    );
    assert!(!runtime.faulted(&key, "00000000-0000-0000-0000-0000000000a1"));
    runtime.mark_fault(&key, "00000000-0000-0000-0000-0000000000a2");
    assert!(!runtime.faulted(&key, "00000000-0000-0000-0000-0000000000a1"));
    assert!(runtime.faulted(&key, "00000000-0000-0000-0000-0000000000a2"));
    runtime.mark_fault(&key, "00000000-0000-0000-0000-0000000000a1");
    assert!(runtime.faulted(&key, "00000000-0000-0000-0000-0000000000a1"));
    runtime.clear_fault(&key, "00000000-0000-0000-0000-0000000000a1");
    assert!(!runtime.faulted(&key, "00000000-0000-0000-0000-0000000000a1"));
    assert!(runtime.faulted(&key, "00000000-0000-0000-0000-0000000000a2"));

    let mut cache = LruCache::new(10, usize::MAX);
    cache.insert(
        key.clone(),
        automatic_binding("00000000-0000-0000-0000-0000000000a1", 10_000),
        None,
    );
    cache.mark_fault(
        &key,
        "00000000-0000-0000-0000-0000000000a1",
        Duration::from_millis(60),
    );
    assert!(cache.faulted(&key, "00000000-0000-0000-0000-0000000000a1"));
    std::thread::sleep(Duration::from_millis(100));
    assert!(
        !cache.faulted(&key, "00000000-0000-0000-0000-0000000000a1"),
        "the fault window expires"
    );
}

#[test]
fn rebind_preserves_candidate_faults() {
    let runtime = runtime();
    let key = cache_key("m");
    runtime.store(
        key.clone(),
        automatic_binding("00000000-0000-0000-0000-0000000000a1", 10_000),
        None,
        0,
    );
    runtime.mark_fault(&key, "00000000-0000-0000-0000-0000000000a2");
    let mut replacement = automatic_binding("00000000-0000-0000-0000-0000000000a1", 10_000);
    replacement.exact.as_mut().unwrap().generation = 5;
    runtime.store(key.clone(), replacement, None, 0);
    assert!(
        runtime.faulted(&key, "00000000-0000-0000-0000-0000000000a2"),
        "a superseding rebind must not erase the failed candidate's mark"
    );
}

#[test]
fn complete_success_clears_candidate_fault() {
    let runtime = runtime();
    let key = cache_key("m");
    runtime.store(
        key.clone(),
        automatic_binding("00000000-0000-0000-0000-0000000000a1", 10_000),
        None,
        0,
    );
    runtime.mark_fault(&key, "00000000-0000-0000-0000-0000000000a1");
    assert!(runtime.faulted(&key, "00000000-0000-0000-0000-0000000000a1"));
    runtime.mark_fault_from_facts(&forwarding_facts());
    assert!(
        !runtime.faulted(&key, "00000000-0000-0000-0000-0000000000a1"),
        "a complete success must clear the candidate fault"
    );
}

#[test]
fn post_commit_failure_marks_candidate_fault() {
    let runtime = runtime();
    let key = cache_key("m");
    runtime.store(
        key.clone(),
        automatic_binding("00000000-0000-0000-0000-0000000000a1", 10_000),
        None,
        0,
    );
    assert!(!runtime.faulted(&key, "00000000-0000-0000-0000-0000000000a1"));
    let mut facts = forwarding_facts();
    facts.outcome = Outcome::UpstreamError;
    facts.status = Some(200);
    runtime.mark_fault_from_facts(&facts);
    assert!(
        runtime.faulted(&key, "00000000-0000-0000-0000-0000000000a1"),
        "a post-commit failure must mark the candidate"
    );
}

fn forwarding_facts() -> ForwardingFacts {
    ForwardingFacts {
        request_id: "req".into(),
        downstream_key_id: "00000000-0000-0000-0000-000000000001".into(),
        prompt_cache_key: Some("prompt".into()),
        endpoint: "/v1/chat/completions".into(),
        requested_model: "m".into(),
        resolved_model: Some("m".into()),
        upstream_id: Some("00000000-0000-0000-0000-0000000000a1".into()),
        egress_proxy_id: None,
        upstream_model: Some("m".into()),
        stream: true,
        attempts: 1,
        attempt_log: Vec::new(),
        route_trace: None,
        status: Some(200),
        status_rewritten_from: None,
        rewritten_code: None,
        reasoning_effort: None,
        request_bytes: 0,
        request_bytes_decoded: None,
        request_bytes_upstream: None,
        request_content_encoding_downstream: None,
        request_content_encoding_upstream: None,
        request_compression_algorithm: None,
        request_compression_mode: None,
        request_compression_level: None,
        request_body_rewritten: None,
        response_bytes: 0,
        affinity_epoch: Some(1),
        affinity_generation: Some(4),
        affinity_source: Some(Source::Exact),
        affinity_upstream_id: Some("00000000-0000-0000-0000-0000000000a1".into()),
        response_bytes_upstream: None,
        response_bytes_decoded: None,
        response_content_encoding_upstream: None,
        response_content_encoding_downstream: None,
        response_compression_mode: None,
        attempt_ttfb: None,
        attempt_duration: None,
        ttft: None,
        duration: Duration::ZERO,
        usage: None,
        usage_expected: false,
        stream_events_seen: false,
        conversion: None,
        outcome: Outcome::Success,
        error_class: None,
        error_code: None,
        error_message: None,
        upstream_error_code: None,
        upstream_error_type: None,
        upstream_error_message: None,
    }
}

#[test]
fn faulted_primary_is_not_promoted() {
    use crate::config::UpstreamTier;
    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Primary,
    );
    let standard = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::Standard,
    );
    let upstreams = [&primary, &standard];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let resolution = automatic_binding(&standard.id, 50_000);
    let prefs = preferences(100_000, 50_000);
    let selection = rank_with_preferences(
        &mut candidates,
        &resolution,
        "downstream",
        "prompt",
        "model",
        Some(&prefs),
        &|id| id == primary.id,
    );
    assert_eq!(selection.source, Source::Exact);
    assert_eq!(
        selection.target_upstream_id.as_deref(),
        Some(standard.id.as_str())
    );
    assert_eq!(candidates[0].upstream.id, standard.id);
    assert_eq!(candidates[1].upstream.id, primary.id);
}

#[test]
fn faulted_primary_does_not_trigger_last_resort_handover() {
    use crate::config::UpstreamTier;
    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Primary,
    );
    let last = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::LastResort,
    );
    let upstreams = [&primary, &last];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let resolution = automatic_binding(&last.id, 100_000);
    let prefs = preferences(100_000, 50_000);
    let selection = rank_with_preferences(
        &mut candidates,
        &resolution,
        "downstream",
        "prompt",
        "model",
        Some(&prefs),
        &|id| id == primary.id,
    );
    assert_eq!(selection.source, Source::Exact);
    assert_eq!(
        selection.target_upstream_id.as_deref(),
        Some(last.id.as_str())
    );
    assert_eq!(candidates[0].upstream.id, last.id);
    assert_eq!(candidates[1].upstream.id, primary.id);
}

#[test]
fn faulted_candidate_is_ordered_last_in_fresh_assignment() {
    use crate::config::UpstreamTier;
    let primary = upstream_tier(
        "00000000-0000-0000-0000-000000000001",
        UpstreamTier::Primary,
    );
    let standard = upstream_tier(
        "00000000-0000-0000-0000-000000000002",
        UpstreamTier::Standard,
    );
    let upstreams = [&primary, &standard];
    let mut candidates = upstreams.iter().map(|u| candidate(u)).collect::<Vec<_>>();
    let selection = rank_with_preferences(
        &mut candidates,
        &Resolution::default(),
        "downstream",
        "prompt",
        "model",
        None,
        &|id| id == primary.id,
    );
    assert_eq!(selection.source, Source::Fresh);
    assert_eq!(candidates[0].upstream.id, standard.id);
    assert_eq!(candidates[1].upstream.id, primary.id);
}
