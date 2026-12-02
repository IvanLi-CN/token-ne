use super::{
    attempt::{Failure, UpstreamResponse},
    conversion::{self, Direction, StreamConverter},
    sse::{Mode, PRECOMMIT_LIMIT, Scanner},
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
    /// 图像输入（不含缓存图像输入）。
    pub image_input: Option<u64>,
    /// 图像输出；流式 `ImagesUsage` 的顶层 `output_tokens` 就是它。
    pub image_output: Option<u64>,
    /// 缓存图像输入；provider 不报告该分区时保持 null。
    pub cached_image_input: Option<u64>,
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

/// 图像输入维度不包含缓存图像；provider 的明细超出自身总量时保持未知。
fn exclusive(total: Option<u64>, cached: Option<u64>) -> Option<u64> {
    total.and_then(|total| total.checked_sub(cached.unwrap_or(0)))
}

impl UsageTokens {
    pub(super) fn from_json(usage: &Value) -> Option<Self> {
        // Anthropic reports input_tokens without the cache read/write counters,
        // while OpenAI-compatible totals include their cached/audio details.
        // Normalize the Anthropic shape into the inclusive shape the control
        // plane's subset arithmetic expects; otherwise a 1000-token prompt with
        // 200 cache-write tokens is billed as 800 input + 200 write.
        // Anthropic 的 input_tokens 不含缓存计数且没有 total_tokens；OpenAI 的
        // chat/responses/images usage 都带 total_tokens，input_tokens 本身已是
        // 包含缓存的完整输入，不能再加一次缓存计数。
        let anthropic = usage.get("input_tokens").is_some() && usage.get("total_tokens").is_none();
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
        // 图像维度只取 provider 显式报告的分区；没有任何图像明细时保持 null。
        let cached_image_input =
            usage["input_tokens_details"]["cached_tokens_details"]["cached_image_tokens"]
                .as_u64()
                .or_else(|| usage["input_tokens_details"]["cached_image_tokens"].as_u64())
                .or_else(|| usage["prompt_tokens_details"]["cached_image_tokens"].as_u64())
                .or_else(|| usage["cached_tokens_details"]["cached_image_tokens"].as_u64());
        let image_input_total = usage["input_tokens_details"]["image_tokens"]
            .as_u64()
            .or_else(|| usage["prompt_tokens_details"]["image_tokens"].as_u64());
        let image_input = exclusive(image_input_total, cached_image_input);
        let image_output = usage["output_tokens_details"]["image_tokens"]
            .as_u64()
            .or_else(|| usage["completion_tokens_details"]["image_tokens"].as_u64());
        // text_tokens 是包含缓存文本的文本总数；缓存文本与缓存图像都要从
        // 输入费率维度扣除。部分 ImagesUsage 只在 cached_tokens_details 里
        // 报告缓存图像而没有 cached_tokens，此时用它作为缓存总量。
        let cached_total = cached_input.or(cached_image_input);
        let cached_text =
            cached_total.map(|total| total.saturating_sub(cached_image_input.unwrap_or(0)));
        let text_input = usage["input_tokens_details"]["text_tokens"]
            .as_u64()
            .and_then(|text| text.checked_sub(cached_text.unwrap_or(0)))
            .or_else(|| {
                text_part(
                    input,
                    &[cached_total, cache_write, audio_input, image_input],
                )
            });
        let text_output = usage["output_tokens_details"]["text_tokens"]
            .as_u64()
            .or_else(|| text_part(output, &[audio_output, reasoning, image_output]));
        let tokens = Self {
            text_input,
            text_output,
            input,
            cached_input,
            output,
            cache_write,
            audio_input,
            audio_output,
            reasoning,
            total,
            image_input,
            image_output,
            cached_image_input,
        };
        (tokens != Self::default()).then_some(tokens)
    }

    /// Images API 的 usage：顶层 `output_tokens` 是图像输出。
    /// `output_tokens_details` 缺失时文本输出为 0，不从总量里相减。
    pub(super) fn from_image_usage(usage: &Value) -> Option<Self> {
        let mut tokens = Self::from_json(usage)?;
        let has_details = usage.get("output_tokens_details").is_some_and(|details| {
            details.is_object()
                && (details.get("text_tokens").is_some() || details.get("image_tokens").is_some())
        });
        if !has_details && let Some(output) = tokens.output {
            tokens.image_output = Some(output);
            tokens.text_output = Some(0);
        }
        Some(tokens)
    }

    /// Responses 图像工具明细：只覆盖图像维度，不借用基础模型的 token。
    fn merge_image_tool(&mut self, tool: &Value) {
        fn add(left: Option<u64>, right: Option<u64>) -> Option<u64> {
            match (left, right) {
                (Some(left), Some(right)) => left.checked_add(right),
                (None, right) => right,
                (left, None) => left,
            }
        }
        let cached = tool["cached_tokens_details"]["cached_image_tokens"]
            .as_u64()
            .or_else(|| tool["input_tokens_details"]["cached_image_tokens"].as_u64())
            .or_else(|| tool["cached_image_tokens"].as_u64());
        if let Some(cached) = cached {
            self.cached_image_input = add(self.cached_image_input, Some(cached));
        }
        let image_input = tool["input_tokens_details"]["image_tokens"]
            .as_u64()
            .or_else(|| tool["image_tokens"].as_u64());
        if let Some(image_input) = image_input {
            self.image_input = add(self.image_input, exclusive(Some(image_input), cached));
        }
        // Tool usage is separate from the base model usage. Its text partition
        // still bills at text rates, so merge it instead of dropping it.
        let text_input = tool["input_tokens_details"]["text_tokens"].as_u64();
        let text_output = tool["output_tokens_details"]["text_tokens"].as_u64();
        let cached_text = tool["cached_tokens_details"]["cached_text_tokens"]
            .as_u64()
            .or_else(|| tool["input_tokens_details"]["cached_text_tokens"].as_u64());
        self.text_input = add(self.text_input, text_input);
        self.text_output = add(self.text_output, text_output);
        self.cached_input = add(self.cached_input, cached_text);
        self.input = add(self.input, tool["input_tokens"].as_u64());
        self.output = add(self.output, tool["output_tokens"].as_u64());
        self.total = add(self.total, tool["total_tokens"].as_u64());
        let has_details = tool.get("output_tokens_details").is_some_and(|details| {
            details.is_object()
                && (details.get("text_tokens").is_some() || details.get("image_tokens").is_some())
        });
        if has_details {
            if let Some(image) = tool["output_tokens_details"]["image_tokens"].as_u64() {
                self.image_output = add(self.image_output, Some(image));
            }
        } else if let Some(output) = tool["output_tokens"].as_u64() {
            self.image_output = add(self.image_output, Some(output));
        }
    }
}

/// Responses 的 `response.completed` 带基础 usage，图像工具明细在 `tool_usage.image_gen`。
/// 缺少 `tool_usage` 时图像维度保持 null，不能复用基础模型 token。
pub(super) fn response_usage(value: &Value) -> Option<UsageTokens> {
    let response = value.get("response").unwrap_or(value);
    let mut usage = UsageTokens::from_json(&response["usage"]);
    if let Some(tool) = response
        .get("tool_usage")
        .and_then(|tool| tool.get("image_gen"))
    {
        let mut merged = usage.take().unwrap_or_default();
        merged.merge_image_tool(tool);
        usage = (merged != UsageTokens::default()).then_some(merged);
    }
    usage
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Success,
    LocalError,
    UpstreamError,
    ClientDisconnected,
    Aborted,
}

/// 请求端点类别：决定 SSE 扫描模式、检查上限和 usage 解析方式。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Kind {
    Chat,
    Responses,
    Embeddings,
    Images,
}

impl Kind {
    pub(super) fn of(path: &str) -> Self {
        match path {
            "/v1/responses" => Self::Responses,
            "/v1/embeddings" => Self::Embeddings,
            "/v1/images/generations" | "/v1/images/edits" => Self::Images,
            _ => Self::Chat,
        }
    }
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
    /// Conversation affinity context captured before the first attempt. These
    /// fields are absent when the feature is off or the request has no key.
    pub affinity_epoch: Option<u64>,
    pub affinity_generation: Option<u64>,
    pub affinity_source: Option<crate::affinity::Source>,
    /// Target of the first attempt; a later successful upstream switch keeps
    /// this value so the control plane can distinguish failover from a bind.
    pub affinity_upstream_id: Option<String>,
    pub attempt_ttfb: Option<Duration>,
    pub attempt_duration: Option<Duration>,
    pub ttft: Option<Duration>,
    pub duration: Duration,
    pub usage: Option<UsageTokens>,
    /// 本次请求使用的转换器；未转换时为 `None`。
    pub conversion: Option<String>,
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

    pub fn attempt_finished(&mut self) {
        self.facts.attempt_duration = self.attempt_started.map(|t| t.elapsed());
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
            self.attempt_finished();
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
    transform: Option<StreamConverter>,
}

impl Committed {
    pub fn into_response(self, observation: Observation) -> Response {
        let Committed {
            status,
            headers,
            prefix,
            tail,
            body,
            scanner,
            transform,
        } = self;
        let body = match transform {
            Some(transform) => converted_body(prefix, tail, body, scanner, transform, observation),
            None => {
                let body_finished = body.is_none();
                observed_body(
                    Body::from_stream(stream::unfold(
                        (prefix, tail, body),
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
                    scanner,
                    body_finished,
                )
            }
        };
        let mut response = Response::new(body);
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
    scanner: Option<Scanner>,
    finished: bool,
    attempt_finished: bool,
}

impl Drop for ResponseObservation {
    fn drop(&mut self) {
        // A client closing at the end of the stream is a normal completion: the
        // terminal event already proves the upstream sent the whole answer, and
        // only framing (`[DONE]`) or the connection teardown is left. Only a
        // close before that event is a disconnect; a stream that already failed
        // keeps the pre-existing disconnect rewrite.
        let completed = self
            .scanner
            .as_ref()
            .is_some_and(|scanner| scanner.terminal)
            && self.observation.facts.outcome == Outcome::Success;
        if !self.finished && !completed {
            self.observation.facts.outcome = Outcome::ClientDisconnected;
            self.observation.facts.error_class = Some(ErrorClass::ClientDisconnected);
        }
        if !self.attempt_finished {
            self.observation.attempt_finished();
        }
    }
}

fn observed_body(
    body: Body,
    observation: Observation,
    scanner: Option<Scanner>,
    attempt_finished: bool,
) -> Body {
    let state = ResponseObservation {
        observation,
        scanner,
        finished: false,
        attempt_finished,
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
                    if let Some(scanner) = &mut state.scanner {
                        let scan = scanner.scan(bytes, false);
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

struct ConvertedState {
    prefix: Option<Bytes>,
    tail: Option<Bytes>,
    body: Option<UpstreamBody>,
    scanner: Option<Scanner>,
    transform: StreamConverter,
    observation: Option<Observation>,
    finished: bool,
    attempt_finished: bool,
    failed: bool,
}

impl ConvertedState {
    fn scan(&mut self, bytes: &Bytes) -> Option<Bytes> {
        if let Some(scanner) = &mut self.scanner {
            let scan = scanner.scan(bytes, false);
            if let Some(observation) = &mut self.observation {
                if scan.semantic {
                    observation.semantic();
                }
                if scan.error {
                    observation.fail(ErrorClass::UpstreamStreamError);
                }
                observation.facts.usage = scanner.usage;
            }
        }
        match self.transform.feed(bytes) {
            Ok(out) => {
                if let Some(observation) = &mut self.observation {
                    observation.facts.response_bytes += out.len() as u64;
                    let count = observation.facts.response_bytes;
                    observation.live_update(move |record| record.response_bytes = count);
                }
                (!out.is_empty()).then(|| Bytes::from(out))
            }
            Err(_) => {
                if let Some(observation) = &mut self.observation {
                    observation.fail(ErrorClass::UpstreamStreamError);
                }
                self.failed = true;
                let out = self.transform.failure();
                (!out.is_empty()).then(|| Bytes::from(out))
            }
        }
    }

    fn finish(&mut self) -> Option<Bytes> {
        self.finished = true;
        if !self.attempt_finished {
            self.attempt_finished = true;
            if let Some(observation) = &mut self.observation {
                observation.attempt_finished();
            }
        }
        match self.transform.finish() {
            Ok(out) => (!out.is_empty()).then(|| Bytes::from(out)),
            Err(_) => {
                if let Some(observation) = &mut self.observation {
                    observation.fail(ErrorClass::UpstreamStreamError);
                }
                let out = self.transform.failure();
                (!out.is_empty()).then(|| Bytes::from(out))
            }
        }
    }
}

impl Drop for ConvertedState {
    fn drop(&mut self) {
        if let Some(observation) = &mut self.observation {
            if !self.finished {
                observation.facts.outcome = Outcome::ClientDisconnected;
                observation.facts.error_class = Some(ErrorClass::ClientDisconnected);
            }
            if !self.attempt_finished {
                observation.attempt_finished();
            }
        }
    }
}

fn converted_body(
    prefix: Option<Bytes>,
    tail: Option<Bytes>,
    body: Option<UpstreamBody>,
    scanner: Option<Scanner>,
    transform: StreamConverter,
    observation: Observation,
) -> Body {
    let state = ConvertedState {
        prefix,
        tail,
        body,
        scanner,
        transform,
        observation: Some(observation),
        finished: false,
        attempt_finished: false,
        failed: false,
    };
    Body::from_stream(stream::unfold(state, |mut state| async move {
        loop {
            if let Some(bytes) = state.prefix.take() {
                return Some((Ok(bytes), state));
            }
            if let Some(bytes) = state.tail.take() {
                if let Some(out) = state.scan(&bytes) {
                    return Some((Ok(out), state));
                }
                continue;
            }
            if state.finished {
                return None;
            }
            if state.failed {
                state.finished = true;
                return Some((Err(StreamFailure(ErrorClass::UpstreamStreamError)), state));
            }
            let next = match state.body.as_mut() {
                Some(body) => Some(body.next().await),
                None => None,
            };
            match next {
                Some(Ok(Some(bytes))) => {
                    if let Some(out) = state.scan(&bytes) {
                        return Some((Ok(out), state));
                    }
                }
                Some(Ok(None)) => {
                    state.body = None;
                    if let Some(out) = state.finish() {
                        return Some((Ok(out), state));
                    }
                }
                Some(Err(failure)) => {
                    if let Some(observation) = &mut state.observation {
                        observation.fail(failure.class.clone());
                    }
                    state.finished = true;
                    return Some((Err(StreamFailure(failure.class)), state));
                }
                None => {
                    if let Some(out) = state.finish() {
                        return Some((Ok(out), state));
                    }
                }
            }
        }
    }))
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
    kind: Kind,
    conversion: Option<Direction>,
) -> Gate {
    let mode = match kind {
        Kind::Responses => Mode::Responses,
        Kind::Images => Mode::Images,
        Kind::Chat | Kind::Embeddings => Mode::Chat,
    };
    // 生图响应的 base64/事件体远超通用上限：流式用图像事件上限，非流式用生图检查上限。
    let limit = match (scan_stream, kind) {
        (true, Kind::Images) => limits.image_sse_event_bytes as usize,
        (true, _) => (limits.precommit_buffer_bytes as usize).min(PRECOMMIT_LIMIT),
        (false, Kind::Images) => limits.image_nonstream_inspect_bytes as usize,
        (false, _) => (limits.nonstream_inspect_bytes as usize).min(NONSTREAM_LIMIT),
    };
    if let Some(direction) = conversion.filter(|_| upstream.status.is_success())
        && !scan_stream
    {
        let body_limit = limits.max_request_body_bytes as usize;
        let mut body = Vec::new();
        loop {
            match upstream.body.next().await {
                Ok(Some(bytes)) => {
                    if body.len() + bytes.len() > body_limit {
                        return Gate::Failed(Failure::fixed(
                            StatusCode::BAD_GATEWAY,
                            super::attempt::PROTOCOL_ERROR,
                        ));
                    }
                    body.extend_from_slice(&bytes);
                }
                Ok(None) => break,
                Err(error) => return Gate::Failed(error),
            }
        }
        let Ok(value) = serde_json::from_slice::<Value>(&body) else {
            return Gate::Failed(Failure::fixed(
                StatusCode::BAD_GATEWAY,
                super::attempt::PROTOCOL_ERROR,
            ));
        };
        observation.facts.usage = match kind {
            Kind::Responses => response_usage(&value),
            Kind::Chat => UsageTokens::from_json(&value["usage"]),
            Kind::Embeddings | Kind::Images => None,
        };
        let Ok(converted) = conversion::response(&value, direction.response()) else {
            return Gate::Failed(Failure::fixed(
                StatusCode::BAD_GATEWAY,
                super::attempt::PROTOCOL_ERROR,
            ));
        };
        let Ok(bytes) = serde_json::to_vec(&converted) else {
            return Gate::Failed(Failure::fixed(
                StatusCode::BAD_GATEWAY,
                super::attempt::PROTOCOL_ERROR,
            ));
        };
        let mut headers = response_headers(&upstream.headers);
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        observation.attempt_finished();
        return Gate::Ready(Box::new(Committed {
            status: upstream.status,
            headers,
            prefix: Some(Bytes::from(bytes)),
            tail: None,
            body: None,
            scanner: None,
            transform: None,
        }));
    }
    let mut scanner = scan_stream.then(|| Scanner::new_with_limit(mode, limit));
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
            let scan = scanner.scan(&bytes[..within], true);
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
            observation.facts.usage = match kind {
                Kind::Images => UsageTokens::from_image_usage(&value["usage"]),
                Kind::Responses => response_usage(value),
                Kind::Chat | Kind::Embeddings => UsageTokens::from_json(&value["usage"]),
            };
        }
    } else if normalize_error {
        return Gate::Failed(Failure::fixed(
            StatusCode::BAD_GATEWAY,
            super::attempt::PROTOCOL_ERROR,
        ));
    }

    if finished {
        observation.attempt_finished();
    }
    let mut headers = response_headers(&upstream.headers);
    let mut transform = None;
    if let Some(direction) = conversion.filter(|_| upstream.status.is_success()) {
        let mut converter = StreamConverter::new(direction.response());
        match converter.feed(&prefix) {
            Ok(converted) => prefix = converted,
            Err(_) => {
                return Gate::Failed(Failure::fixed(
                    StatusCode::BAD_GATEWAY,
                    super::attempt::PROTOCOL_ERROR,
                ));
            }
        }
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/event-stream"),
        );
        transform = Some(converter);
    }
    Gate::Ready(Box::new(Committed {
        status: upstream.status,
        headers,
        prefix: (!prefix.is_empty()).then(|| Bytes::from(prefix)),
        tail,
        body: (!finished).then_some(upstream.body),
        scanner,
        transform,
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
    use super::{
        ForwardingFacts, ForwardingObserver, Observation, Outcome, UsageTokens, observed_body,
        response_usage,
    };
    use crate::proxy::sse::{Mode, Scanner};
    use axum::body::{Body, Bytes};
    use futures_util::{StreamExt, stream};
    use serde_json::json;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::time::Instant;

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

    #[test]
    fn streaming_images_usage_maps_top_level_output_to_image_output() {
        // 流式 ImagesUsage 没有 output_tokens_details：顶层 output_tokens 是图像输出。
        let tokens = UsageTokens::from_image_usage(&json!({
            "input_tokens": 100,
            "input_tokens_details": {"text_tokens": 40, "image_tokens": 60},
            "output_tokens": 500,
            "total_tokens": 600
        }))
        .unwrap();
        assert_eq!(tokens.text_input, Some(40));
        assert_eq!(tokens.image_input, Some(60));
        assert_eq!(tokens.image_output, Some(500));
        assert_eq!(tokens.text_output, Some(0));
    }

    #[test]
    fn non_stream_image_usage_prefers_explicit_output_partition() {
        let tokens = UsageTokens::from_image_usage(&json!({
            "input_tokens": 100,
            "input_tokens_details": {"text_tokens": 40, "image_tokens": 60},
            "output_tokens": 500,
            "output_tokens_details": {"text_tokens": 0, "image_tokens": 500},
            "total_tokens": 600
        }))
        .unwrap();
        assert_eq!(tokens.image_output, Some(500));
        assert_eq!(tokens.text_output, Some(0));
        assert_eq!(tokens.image_input, Some(60));
    }

    #[test]
    fn cached_image_input_is_stored_separately_and_excluded_from_image_input() {
        let tokens = UsageTokens::from_json(&json!({
            "input_tokens": 100,
            "input_tokens_details": {
                "image_tokens": 60,
                "cached_tokens": 20,
                "cached_tokens_details": {"cached_image_tokens": 10}
            },
            "output_tokens": 5,
            "total_tokens": 105
        }))
        .unwrap();
        assert_eq!(tokens.cached_image_input, Some(10));
        assert_eq!(tokens.image_input, Some(50));
        // 100 - 缓存 20 - 非缓存图像 50；文本输入不含任何图像 token。
        assert_eq!(tokens.text_input, Some(30));
        assert_eq!(tokens.text_output, Some(5));
    }

    #[test]
    fn responses_tool_usage_is_merged_without_reusing_base_counts() {
        let tokens = response_usage(&json!({
            "type": "response.completed",
            "response": {
                "usage": {"input_tokens": 100, "output_tokens": 20, "total_tokens": 120},
                "tool_usage": {"image_gen": {
                    "input_tokens": 80,
                    "input_tokens_details": {"image_tokens": 80},
                    "output_tokens": 300,
                    "cached_tokens_details": {"cached_image_tokens": 16}
                }}
            }
        }))
        .unwrap();
        // Tool usage is separate from base usage: 100 base + 80 tool input.
        assert_eq!(tokens.input, Some(180));
        assert_eq!(tokens.text_output, Some(20));
        assert_eq!(tokens.image_input, Some(64));
        assert_eq!(tokens.cached_image_input, Some(16));
        assert_eq!(tokens.image_output, Some(300));
    }

    #[test]
    fn responses_tool_image_dimensions_accumulate_with_base_usage() {
        let tokens = response_usage(&json!({
            "type": "response.completed",
            "response": {
                "usage": {
                    "input_tokens": 100,
                    "input_tokens_details": {
                        "text_tokens": 40,
                        "image_tokens": 60,
                        "cached_tokens": 20,
                        "cached_tokens_details": {"cached_image_tokens": 10}
                    },
                    "output_tokens": 50,
                    "output_tokens_details": {"text_tokens": 5, "image_tokens": 45},
                    "total_tokens": 150
                },
                "tool_usage": {"image_gen": {
                    "input_tokens": 80,
                    "input_tokens_details": {"image_tokens": 80},
                    "output_tokens": 300,
                    "cached_tokens_details": {"cached_image_tokens": 16}
                }}
            }
        }))
        .unwrap();
        assert_eq!(tokens.image_input, Some(114));
        assert_eq!(tokens.cached_image_input, Some(26));
        assert_eq!(tokens.image_output, Some(345));
        assert_eq!(tokens.text_input, Some(30));
        assert_eq!(tokens.text_output, Some(5));
        assert_eq!(tokens.input, Some(180));
        assert_eq!(tokens.output, Some(350));
    }

    #[test]
    fn cached_image_without_a_cached_total_is_excluded_from_text_input() {
        let tokens = UsageTokens::from_json(&json!({
            "input_tokens": 100,
            "input_tokens_details": {"image_tokens": 60},
            "cached_tokens_details": {"cached_image_tokens": 10},
            "output_tokens": 5,
            "total_tokens": 105
        }))
        .unwrap();
        assert_eq!(tokens.cached_image_input, Some(10));
        assert_eq!(tokens.image_input, Some(50));
        assert_eq!(tokens.text_input, Some(40));
        assert_eq!(tokens.text_output, Some(5));
    }

    #[test]
    fn omitted_tool_usage_leaves_image_dimensions_null() {
        let tokens = response_usage(&json!({
            "type": "response.completed",
            "response": {"usage": {"input_tokens": 100, "output_tokens": 20}}
        }))
        .unwrap();
        assert_eq!(tokens.image_input, None);
        assert_eq!(tokens.image_output, None);
        assert_eq!(tokens.cached_image_input, None);
        assert_eq!(tokens.text_output, Some(20));
    }

    fn test_facts() -> ForwardingFacts {
        ForwardingFacts {
            request_id: "req".into(),
            downstream_key_id: "key".into(),
            prompt_cache_key: None,
            endpoint: "/v1/chat/completions".into(),
            requested_model: "gpt-5".into(),
            resolved_model: Some("gpt-5".into()),
            upstream_id: Some("upstream".into()),
            egress_proxy_id: None,
            upstream_model: Some("gpt-5".into()),
            stream: true,
            attempts: 1,
            status: Some(200),
            status_rewritten_from: None,
            request_bytes: 0,
            response_bytes: 0,
            affinity_epoch: None,
            affinity_generation: None,
            affinity_source: None,
            affinity_upstream_id: None,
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
        }
    }

    type Seen = Arc<Mutex<Option<(Outcome, Option<u64>)>>>;

    fn capture(seen: &Seen) -> ForwardingObserver {
        let seen = seen.clone();
        Arc::new(move |facts: &ForwardingFacts| {
            *seen.lock().expect("observer lock") =
                Some((facts.outcome, facts.usage.and_then(|usage| usage.total)));
        })
    }

    fn observation(seen: &Seen) -> Observation {
        Observation {
            facts: test_facts(),
            started: Instant::now(),
            attempt_started: None,
            observer: Some(capture(seen)),
            live: None,
        }
    }

    /// Reads every chunk the mock upstream sends (the body itself never ends)
    /// and then drops the response, like a client closing after that last chunk.
    async fn close_after_chunks_with(
        mode: Mode,
        chunks: &'static [&'static [u8]],
    ) -> (Outcome, Option<u64>) {
        let seen: Seen = Arc::new(Mutex::new(None));
        let upstream = Body::from_stream(
            stream::iter(
                chunks
                    .iter()
                    .map(|chunk| Ok::<Bytes, std::io::Error>(Bytes::from_static(chunk))),
            )
            .chain(stream::pending()),
        );
        let mut data = observed_body(
            upstream,
            observation(&seen),
            Some(Scanner::new(mode)),
            false,
        )
        .into_data_stream();
        for _ in 0..chunks.len() {
            let frame = data.next().await.expect("chunk").expect("body item");
            assert!(!frame.is_empty());
        }
        drop(data);
        seen.lock().expect("observer lock").expect("observer ran")
    }

    async fn close_after_chunks(chunks: &'static [&'static [u8]]) -> (Outcome, Option<u64>) {
        close_after_chunks_with(Mode::Chat, chunks).await
    }

    #[tokio::test]
    async fn client_close_after_terminal_event_is_a_completed_request() {
        // Real OpenAI stream shape: the final choice delta, then a separate
        // usage chunk with an empty `choices` array, then `[DONE]`.
        let (outcome, total) = close_after_chunks(&[
            b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"},\"finish_reason\":\"stop\"}],\"usage\":null}\n\n",
            b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":2,\"completion_tokens\":1,\"total_tokens\":3}}\n\n",
            b"data: [DONE]\n\n",
        ])
        .await;
        assert_eq!(outcome, Outcome::Success);
        assert_eq!(total, Some(3));
    }

    #[tokio::test]
    async fn client_close_after_done_without_usage_is_a_completed_request() {
        // Upstreams that do not report usage still end the stream with `[DONE]`.
        let (outcome, total) = close_after_chunks(&[
            b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"},\"finish_reason\":\"stop\"}]}\n\n",
            b"data: [DONE]\n\n",
        ])
        .await;
        assert_eq!(outcome, Outcome::Success);
        assert_eq!(total, None);
    }

    #[tokio::test]
    async fn client_close_before_terminal_event_stays_a_disconnect() {
        let (outcome, total) =
            close_after_chunks(&[b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n"])
                .await;
        assert_eq!(outcome, Outcome::ClientDisconnected);
        assert_eq!(total, None);
    }

    #[tokio::test]
    async fn one_finished_choice_does_not_end_a_multi_choice_stream() {
        // `n > 1`: choice 0 finished while choice 1 is still streaming and no
        // final usage chunk has arrived, so a close here is partial delivery.
        let (outcome, _) = close_after_chunks(&[
            b"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"a\"},\"finish_reason\":null},{\"index\":1,\"delta\":{\"content\":\"b\"},\"finish_reason\":null}]}\n\n",
            b"data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"},{\"index\":1,\"delta\":{\"content\":\"c\"},\"finish_reason\":null}]}\n\n",
        ])
        .await;
        assert_eq!(outcome, Outcome::ClientDisconnected);
    }

    #[tokio::test]
    async fn client_close_after_responses_completed_is_a_completed_request() {
        let (outcome, total) = close_after_chunks_with(
            Mode::Responses,
            &[
                b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\n",
                b"data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":2,\"output_tokens\":1,\"total_tokens\":3}}}\n\n",
            ],
        )
        .await;
        assert_eq!(outcome, Outcome::Success);
        assert_eq!(total, Some(3));
    }

    #[tokio::test]
    async fn terminal_scanned_before_commit_survives_into_the_body_reader() {
        let seen: Seen = Arc::new(Mutex::new(None));
        let mut scanner = Scanner::new(Mode::Chat);
        scanner.scan(
            b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":2,\"completion_tokens\":1,\"total_tokens\":3}}\n\n",
            true,
        );
        assert!(scanner.terminal);
        let body = Body::from_stream(stream::pending::<Result<Bytes, std::io::Error>>());
        drop(observed_body(body, observation(&seen), Some(scanner), true));
        let (outcome, _) = seen.lock().expect("observer lock").expect("observer ran");
        assert_eq!(outcome, Outcome::Success);
    }
}
