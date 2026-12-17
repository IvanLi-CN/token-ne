mod deliver;
mod plan;
mod prepare;
mod setup;

use self::deliver::{AfterFailure, Delivery};
use self::prepare::PrepareFailure;
use self::setup::Session;
use super::{
    attempt::{self, Failure, PROTOCOL_ERROR, UpstreamResponse},
    body::ProxyBody,
    commit::{self, ForwardingObserver, Observation},
    routing::{Candidate, RuleMatch},
};
use crate::{
    compression::{decode_bytes, parse_content_encoding},
    config::{Config, ErrorClass, Model, Retry, RewriteResponse, StatusRewrite, ValidationOptions},
    live::ActiveGuard,
    ratelimit::RateLimiter,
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
use tokio::time::Instant;

pub(crate) struct ForwardRequest<'a> {
    pub parts: Parts,
    pub body: ProxyBody,
    pub config: &'a Config,
    pub options: &'a ValidationOptions,
    pub model: &'a Model,
    pub key_id: &'a str,
    pub ratelimit: &'a RateLimiter,
    /// 出站代理池的本地选择状态；与 429 冷却分属两层。
    pub egress: &'a crate::proxy::egress::EgressSelector,
    pub candidates: Vec<Candidate<'a>>,
    /// Candidates removed by the per-upstream cooling gate before the first
    /// send. Recorded as exclusions so the snapshot explains the skip.
    pub cooled: Vec<Candidate<'a>>,
    /// 池内没有可用成员而被移出的候选；排除原因记为 `proxy_cooling`。
    pub proxy_cooled: Vec<Candidate<'a>>,
    /// Upstream scope from name resolution; `None` means a global rule.
    pub scope: Option<&'a str>,
    /// The name-resolution rule, recorded in the decision snapshot.
    pub rule: RuleMatch<'a>,
    pub started: Instant,
    pub observer: Option<ForwardingObserver>,
    pub prompt_cache_key: Option<String>,
    /// Reasoning effort requested by the client; display metadata only.
    pub reasoning_effort: Option<String>,
    /// Affinity decision captured before the first attempt. Absent when the
    /// feature is off or the request carries no conversation key.
    pub affinity: Option<crate::affinity::Selection>,
    /// The resolved affinity key for this request, reused by the retry loop to
    /// mark a failed binding without rebuilding the key on every attempt.
    pub affinity_key: Option<crate::affinity::AffinityKey>,
    /// Core-local affinity cache; used to record a binding fault after an
    /// upstream failure so the next request can hand over.
    pub affinity_runtime: Option<&'a crate::affinity::AffinityRuntime>,
    /// Affinity applies only to chat and responses; other endpoints keep the
    /// original stable candidate order and do not record a disabled source.
    pub affinity_eligible: bool,
    /// Live registry guard; dropping the observation removes the record.
    pub live: ActiveGuard,
    /// 生图端点：单次尝试、图像超时、图像扫描与用量语义。
    pub image: bool,
}

pub(crate) async fn forward(request: ForwardRequest<'_>) -> Response {
    let (session, observation) = Session::setup(request);
    session.run(observation).await
}

/// 按顺序推进：候选准备 → 单次尝试 → 失败结算 → 响应提交。
impl<'a> Session<'a> {
    async fn run(mut self, mut observation: Observation) -> Response {
        let mut response = loop {
            let Some(candidate) = self.cursor.next() else {
                observation.fail(ErrorClass::LocalValidationError);
                observation.set_upstream_error(None);
                break api_error(StatusCode::SERVICE_UNAVAILABLE, "no_upstream_available");
            };
            if Instant::now() >= self.deadline {
                let failure = Failure::deadline();
                observation.fail(failure.class);
                observation.set_upstream_error(None);
                break api_error(failure.status, failure.code);
            }
            let attempt = match self.prepare(candidate, &mut observation).await {
                Ok(attempt) => attempt,
                Err(PrepareFailure::Respond(response)) => break *response,
                // The candidate had no usable egress. Advance past it; when the
                // sequence is empty the loop head ends the request, so a dead
                // member never costs the remaining healthy candidates.
                Err(PrepareFailure::Skip) => {
                    self.cursor.skip();
                    continue;
                }
            };
            let conversion = attempt.conversion;
            let (mut upstream, failure) = self.exchange(attempt, &mut observation).await;
            if let Some(failure) = failure {
                match self
                    .after_failure(&failure, &mut upstream, &mut observation)
                    .await
                {
                    AfterFailure::Retry => continue,
                    AfterFailure::Respond(response) => break response,
                    AfterFailure::Commit => {}
                }
            }
            let received = upstream.expect("retry-exhausted HTTP responses retain their body");
            match self.deliver(received, conversion, &mut observation).await {
                Delivery::Retry => continue,
                Delivery::Respond(response) => break response,
                Delivery::Ready(committed) => {
                    let count = observation.facts.attempts;
                    let id = observation.facts.upstream_id.clone();
                    let mut response = (*committed).into_response(observation);
                    add_headers(&mut response, count, id.as_deref());
                    if let Some(conversion) = conversion {
                        response.headers_mut().insert(
                            "x-token-ne-converter",
                            HeaderValue::from_static(conversion.id()),
                        );
                    }
                    return response;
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
        s @ (300..=399 | 100..=199) => Failure {
            retry: true,
            ..Failure::fixed_from(StatusCode::BAD_GATEWAY, PROTOCOL_ERROR, s)
        },
        s @ (401 | 403) => Failure {
            retry: true,
            ..Failure::fixed_from(StatusCode::BAD_GATEWAY, "upstream_auth_failed", s)
        },
        _ if response
            .headers
            .get_all(axum::http::header::CONTENT_ENCODING)
            .iter()
            .any(|value| value.to_str().is_err())
            || crate::compression::parse_content_encoding(&response.headers).is_err() =>
        {
            Failure {
                retry: !protected(status.as_u16()),
                ..Failure::fixed_from(
                    StatusCode::BAD_GATEWAY,
                    "upstream_encoding_error",
                    status.as_u16(),
                )
            }
        }
        s @ (408 | 429 | 500 | 502 | 503 | 504) if retry.retry_statuses.contains(&s) => Failure {
            retry: true,
            rewrite: true,
            status: StatusCode::from_u16(s).expect("known status"),
            class: ErrorClass::UpstreamHttpError,
            code: attempt::UNAVAILABLE,
            upstream: Some(s),
        },
        _ => return None,
    };
    Some(failure)
}

fn protected(status: u16) -> bool {
    matches!(status, 400 | 401 | 403 | 404 | 409 | 422)
}

/// 生图重试只允许未计费失败：未收到任何上游响应的传输失败（connect/dns/tls），
/// 或状态落在快照的可重试状态集内。首字节/空闲超时、流错误、以及 200 携带错误
/// 对象均不可重试。
fn uncharged_failure(failure: &Failure, status: Option<u16>, retry_statuses: &[u16]) -> bool {
    // 只有尚未收到响应头才是纯传输失败。收到响应后 body 传输中断同样被分类为
    // connect_error，但上游已经进入可能计费的生成边界，必须按计费不确定处理。
    if status.is_none()
        && matches!(
            failure.class,
            ErrorClass::ConnectError | ErrorClass::DnsError | ErrorClass::TlsError
        )
    {
        return true;
    }
    // 只有分类器标记可重试、且上游状态是非 2xx 才重复尝试。401/403/1xx/3xx
    // 也属于未计费失败；429/5xx 继续由快照的可重试状态集合决定。
    failure.retry
        && status.is_some_and(|status| {
            !(200..300).contains(&status)
                && (status == 401
                    || status == 403
                    || (100..=399).contains(&status)
                    || retry_statuses.contains(&status))
        })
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

/// Reads a bounded slice of the upstream error body and parses its structured
/// `error` object. The rewrite path never inspected the body before, so the
/// upstream detail was always empty for rewritten failures. Returns `None`
/// without consuming more than the configured inspection limit.
/// What reading an upstream error body produced: the structured detail, when
/// the body parsed, and the wire and decoded sizes either way.
pub(super) struct UpstreamErrorRead {
    pub detail: Option<crate::proxy::commit::UpstreamErrorDetail>,
    pub wire_bytes: u64,
    /// Decoded size, present only when the body was actually decoded: a body
    /// that overflowed the inspection limit is truncated, and a decode error is
    /// not a decode to zero bytes, so neither may report a size.
    pub decoded_bytes: Option<u64>,
}

/// Reads the upstream error body once, before the rewritten response replaces
/// it. The sizes are reported even when the body does not parse, because the
/// transfer view describes what was transferred, not what parsed.
async fn read_upstream_error(
    upstream: &mut UpstreamResponse,
    limit: usize,
) -> Option<UpstreamErrorRead> {
    let encoding = parse_content_encoding(&upstream.headers).ok()?;
    let mut raw = Vec::new();
    let mut wire_bytes = 0u64;
    let mut overflowed = false;
    loop {
        match upstream.body.next().await {
            Ok(Some(bytes)) => {
                // Count every chunk the upstream delivered, including one that
                // does not fit the inspection limit: the leg did transfer it,
                // and summing only the accepted prefix would report 0 B for a
                // body that was read, where the rule is 未记录.
                wire_bytes += bytes.len() as u64;
                if raw.len() + bytes.len() > limit {
                    overflowed = true;
                    break;
                }
                raw.extend_from_slice(&bytes);
            }
            Ok(None) => break,
            Err(_) => return None,
        }
    }
    if overflowed {
        return Some(UpstreamErrorRead {
            detail: None,
            wire_bytes,
            decoded_bytes: None,
        });
    }
    let Ok(decoded) = decode_bytes(&raw, encoding, limit) else {
        return Some(UpstreamErrorRead {
            detail: None,
            wire_bytes,
            decoded_bytes: None,
        });
    };
    let decoded_bytes = Some(decoded.len() as u64);
    let detail = serde_json::from_slice::<serde_json::Value>(&decoded)
        .ok()
        .and_then(|value| crate::proxy::sse::upstream_error_detail(Some(&value)));
    Some(UpstreamErrorRead {
        detail,
        wire_bytes,
        decoded_bytes,
    })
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
    // A synthesized status must still explain which upstream status caused it,
    // including fixed local mappings that never go through a rewrite rule.
    let upstream_status = original.or(failure.upstream);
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
        if let Some(original) = upstream_status {
            headers.insert("x-token-ne-upstream-status", HeaderValue::from(original));
            // A transport or local failure that arrives after the response
            // headers still reports no upstream status: the control plane
            // drops an event that claims one for those classes.
            observation.facts.status_rewritten_from = (original != rule.status
                && failure.class.has_upstream_response())
            .then_some(original);
        }
        observation.facts.rewritten_code = Some(rule.code.clone());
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
        // Fixed local mappings still terminate with a synthesized status; keep
        // the real upstream status when it differs from what the client sees,
        // but only for a failure that can have received one: a transport or
        // local failure reports no upstream status even when response headers
        // arrived, because claiming one makes the control plane drop the event.
        if let Some(upstream) = upstream_status
            && upstream != failure.status.as_u16()
            && failure.class.has_upstream_response()
        {
            observation.facts.status_rewritten_from = Some(upstream);
        }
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
