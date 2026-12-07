mod deliver;
mod prepare;
mod setup;

use self::deliver::{AfterFailure, Delivery};
use self::setup::Session;
use super::{
    attempt::{self, Failure, PROTOCOL_ERROR, UpstreamResponse},
    body::ProxyBody,
    commit::{self, ForwardingObserver, Observation},
    routing::Candidate,
};
use crate::{
    config::{Config, ErrorClass, Model, Retry, RewriteResponse, StatusRewrite, ValidationOptions},
    live::ActiveGuard,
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
    let (session, observation) = Session::setup(request);
    session.run(observation).await
}

/// 按顺序推进：候选准备 → 单次尝试 → 失败结算 → 响应提交。
impl<'a> Session<'a> {
    async fn run(mut self, mut observation: Observation) -> Response {
        let mut response = loop {
            let Some(candidate) = self.candidates.next() else {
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
                Err(response) => break *response,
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

/// 生图重试只允许未计费失败：传输失败分类为 connect/dns/tls，或状态落在快照的
/// 可重试状态集内。首字节/空闲超时、流错误、以及 200 携带错误对象均不可重试。
fn uncharged_failure(failure: &Failure, status: Option<u16>, retry_statuses: &[u16]) -> bool {
    if matches!(
        failure.class,
        ErrorClass::ConnectError | ErrorClass::DnsError | ErrorClass::TlsError
    ) {
        return true;
    }
    // 只有分类器标记可重试、且上游状态落在快照集合内（非 2xx）才重复尝试：
    // 本地协议错误与 2xx 携带错误对象都不是上游返回的可重试状态。
    failure.retry
        && status
            .is_some_and(|status| !(200..300).contains(&status) && retry_statuses.contains(&status))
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
