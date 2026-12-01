use super::{
    attempt::{Failure, UpstreamResponse},
    sse::{PRECOMMIT_LIMIT, Scanner},
};
use crate::config::{ErrorClass, Limits};
use crate::live::{ActiveGuard, Phase};
use axum::{
    body::{Body, Bytes},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::Response,
};
use futures_util::{StreamExt, stream};
use serde_json::Value;
use std::time::Duration;
use tokio::time::{Instant, timeout_at};

const NONSTREAM_LIMIT: usize = 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct UsageTokens {
    pub input: Option<u64>,
    pub cached_input: Option<u64>,
    pub cache_write: Option<u64>,
    pub audio_input: Option<u64>,
    pub audio_output: Option<u64>,
    pub output: Option<u64>,
    pub reasoning: Option<u64>,
    pub total: Option<u64>,
    pub text_input: Option<u64>,
    pub text_output: Option<u64>,
}

/// The tokens that bill at the plain text rates: the inclusive total minus every
/// detail counter that has its own rate. A negative result means the provider's
/// details exceed its own total, so the dimension is unknown rather than zero —
/// the control plane stores it empty instead of guessing.
fn text_part(total: Option<u64>, details: &[Option<u64>]) -> Option<u64> {
    total.and_then(|total| {
        details
            .iter()
            .try_fold(total, |left, detail| left.checked_sub(detail.unwrap_or(0)))
    })
}

impl UsageTokens {
    pub(super) fn from_json(usage: &Value) -> Option<Self> {
        // Anthropic reports input_tokens without the cache read/write counters,
        // while OpenAI-compatible totals include their cached/audio details.
        // Normalize the Anthropic shape into the inclusive shape the control
        // plane's subset arithmetic expects; otherwise a 1000-token prompt with
        // 200 cache-write tokens is billed as 800 input + 200 write.
        let anthropic = usage.get("input_tokens").is_some();
        let mut input = usage["input_tokens"]
            .as_u64()
            .or_else(|| usage["prompt_tokens"].as_u64());
        let cached_input = usage["input_tokens_details"]["cached_tokens"]
            .as_u64()
            .or_else(|| usage["prompt_tokens_details"]["cached_tokens"].as_u64())
            .or_else(|| usage["cache_read_input_tokens"].as_u64());
        let cache_write = usage["cache_creation_input_tokens"]
            .as_u64()
            .or_else(|| usage["input_tokens_details"]["cache_creation_tokens"].as_u64())
            .or_else(|| usage["prompt_tokens_details"]["cache_write_tokens"].as_u64());
        let output = usage["output_tokens"]
            .as_u64()
            .or_else(|| usage["completion_tokens"].as_u64());
        if anthropic && let Some(base) = input {
            input = Some(base + cached_input.unwrap_or(0) + cache_write.unwrap_or(0));
        }
        let total = if anthropic {
            input.zip(output).map(|(i, o)| i + o)
        } else {
            usage["total_tokens"].as_u64()
        };
        let audio_input = usage["input_tokens_details"]["audio_tokens"]
            .as_u64()
            .or_else(|| usage["prompt_tokens_details"]["audio_tokens"].as_u64());
        let audio_output = usage["output_tokens_details"]["audio_tokens"]
            .as_u64()
            .or_else(|| usage["completion_tokens_details"]["audio_tokens"].as_u64());
        let reasoning = usage["output_tokens_details"]["reasoning_tokens"]
            .as_u64()
            .or_else(|| usage["completion_tokens_details"]["reasoning_tokens"].as_u64());
        let tokens = Self {
            text_input: text_part(input, &[cached_input, cache_write, audio_input]),
            text_output: text_part(output, &[audio_output, reasoning]),
            input,
            cached_input,
            output,
            cache_write,
            audio_input,
            audio_output,
            reasoning,
            total,
        };
        (tokens != Self::default()).then_some(tokens)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Success,
    LocalError,
    UpstreamError,
    ClientDisconnected,
    Aborted,
}

/// Facts are delivered once, when the response body completes or is dropped.
pub struct ForwardingFacts {
    pub request_id: String,
    pub downstream_key_id: String,
    /// Optional realtime conversation key; metadata only.
    pub prompt_cache_key: Option<String>,
    pub endpoint: String,
    pub requested_model: String,
    /// 名称路由后的全局 Model ID；路由在转发前已完成，因此与 attempt 数无关。
    pub resolved_model: Option<String>,
    pub upstream_id: Option<String>,
    /// 产生终态那次尝试的出口：`Some` 为代理 ID，`None` 为直连。
    /// `attempt_count == 0` 的本地错误不携带出口，由 usage 层统一省略。
    pub egress_proxy_id: Option<String>,
    pub upstream_model: Option<String>,
    pub stream: bool,
    pub attempts: u32,
    pub status: Option<u16>,
    pub status_rewritten_from: Option<u16>,
    pub request_bytes: usize,
    pub response_bytes: u64,
    pub upstream_ttfb: Option<Duration>,
    pub upstream_duration: Option<Duration>,
    pub ttft: Option<Duration>,
    pub duration: Duration,
    pub usage: Option<UsageTokens>,
    pub outcome: Outcome,
    pub error_class: Option<ErrorClass>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
}

/// The observer should enqueue or otherwise record facts without blocking the response path.
pub type ForwardingObserver = std::sync::Arc<dyn Fn(&ForwardingFacts) + Send + Sync>;

pub(super) struct Observation {
    pub facts: ForwardingFacts,
    pub started: Instant,
    pub attempt_started: Option<Instant>,
    pub observer: Option<ForwardingObserver>,
    /// Removal on drop is the terminal hook for the live registry.
    pub live: Option<ActiveGuard>,
}

impl Observation {
    pub fn live_update(&self, update: impl FnOnce(&mut crate::live::ActiveRecord)) {
        if let Some(live) = &self.live {
            live.update(update);
        }
    }

    pub fn semantic(&mut self) {
        let ttft = *self
            .facts
            .ttft
            .get_or_insert_with(|| self.started.elapsed());
        let ttft_ms = ttft.as_millis() as u64;
        self.live_update(move |record| {
            record.phase = Phase::Responding;
            record.ttft_ms = Some(ttft_ms);
        });
    }

    pub fn upstream_finished(&mut self) {
        self.facts.upstream_duration = self.attempt_started.map(|t| t.elapsed());
    }

    pub fn fail(&mut self, class: ErrorClass) {
        self.facts.outcome = match class {
            ErrorClass::Aborted => Outcome::Aborted,
            ErrorClass::LocalValidationError => Outcome::LocalError,
            _ => Outcome::UpstreamError,
        };
        self.facts.error_class = Some(class);
        self.facts.error_code = self.facts.error_class.as_ref().map(|e| e.as_str().into());
        let error_class = self
            .facts
            .error_class
            .as_ref()
            .map(|e| e.as_str().to_owned());
        self.live_update(move |record| record.error_class = error_class);
        self.facts.error_message = Some(
            match self.facts.error_class.as_ref().unwrap() {
                ErrorClass::ConnectError => "upstream connection failed",
                ErrorClass::DnsError => "upstream DNS lookup failed",
                ErrorClass::TlsError => "upstream TLS handshake failed",
                ErrorClass::FirstByteTimeout => "upstream first byte timed out",
                ErrorClass::IdleTimeout => "upstream idle timeout",
                ErrorClass::UpstreamHttpError => "upstream returned an error status",
                ErrorClass::UpstreamStreamError => "upstream stream failed",
                ErrorClass::LocalValidationError => "request could not be processed",
                ErrorClass::ClientDisconnected => "client disconnected",
                ErrorClass::Aborted => "request aborted",
                ErrorClass::Unknown => "unknown forwarding error",
            }
            .into(),
        );
    }
}

impl Drop for Observation {
    fn drop(&mut self) {
        self.facts.duration = self.started.elapsed();
        if self.facts.status.is_none() && self.facts.outcome == Outcome::Success {
            self.facts.outcome = Outcome::ClientDisconnected;
            self.facts.error_class = Some(ErrorClass::ClientDisconnected);
            self.upstream_finished();
        }
        if let Some(observer) = &self.observer {
            observer(&self.facts);
        }
    }
}

pub(super) struct UpstreamBody {
    response: reqwest::Response,
    idle: Duration,
    deadline: Instant,
    last_chunk: Instant,
}

impl UpstreamBody {
    pub fn new(response: reqwest::Response, idle: Duration, deadline: Instant) -> Self {
        Self {
            response,
            idle,
            deadline,
            last_chunk: Instant::now(),
        }
    }

    pub async fn next(&mut self) -> Result<Option<Bytes>, Failure> {
        let idle_deadline = self.last_chunk + self.idle;
        let until = idle_deadline.min(self.deadline);
        let timed_out = || {
            if self.deadline <= idle_deadline {
                Failure::deadline()
            } else {
                Failure::transport(ErrorClass::IdleTimeout)
            }
        };
        if Instant::now() >= until {
            return Err(timed_out());
        }
        let chunk = timeout_at(until, self.response.chunk())
            .await
            .map_err(|_| timed_out())?
            .map_err(|_| Failure::transport(ErrorClass::ConnectError))?;
        self.last_chunk = Instant::now();
        Ok(chunk)
    }
}

pub(super) enum Gate {
    Ready(Box<Committed>),
    Failed(Failure),
}

pub(super) struct Committed {
    status: StatusCode,
    headers: HeaderMap,
    prefix: Option<Bytes>,
    tail: Option<Bytes>,
    body: Option<UpstreamBody>,
    scanner: Option<Scanner>,
    responses: bool,
}

impl Committed {
    pub fn into_response(self, observation: Observation) -> Response {
        let body_finished = self.body.is_none();
        let status = self.status;
        let headers = self.headers;
        let mut response = Response::new(observed_body(
            Body::from_stream(stream::unfold(
                (self.prefix, self.tail, self.body),
                |(prefix, tail, mut body)| async move {
                    if let Some(bytes) = prefix {
                        return Some((Ok(bytes), (None, tail, body)));
                    }
                    if let Some(bytes) = tail {
                        return Some((Ok(bytes), (None, None, body)));
                    }
                    match body.as_mut()?.next().await {
                        Ok(Some(bytes)) => Some((Ok(bytes), (None, None, body))),
                        Ok(None) => None,
                        Err(failure) => {
                            Some((Err(StreamFailure(failure.class)), (None, None, None)))
                        }
                    }
                },
            )),
            observation,
            self.scanner.map(|s| (s, self.responses)),
            body_finished,
        ));
        *response.status_mut() = status;
        *response.headers_mut() = headers;
        response
    }
}

#[derive(thiserror::Error)]
#[error("upstream response interrupted")]
struct StreamFailure(ErrorClass);

impl std::fmt::Debug for StreamFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("StreamFailure")
    }
}

struct ResponseObservation {
    observation: Observation,
    scanner: Option<(Scanner, bool)>,
    finished: bool,
    upstream_finished: bool,
}

impl Drop for ResponseObservation {
    fn drop(&mut self) {
        if !self.finished {
            self.observation.facts.outcome = Outcome::ClientDisconnected;
            self.observation.facts.error_class = Some(ErrorClass::ClientDisconnected);
        }
        if !self.upstream_finished {
            self.observation.upstream_finished();
        }
    }
}

fn observed_body(
    body: Body,
    observation: Observation,
    scanner: Option<(Scanner, bool)>,
    upstream_finished: bool,
) -> Body {
    let state = ResponseObservation {
        observation,
        scanner,
        finished: false,
        upstream_finished,
    };
    Body::from_stream(stream::unfold(
        (body.into_data_stream(), state),
        |(mut body, mut state)| async move {
            let result = body.next().await;
            match &result {
                Some(Ok(bytes)) => {
                    state.observation.facts.response_bytes += bytes.len() as u64;
                    let response_bytes = state.observation.facts.response_bytes;
                    state
                        .observation
                        .live_update(move |record| record.response_bytes = response_bytes);
                    if let Some((scanner, responses)) = &mut state.scanner {
                        let scan = scanner.scan(bytes, false, *responses);
                        if scan.semantic {
                            state.observation.semantic();
                        }
                        if scan.error {
                            state.observation.fail(ErrorClass::UpstreamStreamError);
                        }
                        state.observation.facts.usage = scanner.usage;
                    }
                }
                Some(Err(error)) => {
                    use std::error::Error;
                    let class = error
                        .source()
                        .and_then(|e| e.downcast_ref::<StreamFailure>())
                        .map_or(ErrorClass::Unknown, |e| e.0.clone());
                    state.observation.fail(class);
                    state.finished = true;
                }
                None => state.finished = true,
            }
            result.map(|chunk| (chunk, (body, state)))
        },
    ))
}

pub(super) fn observe_terminal(mut response: Response, observation: Observation) -> Response {
    let body = std::mem::replace(response.body_mut(), Body::empty());
    *response.body_mut() = observed_body(body, observation, None, true);
    response
}

pub(super) async fn gate(
    mut upstream: UpstreamResponse,
    observation: &mut Observation,
    limits: &Limits,
    scan_stream: bool,
    normalize_error: bool,
) -> Gate {
    let responses = observation.facts.endpoint == "/v1/responses";
    let mut scanner = scan_stream.then(Scanner::default);
    let limit = if scan_stream {
        (limits.precommit_buffer_bytes as usize).min(PRECOMMIT_LIMIT)
    } else {
        (limits.nonstream_inspect_bytes as usize).min(NONSTREAM_LIMIT)
    };
    let mut prefix = Vec::new();
    let mut tail = None;
    let finished = loop {
        let bytes = match upstream.body.next().await {
            Ok(Some(bytes)) => bytes,
            Ok(None) => break true,
            Err(error) => return Gate::Failed(error),
        };
        let available = limit - prefix.len();
        let within = bytes.len().min(available);
        if let Some(scanner) = scanner.as_mut() {
            let scan = scanner.scan(&bytes[..within], true, responses);
            if scan.semantic {
                observation.semantic();
            }
            if scan.error {
                if !scan.semantic && !scan.overflow {
                    return Gate::Failed(Failure::transport(ErrorClass::UpstreamStreamError));
                }
                observation.fail(ErrorClass::UpstreamStreamError);
            }
            observation.facts.usage = scanner.usage;
            if scan.semantic || scan.overflow || within == available {
                prefix.extend_from_slice(&bytes[..within]);
                tail = (within < bytes.len()).then(|| bytes.slice(within..));
                break false;
            }
        } else if within < bytes.len() {
            prefix.extend_from_slice(&bytes[..within]);
            tail = Some(bytes.slice(within..));
            break false;
        }
        prefix.extend_from_slice(&bytes);
    };

    if finished && scanner.is_none() {
        let value = serde_json::from_slice::<Value>(&prefix).ok();
        if normalize_error {
            let Some(normalized) = value.as_ref().and_then(normalize_openai_error) else {
                return Gate::Failed(Failure::fixed(
                    StatusCode::BAD_GATEWAY,
                    super::attempt::PROTOCOL_ERROR,
                ));
            };
            prefix = normalized;
            upstream.headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            );
        } else if let Some(value) = &value {
            if upstream.status == StatusCode::OK && transient_json_error(value) {
                return Gate::Failed(Failure::transport(ErrorClass::UpstreamHttpError));
            }
            observation.facts.usage = UsageTokens::from_json(&value["usage"]);
        }
    } else if normalize_error {
        return Gate::Failed(Failure::fixed(
            StatusCode::BAD_GATEWAY,
            super::attempt::PROTOCOL_ERROR,
        ));
    }

    if finished {
        observation.upstream_finished();
    }
    Gate::Ready(Box::new(Committed {
        status: upstream.status,
        headers: response_headers(&upstream.headers),
        prefix: (!prefix.is_empty()).then(|| Bytes::from(prefix)),
        tail,
        body: (!finished).then_some(upstream.body),
        scanner,
        responses,
    }))
}

fn normalize_openai_error(value: &Value) -> Option<Vec<u8>> {
    let error = value.get("error")?.as_object()?;
    serde_json::to_vec(&serde_json::json!({
        "error": {
            "message": error.get("message")?.as_str()?,
            "type": error.get("type")?.as_str()?,
            "param": error.get("param").cloned().unwrap_or(Value::Null),
            "code": error.get("code").cloned().unwrap_or(Value::Null),
        }
    }))
    .ok()
}

fn transient_json_error(value: &Value) -> bool {
    value["error"].is_object()
        && ["code", "type"].into_iter().any(|key| {
            matches!(
                value["error"][key].as_str(),
                Some("server_error" | "rate_limit_exceeded" | "overloaded")
            )
        })
}

pub(super) fn response_headers(incoming: &HeaderMap) -> HeaderMap {
    let connection = incoming.get_all(header::CONNECTION);
    incoming
        .iter()
        .filter(|(name, _)| {
            let name = name.as_str();
            !matches!(
                name,
                "connection"
                    | "keep-alive"
                    | "te"
                    | "trailer"
                    | "transfer-encoding"
                    | "upgrade"
                    | "content-length"
                    | "set-cookie"
                    | "server"
                    | "location"
                    | "x-request-id"
                    | "content-encoding"
            ) && !name.starts_with("proxy-")
                && !name.starts_with("x-token-ne-")
                && !connection
                    .iter()
                    .filter_map(|value| value.to_str().ok())
                    .flat_map(|value| value.split(','))
                    .any(|token| token.trim().eq_ignore_ascii_case(name))
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::UsageTokens;
    use serde_json::json;

    #[test]
    fn anthropic_counters_become_inclusive_input() {
        let tokens = UsageTokens::from_json(&json!({
            "input_tokens": 1000,
            "cache_creation_input_tokens": 200,
            "cache_read_input_tokens": 300,
            "output_tokens": 50
        }))
        .unwrap();
        assert_eq!(tokens.input, Some(1500));
        assert_eq!(tokens.cached_input, Some(300));
        assert_eq!(tokens.cache_write, Some(200));
        assert_eq!(tokens.output, Some(50));
        assert_eq!(tokens.total, Some(1550));
        // 1500 input - 300 cached - 200 write; 50 output - 0 reasoning.
        assert_eq!(tokens.text_input, Some(1000));
        assert_eq!(tokens.text_output, Some(50));
    }

    #[test]
    fn openai_details_stay_inclusive() {
        let tokens = UsageTokens::from_json(&json!({
            "prompt_tokens": 1000,
            "prompt_tokens_details": {"cached_tokens": 200},
            "completion_tokens": 50,
            "total_tokens": 1050
        }))
        .unwrap();
        assert_eq!(tokens.input, Some(1000));
        assert_eq!(tokens.cached_input, Some(200));
        assert_eq!(tokens.total, Some(1050));
        assert_eq!(tokens.text_input, Some(800));
        assert_eq!(tokens.text_output, Some(50));
    }

    #[test]
    fn details_above_the_total_leave_the_text_dimension_unknown() {
        // Anthropic-shaped counters reported outside the total are the shape
        // that used to make the subtraction go negative.
        let tokens = UsageTokens::from_json(&json!({
            "prompt_tokens": 100,
            "prompt_tokens_details": {"cached_tokens": 900},
            "completion_tokens": 10,
            "total_tokens": 110
        }))
        .unwrap();
        assert_eq!(tokens.input, Some(100));
        assert_eq!(tokens.text_input, None);
        assert_eq!(tokens.text_output, Some(10));
    }
}
