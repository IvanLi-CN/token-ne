use super::{
    attempt::{self, Failure, PROTOCOL_ERROR, Route, UpstreamResponse},
    body::{BodyError, ProxyBody},
    commit::{self, ForwardingFacts, ForwardingObserver, Gate, Kind, Observation, Outcome},
    conversion::{self, Direction},
    egress,
    routing::{self, Candidate},
};
use crate::{
    config::{Config, ErrorClass, Model, Retry, RewriteResponse, StatusRewrite, ValidationOptions},
    live::{ActiveGuard, Phase},
    server::api_error,
};
use axum::{
    Json,
    http::{HeaderValue, StatusCode, request::Parts},
    response::{IntoResponse, Response},
};
use serde_json::json;
use std::{
    mem::discriminant,
    time::{Duration, SystemTime},
};
use tokio::time::{Instant, sleep_until};

pub(crate) struct ForwardRequest<'a> {
    pub parts: Parts,
    pub body: ProxyBody,
    pub config: &'a Config,
    pub options: &'a ValidationOptions,
    pub model: &'a Model,
    pub key_id: &'a str,
    pub candidates: Vec<Candidate<'a>>,
    pub started: Instant,
    pub observer: Option<ForwardingObserver>,
    pub prompt_cache_key: Option<String>,
    /// Affinity decision captured before the first attempt. Absent when the
    /// feature is off or the request carries no conversation key.
    pub affinity: Option<crate::affinity::Selection>,
    /// Affinity applies only to chat and responses; other endpoints keep the
    /// original stable candidate order and do not record a disabled source.
    pub affinity_eligible: bool,
    /// Live registry guard; dropping the observation removes the record.
    pub live: ActiveGuard,
    /// 生图端点：单次尝试、图像超时、图像扫描与用量语义。
    pub image: bool,
}

pub(crate) async fn forward(request: ForwardRequest<'_>) -> Response {
    let ForwardRequest {
        parts,
        mut body,
        config,
        options,
        model,
        key_id,
        candidates,
        started,
        observer,
        prompt_cache_key,
        affinity,
        affinity_eligible,
        live,
        image,
    } = request;
    let request_id = parts
        .headers
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let path = parts.uri.path();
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
    let hard_affinity = affinity.as_ref().is_some_and(|selection| selection.hard);
    let mut observation = Observation {
        facts: ForwardingFacts {
            request_id: request_id.to_owned(),
            downstream_key_id: key_id.to_owned(),
            prompt_cache_key,
            endpoint: path.to_owned(),
            requested_model: body.model().to_owned(),
            resolved_model: Some(model.model_id.clone()),
            upstream_id: None,
            egress_proxy_id: None,
            upstream_model: None,
            stream: body.stream(),
            attempts: 0,
            status: None,
            status_rewritten_from: None,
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
            conversion: None,
            outcome: Outcome::Success,
            error_class: None,
            error_code: None,
            error_message: None,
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
        .is_some_and(|v| v == "1");
    let mut seen_upstreams: Vec<&str> = Vec::new();
    // 生图请求只允许一次上游尝试；人工 fallback/manual_seed 同样是硬约束。
    let attempts = if image || hard_affinity {
        1
    } else {
        config.retry.max_attempts.min(3) as usize
    };
    let candidates = candidates
        .into_iter()
        .filter(|candidate: &Candidate<'_>| {
            if seen_upstreams.contains(&candidate.upstream.id.as_str()) {
                false
            } else {
                seen_upstreams.push(&candidate.upstream.id);
                true
            }
        })
        .take(attempts)
        .collect::<Vec<_>>();
    let mut candidates = candidates.into_iter().peekable();

    let mut response = loop {
        let Some(candidate) = candidates.next() else {
            observation.fail(ErrorClass::LocalValidationError);
            break api_error(StatusCode::SERVICE_UNAVAILABLE, "no_upstream_available");
        };
        if Instant::now() >= deadline {
            let failure = Failure::deadline();
            observation.fail(failure.class);
            break api_error(failure.status, failure.code);
        }
        let mapped = routing::effective_model_name(model, candidate.capability);
        let conversion = candidate
            .upstream
            .wire_protocol
            .and_then(|protocol| conversion::direction(endpoint, protocol));
        let upstream_chat = match conversion {
            Some(Direction::ResponsesToChat) => true,
            Some(Direction::ChatToResponses) => false,
            None => path == "/v1/chat/completions",
        };
        let inject_usage = !image && upstream_chat && config.features.stream_usage_injection;
        let prepared = match body
            .prepare_for_attempt(
                mapped,
                inject_usage,
                conversion,
                path,
                candidate.upstream.request_compression_algorithm,
                config.request_compression_level,
            )
            .await
        {
            Ok(prepared) => prepared,
            Err(BodyError::Conversion(param)) => {
                observation.fail(ErrorClass::LocalValidationError);
                break conversion_error(param);
            }
            Err(_) => {
                observation.fail(ErrorClass::LocalValidationError);
                break api_error(StatusCode::BAD_REQUEST, "invalid_request");
            }
        };
        let target_path = prepared.path.clone();
        observation.facts.conversion = conversion.map(|conversion| conversion.id().to_owned());
        observation.facts.attempts += 1;
        observation.facts.request_bytes_decoded = Some(prepared.decoded_len as u64);
        observation.facts.request_bytes_upstream = Some(prepared.upstream_len() as u64);
        observation.facts.request_content_encoding_upstream =
            Some(prepared.encoding.as_str().to_owned());
        observation.facts.request_compression_algorithm = Some(
            candidate
                .upstream
                .request_compression_algorithm
                .as_str()
                .to_owned(),
        );
        observation.facts.request_compression_mode = Some(prepared.mode.to_owned());
        observation.facts.request_compression_level = prepared.level.map(str::to_owned);
        observation.facts.request_body_rewritten = Some(prepared.rewritten);
        let live_request = (
            prepared.decoded_len as u64,
            prepared.upstream_len() as u64,
            prepared.encoding.as_str().to_owned(),
            prepared.mode.to_owned(),
            prepared.level.map(str::to_owned),
            prepared.rewritten,
            body.encoding.as_str().to_owned(),
            observation.facts.request_bytes as u64,
        );
        let configured = candidate
            .upstream
            .request_compression_algorithm
            .as_str()
            .to_owned();
        observation.live_update(move |record| {
            record.request_bytes_decoded = Some(live_request.0);
            record.request_bytes_upstream = Some(live_request.1);
            record.request_content_encoding_upstream = Some(live_request.2.clone());
            record.request_content_encoding_downstream = Some(live_request.6.clone());
            record.request_compression_algorithm = Some(configured.clone());
            record.request_compression_mode = Some(live_request.3.clone());
            record.request_compression_level = live_request.4.clone();
            record.request_body_rewritten = Some(live_request.5);
            record.request_bytes_downstream = Some(live_request.7);
        });
        observation.facts.upstream_id = Some(candidate.upstream.id.clone());
        // 出口归因在尝试开始时确定：终态只记录产生它的那次尝试的出口。
        let probe = egress::binding(config, candidate.upstream);
        observation.facts.egress_proxy_id = probe.map(|binding| binding.id.clone());
        observation.facts.upstream_model = Some(mapped.to_owned());
        observation.facts.attempt_ttfb = None;
        observation.facts.attempt_duration = None;
        // 终态事实只描述产生它的那次尝试；重试前清空上一尝试的响应观测。
        observation.facts.response_bytes = 0;
        observation.facts.response_bytes_upstream = None;
        observation.facts.response_bytes_decoded = None;
        observation.facts.response_content_encoding_upstream = None;
        observation.facts.response_content_encoding_downstream = None;
        observation.facts.response_compression_mode = None;
        let live_state = (
            observation.facts.attempts,
            observation.facts.upstream_id.clone(),
            observation.facts.upstream_model.clone(),
            observation.facts.egress_proxy_id.clone(),
        );
        observation.live_update(move |record| {
            record.phase = Phase::Requesting;
            record.attempt_count = live_state.0;
            record.upstream_id = live_state.1;
            record.upstream_model = live_state.2;
            record.egress_mode = Some(
                if live_state.3.is_some() {
                    "proxy"
                } else {
                    "direct"
                }
                .into(),
            );
            record.egress_proxy_id = live_state.3;
            record.response_bytes = 0;
            record.response_bytes_downstream = Some(0);
            record.response_bytes_upstream = None;
            record.response_bytes_decoded = None;
            record.response_content_encoding_upstream = None;
            record.response_content_encoding_downstream = None;
            record.response_compression_mode = None;
            record.error_class = None;
        });
        let attempt_started = Instant::now();
        observation.attempt_started = Some(attempt_started);
        // 生图端点使用配置的生图超时，其余端点沿用上游自己的超时。
        let (first_byte, idle) = if image {
            (
                Duration::from_millis(config.limits.image_first_byte_timeout_ms),
                Duration::from_millis(config.limits.image_idle_timeout_ms),
            )
        } else {
            (
                Duration::from_millis(candidate.upstream.first_byte_timeout_ms.unwrap_or(90_000)),
                Duration::from_millis(candidate.upstream.idle_timeout_ms.unwrap_or(300_000)),
            )
        };
        let mut upstream = None;
        let failure = match attempt::send(attempt::SendRequest {
            route: Route {
                upstream: candidate.upstream,
                proxy: probe,
            },
            options,
            path: target_path.as_str(),
            query: parts.uri.query(),
            incoming: &parts.headers,
            request_id,
            body: prepared,
            deadline,
            first_byte,
            idle,
        })
        .await
        {
            Ok(received) => {
                observation.facts.attempt_ttfb = Some(attempt_started.elapsed());
                let classification = classify_response(&received, &config.retry);
                upstream = Some(received);
                classification
            }
            Err(failure) => Some(failure),
        };
        if let Some(failure) = failure {
            let status = upstream.as_ref().map(|r| r.status);
            let retry_after = upstream
                .as_ref()
                .and_then(|r| r.headers.get(axum::http::header::RETRY_AFTER))
                .cloned();
            if !image
                && failure.retry
                && candidates.peek().is_some()
                && let Some(at) = retry_at(
                    &config.retry,
                    observation.facts.attempts,
                    retry_after.as_ref(),
                    deadline,
                )
            {
                mark_affinity_retry(&mut observation, status.map(|s| s.as_u16()));
                drop(upstream);
                sleep_until(at).await;
                continue;
            }
            if let Some(response) = terminal_failure(
                &failure,
                status,
                retry_after.as_ref(),
                config,
                opt_out,
                &mut observation,
            ) {
                break response;
            }
        }

        let received = upstream.expect("retry-exhausted HTTP responses retain their body");
        let status = received.status;
        let retry_after = received
            .headers
            .get(axum::http::header::RETRY_AFTER)
            .cloned();
        let normalize = status.is_client_error();
        let kind = match conversion {
            Some(Direction::ResponsesToChat) => Kind::Chat,
            Some(Direction::ChatToResponses) => Kind::Responses,
            None => Kind::of(path),
        };
        let scan_stream = body.stream() && status.is_success() && kind != Kind::Embeddings;
        if !status.is_success() {
            observation.fail(ErrorClass::UpstreamHttpError);
        }
        match commit::gate(
            received,
            &mut observation,
            &config.limits,
            scan_stream,
            normalize,
            kind,
            &parts.headers,
            conversion,
        )
        .await
        {
            Gate::Ready(ready) => {
                observation.facts.status = Some(status.as_u16());
                observation.live_update(|record| record.phase = Phase::Responding);
                let count = observation.facts.attempts;
                let id = observation.facts.upstream_id.clone();
                let mut response = (*ready).into_response(observation);
                add_headers(&mut response, count, id.as_deref());
                if let Some(conversion) = conversion {
                    response.headers_mut().insert(
                        "x-token-ne-converter",
                        HeaderValue::from_static(conversion.id()),
                    );
                }
                return response;
            }
            Gate::Failed(failure) => {
                // The HTTP status already consumed the retry decision for a non-2xx attempt.
                if !image
                    && status.is_success()
                    && failure.retry
                    && candidates.peek().is_some()
                    && let Some(at) = retry_at(
                        &config.retry,
                        observation.facts.attempts,
                        retry_after.as_ref(),
                        deadline,
                    )
                {
                    mark_affinity_retry(&mut observation, Some(status.as_u16()));
                    sleep_until(at).await;
                    continue;
                }
                break terminal_failure(
                    &failure,
                    Some(status),
                    retry_after.as_ref(),
                    config,
                    opt_out,
                    &mut observation,
                )
                .expect("gate failures always have a synthetic response");
            }
        }
    };

    observation.facts.status = Some(response.status().as_u16());
    observation.attempt_finished();
    add_headers(
        &mut response,
        observation.facts.attempts,
        observation.facts.upstream_id.as_deref(),
    );
    commit::observe_terminal(response, observation)
}

fn mark_affinity_retry(observation: &mut commit::Observation, _status: Option<u16>) {
    if observation.facts.affinity_epoch.is_none() {
        return;
    }
    // An exact bucket that was present but failed is a temporary binding
    // failure. Fault failover is decided before the first attempt and keeps
    // its source across retries; fresh stays fresh.
    if observation.facts.affinity_source == Some(crate::affinity::Source::Exact) {
        observation.facts.affinity_source = Some(crate::affinity::Source::TemporaryFailover);
    }
}

fn classify_response(response: &UpstreamResponse, retry: &Retry) -> Option<Failure> {
    let status = response.status;
    let failure = match status.as_u16() {
        300..=399 | 100..=199 => Failure::fixed(StatusCode::BAD_GATEWAY, PROTOCOL_ERROR),
        401 | 403 => Failure::fixed(StatusCode::BAD_GATEWAY, "upstream_auth_failed"),
        _ if response
            .headers
            .get_all(axum::http::header::CONTENT_ENCODING)
            .iter()
            .any(|value| value.to_str().is_err())
            || crate::compression::parse_content_encoding(&response.headers).is_err() =>
        {
            Failure {
                retry: !protected(status.as_u16()),
                ..Failure::fixed(StatusCode::BAD_GATEWAY, "upstream_encoding_error")
            }
        }
        s @ (408 | 429 | 500 | 502 | 503 | 504) if retry.retry_statuses.contains(&s) => Failure {
            retry: true,
            rewrite: true,
            status: StatusCode::from_u16(s).expect("known status"),
            class: ErrorClass::UpstreamHttpError,
            code: attempt::UNAVAILABLE,
        },
        _ => return None,
    };
    Some(failure)
}

fn protected(status: u16) -> bool {
    matches!(status, 400 | 401 | 403 | 404 | 409 | 422)
}

fn retry_after(value: &HeaderValue) -> Option<Duration> {
    let text = value.to_str().ok()?.trim();
    if !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()) {
        return Some(Duration::from_secs(text.parse::<u64>().unwrap_or(u64::MAX)));
    }
    let date = httpdate::parse_http_date(text).ok()?;
    Some(date.duration_since(SystemTime::now()).unwrap_or_default())
}

fn retry_at(
    policy: &Retry,
    attempts: u32,
    hint: Option<&HeaderValue>,
    deadline: Instant,
) -> Option<Instant> {
    let index = (attempts - 1) as usize;
    let base = policy
        .backoff_ms
        .get(index)
        .copied()
        .unwrap_or(if index == 0 { 100 } else { 300 });
    let backoff = Duration::from_millis(base);
    let hinted = if policy.respect_retry_after {
        hint.and_then(retry_after)
            .unwrap_or_default()
            .min(Duration::from_millis(policy.retry_after_max_ms.min(2_000)))
    } else {
        Duration::ZERO
    };
    let at = Instant::now() + backoff.max(hinted);
    (at < deadline).then_some(at)
}

fn rewrite_rule<'a>(
    policy: &'a StatusRewrite,
    failure: &Failure,
    status: Option<u16>,
    opt_out: bool,
) -> Option<&'a RewriteResponse> {
    if opt_out
        || !policy.enabled
        || !failure.retry
        || !failure.rewrite
        || status.is_some_and(|s| protected(s) || policy.never_rewrite.statuses.contains(&s))
    {
        return None;
    }
    policy
        .rules
        .iter()
        .find(|rule| {
            let condition = &rule.r#match;
            !condition.committed
                && condition.retry_exhausted
                && (condition.upstream_status.is_some() || condition.error_class.is_some())
                && condition
                    .upstream_status
                    .as_ref()
                    .is_none_or(|values| status.is_some_and(|s| values.contains(&s)))
                && condition.error_class.as_ref().is_none_or(|classes| {
                    classes
                        .iter()
                        .any(|class| discriminant(class) == discriminant(&failure.class))
                })
        })
        .map(|rule| &rule.response)
}

fn terminal_failure(
    failure: &Failure,
    status: Option<StatusCode>,
    hint: Option<&HeaderValue>,
    config: &Config,
    opt_out: bool,
    observation: &mut Observation,
) -> Option<Response> {
    observation.fail(failure.class.clone());
    let original = status.map(|s| s.as_u16());
    if let Some(rule) = rewrite_rule(&config.status_rewrite, failure, original, opt_out) {
        let status = StatusCode::from_u16(rule.status).expect("validated rewrite status");
        let kind = if original == Some(429) || rule.code == "upstream_rate_limited" {
            "rate_limit_error"
        } else {
            "server_error"
        };
        let mut response = (
            status,
            Json(json!({
                "error": {
                    "message": rule.message.clone().unwrap_or_else(|| rule.code.replace('_', " ")),
                    "type": kind, "param": null, "code": rule.code,
                }
            })),
        )
            .into_response();
        let headers = response.headers_mut();
        headers.insert(
            "x-token-ne-retryable",
            HeaderValue::from_static(if rule.retryable { "true" } else { "false" }),
        );
        if let Some(original) = original {
            headers.insert("x-token-ne-upstream-status", HeaderValue::from(original));
            observation.facts.status_rewritten_from = (original != rule.status).then_some(original);
        }
        let preserved = rule
            .preserve_retry_after
            .unwrap_or(true)
            .then_some(hint)
            .flatten()
            .filter(|value| retry_after(value).is_some());
        let retry_after = preserved
            .cloned()
            .unwrap_or_else(|| HeaderValue::from(rule.default_retry_after_seconds.unwrap_or(1)));
        headers.insert(axum::http::header::RETRY_AFTER, retry_after);
        Some(response)
    } else if failure.rewrite && status.is_some_and(|s| !s.is_success() && s == failure.status) {
        None
    } else {
        Some(api_error(failure.status, failure.code))
    }
}

fn conversion_error(param: String) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({
            "error": {
                "message": "request contains fields that cannot be converted",
                "type": "invalid_request_error",
                "param": param,
                "code": "conversion_unsupported",
            }
        })),
    )
        .into_response()
}

fn add_headers(response: &mut Response, attempts: u32, upstream: Option<&str>) {
    let headers = response.headers_mut();
    headers.insert("x-token-ne-attempts", HeaderValue::from(attempts));
    if let Some(upstream) = upstream {
        headers.insert(
            "x-token-ne-upstream",
            upstream.parse().expect("validated UUID"),
        );
    }
}
