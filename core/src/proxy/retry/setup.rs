//! Request setup: observation facts, deadline, endpoint and attempt budget.

use super::ForwardRequest;
use super::plan::AttemptCursor;
use crate::{
    affinity::{AffinityKey, AffinityRuntime},
    config::{Config, EgressProxy, EgressSelection, Model, ValidationOptions},
    proxy::{
        body::ProxyBody,
        commit::{ForwardingFacts, Observation, Outcome},
        egress::EgressSelector,
        routing,
    },
};
use axum::http::request::Parts;
use std::time::Duration;
use tokio::time::Instant;

pub(super) struct Session<'a> {
    pub(super) parts: Parts,
    pub(super) body: ProxyBody,
    pub(super) config: &'a Config,
    pub(super) options: &'a ValidationOptions,
    pub(super) model: &'a Model,
    /// Downstream key that owns this request; part of the derived session hash.
    pub(super) key_id: &'a str,
    /// Normalized conversation affinity key, or absent when the client sent none.
    pub(super) session_affinity_key: Option<String>,
    /// Request-level UUID reused by every attempt that needs a session value.
    pub(super) request_uuid: String,
    pub(super) ratelimit: &'a crate::ratelimit::RateLimiter,
    /// 出站代理池的本地选择状态；与 429 冷却分属两层。
    pub(super) egress: &'a EgressSelector,
    /// load_balance 的作用域键；没有亲和键或没有按亲和键分流的池时为空。
    pub(super) egress_scope: Option<String>,
    /// 请求内已选定的出口：`(上游 id, 成员)`。同一请求的原地重试沿用同一
    /// 成员，只有该成员被冷却/禁用或换候选时才重新选路。
    pub(super) egress_pin: Option<(&'a str, &'a EgressProxy)>,
    pub(super) deadline: Instant,
    pub(super) endpoint: routing::Endpoint,
    pub(super) opt_out: bool,
    pub(super) image: bool,
    pub(super) affinity_runtime: Option<&'a AffinityRuntime>,
    pub(super) affinity_key: Option<AffinityKey>,
    pub(super) cursor: AttemptCursor<'a>,
}

fn bounded(value: &str, max: usize) -> (String, bool) {
    let mut out = String::new();
    for c in value.chars() {
        if out.len() + c.len_utf8() > max {
            return (out, true);
        }
        out.push(c);
    }
    (out, false)
}

#[allow(clippy::too_many_arguments)]
fn build_route_trace(
    config: &Config,
    model: &Model,
    candidates: &[routing::Candidate<'_>],
    cooled: &[routing::Candidate<'_>],
    proxy_cooled: &[routing::Candidate<'_>],
    scope: Option<&str>,
    path: &str,
    body: &ProxyBody,
    rule: routing::RuleMatch<'_>,
    affinity: Option<&crate::affinity::Selection>,
) -> crate::proxy::usage::RouteSnapshot {
    let endpoint = routing::Endpoint::of(path);
    let downstream_protocol = endpoint.protocol();
    let mut candidates: Vec<_> = candidates
        .iter()
        .enumerate()
        .map(|(index, candidate)| {
            let protocol_demoted = downstream_protocol.is_some_and(|downstream| {
                candidate
                    .upstream
                    .wire_protocol
                    .is_some_and(|protocol| protocol != downstream)
            });
            crate::proxy::usage::RouteCandidate {
                upstream_id: candidate.upstream.id.clone(),
                upstream_model: candidate.capability.upstream_model_id.clone(),
                tier: candidate.tier.as_str().to_owned(),
                order: (index + 1) as u32,
                state: if protocol_demoted {
                    "protocol_demoted".to_owned()
                } else {
                    "available".to_owned()
                },
                selected: index == 0,
                reason: None,
                reason_code: String::new(),
            }
        })
        .collect();
    let mut excluded = routing::exclusions(config, &model.model_id, scope, endpoint);
    for (source, reason) in [(cooled, "rate_limited"), (proxy_cooled, "proxy_cooling")] {
        for candidate in source {
            excluded.push(crate::proxy::usage::RouteExcluded {
                upstream_id: candidate.upstream.id.clone(),
                upstream_model: candidate.capability.upstream_model_id.clone(),
                reason: reason.to_owned(),
            });
        }
    }
    let (requested_model, requested_clipped) = bounded(body.model(), 256);
    let (resolved_model, resolved_clipped) = bounded(&model.model_id, 256);
    let mut truncated =
        candidates.len() > 8 || excluded.len() > 8 || requested_clipped || resolved_clipped;
    candidates.truncate(8);
    excluded.truncate(8);
    for candidate in &mut candidates {
        let (value, clipped) = bounded(&candidate.upstream_model, 128);
        candidate.upstream_model = value;
        truncated |= clipped;
    }
    for entry in &mut excluded {
        let (value, clipped) = bounded(&entry.upstream_model, 128);
        entry.upstream_model = value;
        truncated |= clipped;
    }
    let selected_reason = affinity.map_or("stable_order", |selection| selection.reason_code);
    let first_tier = candidates
        .first()
        .map(|candidate| candidate.tier.clone())
        .unwrap_or_default();
    for (index, candidate) in candidates.iter_mut().enumerate() {
        candidate.reason_code = if index == 0 {
            selected_reason.to_owned()
        } else if candidate.state == "protocol_demoted" {
            "protocol_demoted".to_owned()
        } else if let Some(selection) = affinity {
            if candidate.tier == "last_resort" && first_tier != "last_resort" {
                "last_resort_deferred".to_owned()
            } else if selection.target_upstream_id.is_some()
                && selection.target_upstream_id.as_deref() != Some(candidate.upstream_id.as_str())
            {
                "no_affinity_binding".to_owned()
            } else if !selection
                .recent_upstreams
                .iter()
                .any(|id| id == &candidate.upstream_id)
            {
                "not_recent_success".to_owned()
            } else if candidate.tier != first_tier {
                "lower_tier".to_owned()
            } else {
                "hash_order".to_owned()
            }
        } else {
            "stable_order_later".to_owned()
        };
    }
    let decision = candidates.first().map(|candidate| {
        serde_json::json!({
            "code": selected_reason,
            "selected_candidate_order": candidate.order,
            "selected_upstream_id": candidate.upstream_id.clone(),
            "selected_upstream_model": candidate.upstream_model.clone(),
            "tier": candidate.tier.clone(),
            "binding_source": affinity.and_then(|selection| selection.binding_source.as_deref()),
            "binding_generation": affinity.and_then(|selection| selection.exact_generation),
            "recent_success": affinity.is_some_and(|selection| {
                selection
                    .recent_upstreams
                    .iter()
                    .any(|id| id == &candidate.upstream_id)
            }),
        })
    });
    let mut resolution = serde_json::json!({
        "requested_model": requested_model.as_str(),
        "resolved_model": resolved_model.as_str(),
        "rule_id": rule.id,
        "scope": rule.scope,
        "position": rule.position,
        "match": rule.match_type,
    });
    if let Some(decision) = decision {
        resolution["decision"] = decision;
    }
    let affinity = affinity.map(|selection| {
        let clipped = selection.recent_upstreams.len() > 8;
        truncated |= clipped;
        serde_json::json!({
            "source": selection.source.as_str(),
            "epoch": selection.epoch,
            "generation": selection.exact_generation,
            "target_upstream_id": selection.target_upstream_id.as_deref(),
            "binding_source": selection.binding_source.as_deref(),
            "recent_upstreams": selection
                .recent_upstreams
                .iter()
                .take(8)
                .cloned()
                .collect::<Vec<_>>(),
            "hard": selection.hard,
            "blocked": selection.blocked,
        })
    });
    let mut snapshot = crate::proxy::usage::RouteSnapshot {
        requested_model,
        resolved_model,
        resolution: Some(resolution),
        affinity,
        candidates,
        excluded,
        truncated,
    };
    while serde_json::to_vec(&snapshot).is_ok_and(|raw| raw.len() > 6144) {
        snapshot.truncated = true;
        if !snapshot.excluded.is_empty() {
            snapshot.excluded.clear();
        } else if !snapshot.candidates.is_empty() {
            snapshot.candidates.pop();
        } else {
            break;
        }
    }
    snapshot
}

impl<'a> Session<'a> {
    pub(super) fn setup(request: ForwardRequest<'a>) -> (Self, Observation) {
        let ForwardRequest {
            parts,
            body,
            config,
            options,
            model,
            key_id,
            ratelimit,
            egress,
            candidates,
            cooled,
            proxy_cooled,
            scope,
            rule,
            started,
            observer,
            prompt_cache_key,
            reasoning_effort,
            affinity,
            affinity_key,
            affinity_runtime,
            affinity_eligible,
            live,
            image,
        } = request;
        let request_id = parts
            .headers
            .get("x-request-id")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        let path = parts.uri.path();
        // The affinity key and request UUID are request-level: every retry and
        // every attempt against the same upstream derives the same value.
        let session_affinity_key = body.affinity_key(&parts.headers);
        let request_uuid = uuid::Uuid::now_v7().to_string();
        let affinity_source = affinity
            .as_ref()
            .map(|selection| selection.source)
            .or_else(|| {
                (affinity_eligible && !config.features.conversation_affinity)
                    .then_some(crate::affinity::Source::Disabled)
            });
        let affinity_target = affinity
            .as_ref()
            .and_then(|selection| selection.target_upstream_id.clone());
        // load_balance 的作用域是亲和键；没有亲和键，或没有任何候选按亲和键
        // 分流时不必拼这个键。
        let egress_scope = affinity_key
            .as_ref()
            .filter(|_| {
                candidates.iter().any(|candidate| {
                    candidate.upstream.egress_selection() == EgressSelection::LoadBalance
                        && !candidate.upstream.egress_pool().is_empty()
                })
            })
            .map(|key| {
                format!(
                    "{}|{}|{}",
                    key.downstream_key_id, key.prompt_cache_key, key.resolved_model_id
                )
            });
        let route_trace = config.features.route_trace.then(|| {
            build_route_trace(
                config,
                model,
                &candidates,
                &cooled,
                &proxy_cooled,
                scope,
                path,
                &body,
                rule,
                affinity.as_ref(),
            )
        });
        let observation = Observation {
            facts: ForwardingFacts {
                request_id: request_id.to_owned(),
                downstream_key_id: key_id.to_owned(),
                prompt_cache_key,
                reasoning_effort,
                endpoint: path.to_owned(),
                requested_model: body.model().to_owned(),
                resolved_model: Some(model.model_id.clone()),
                upstream_id: None,
                egress_proxy_id: None,
                upstream_model: None,
                stream: body.stream(),
                attempts: 0,
                attempt_log: Vec::new(),
                route_trace,
                status: None,
                status_rewritten_from: None,
                rewritten_code: None,
                request_bytes: body.len(),
                request_bytes_decoded: Some(body.decoded_len() as u64),
                request_bytes_upstream: None,
                request_content_encoding_downstream: Some(body.encoding.as_str().to_owned()),
                request_content_encoding_upstream: None,
                request_compression_algorithm: None,
                request_compression_mode: None,
                request_compression_level: None,
                request_body_rewritten: None,
                response_bytes: 0,
                affinity_epoch: affinity.as_ref().map(|selection| selection.epoch),
                affinity_generation: affinity
                    .as_ref()
                    .and_then(|selection| selection.exact_generation),
                affinity_source,
                affinity_upstream_id: affinity_target,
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
            },
            started,
            attempt_started: None,
            observer,
            live: Some(live),
        };
        let deadline = started + Duration::from_millis(config.limits.request_max_duration_ms);
        let endpoint = routing::Endpoint::of(path);
        let opt_out = parts
            .headers
            .get("x-token-ne-no-status-rewrite")
            .is_some_and(|value| value == "1");
        let cursor = AttemptCursor::new(
            candidates,
            affinity.as_ref(),
            config.retry.max_attempts,
            image,
        );
        let session = Session {
            parts,
            body,
            config,
            options,
            model,
            key_id,
            session_affinity_key,
            request_uuid,
            ratelimit,
            egress,
            egress_scope,
            egress_pin: None,
            deadline,
            endpoint,
            opt_out,
            image,
            affinity_runtime,
            affinity_key,
            cursor,
        };
        (session, observation)
    }
}
