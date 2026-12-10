use super::usage::UsageTokens;
use crate::config::ErrorClass;
use crate::live::{ActiveGuard, Phase};
use crate::proxy::usage::AttemptFact;
use std::time::Duration;
use tokio::time::Instant;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Success,
    LocalError,
    UpstreamError,
    ClientDisconnected,
    Aborted,
}

/// Structured error object returned by the upstream. It is deliberately
/// separate from the gateway error class: the gateway class says how the
/// forwarding attempt failed, while this detail says what the upstream
/// reported. No body or headers are retained.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct UpstreamErrorDetail {
    pub code: Option<String>,
    pub kind: Option<String>,
    pub message: Option<String>,
}

/// 请求端点类别：决定 SSE 扫描模式、检查上限和 usage 解析方式。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::proxy) enum Kind {
    Chat,
    Responses,
    Embeddings,
    Images,
}

impl Kind {
    pub(in crate::proxy) fn of(path: &str) -> Self {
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
    /// Reasoning effort the client requested; null when omitted or for cores
    /// that never recorded it.
    pub reasoning_effort: Option<String>,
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
    /// Every attempt in order; the terminal one is marked at assembly time.
    pub attempt_log: Vec<AttemptFact>,
    /// Candidate set recorded before the first attempt.
    pub route_trace: Option<crate::proxy::usage::RouteSnapshot>,
    pub status: Option<u16>,
    pub status_rewritten_from: Option<u16>,
    /// Code emitted by the status rewrite rule; absent for pass-through and
    /// for fixed local mappings, which keep their own gateway code.
    pub rewritten_code: Option<String>,
    pub request_bytes: usize,
    pub request_bytes_decoded: Option<u64>,
    pub request_bytes_upstream: Option<u64>,
    pub request_content_encoding_downstream: Option<String>,
    pub request_content_encoding_upstream: Option<String>,
    pub request_compression_algorithm: Option<String>,
    pub request_compression_mode: Option<String>,
    pub request_compression_level: Option<String>,
    pub request_body_rewritten: Option<bool>,
    pub response_bytes: u64,
    /// Conversation affinity context captured before the first attempt. These
    /// fields are absent when the feature is off or the request has no key.
    pub affinity_epoch: Option<u64>,
    pub affinity_generation: Option<u64>,
    pub affinity_source: Option<crate::affinity::Source>,
    /// Target of the first attempt; a later successful upstream switch keeps
    /// this value so the control plane can distinguish failover from a bind.
    pub affinity_upstream_id: Option<String>,
    pub response_bytes_upstream: Option<u64>,
    pub response_bytes_decoded: Option<u64>,
    pub response_content_encoding_upstream: Option<String>,
    pub response_content_encoding_downstream: Option<String>,
    pub response_compression_mode: Option<String>,
    pub attempt_ttfb: Option<Duration>,
    pub attempt_duration: Option<Duration>,
    pub ttft: Option<Duration>,
    pub duration: Duration,
    pub usage: Option<UsageTokens>,
    /// 本次尝试向上游请求了 `stream_options.include_usage`；成功流式响应
    /// 缺少 usage 时据此判定上游软错误。
    pub usage_expected: bool,
    /// 至少扫描到一个 SSE `data:` 事件；用于区分 SSE 与普通 JSON 响应。
    pub stream_events_seen: bool,
    /// 本次请求使用的转换器；未转换时为 `None`。
    pub conversion: Option<String>,
    pub outcome: Outcome,
    pub error_class: Option<ErrorClass>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub upstream_error_code: Option<String>,
    pub upstream_error_type: Option<String>,
    pub upstream_error_message: Option<String>,
}

/// The observer should enqueue or otherwise record facts without blocking the response path.
pub type ForwardingObserver = std::sync::Arc<dyn Fn(&ForwardingFacts) + Send + Sync>;

pub(in crate::proxy) struct Observation {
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
        if self.facts.attempt_duration.is_none() {
            self.facts.attempt_duration = self.attempt_started.map(|t| t.elapsed());
        }
        if let Some(last) = self.facts.attempt_log.last_mut() {
            if last.duration_ms.is_none() {
                last.duration_ms = self.facts.attempt_duration.map(|d| d.as_millis() as u64);
            }
            if last.ttfb_ms.is_none() {
                last.ttfb_ms = self.facts.attempt_ttfb.map(|d| d.as_millis() as u64);
            }
        }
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
        if let Some(last) = self.facts.attempt_log.last_mut() {
            // retry_schedule settles a failed attempt before the next send. A
            // later terminal failure (for example the deadline expiring while
            // waiting) describes the request, not that settled attempt, so it
            // must not replace its real error. A terminal attempt that has not
            // been followed by another send still accepts the refined class
            // (for example upstream_http_error -> upstream_protocol_error).
            if !last.retry {
                last.error_class = self
                    .facts
                    .error_class
                    .as_ref()
                    .map(|e| e.as_str().to_owned());
                last.error_code = self.facts.error_code.clone();
                if last.http_status.is_none() {
                    last.http_status = self.facts.status;
                }
            }
        }
        self.facts.error_message = Some(
            match self.facts.error_class.as_ref().unwrap() {
                ErrorClass::ConnectError => "upstream connection failed",
                ErrorClass::DnsError => "upstream DNS lookup failed",
                ErrorClass::TlsError => "upstream TLS handshake failed",
                ErrorClass::FirstByteTimeout => "upstream first byte timed out",
                ErrorClass::IdleTimeout => "upstream idle timeout",
                ErrorClass::UpstreamHttpError => "upstream returned an error status",
                ErrorClass::UpstreamStreamError => "upstream stream failed",
                ErrorClass::UpstreamSoftError => "upstream success response omitted usage",
                ErrorClass::LocalValidationError => "request could not be processed",
                ErrorClass::ClientDisconnected => "client disconnected",
                ErrorClass::Aborted => "request aborted",
                ErrorClass::Unknown => "unknown forwarding error",
            }
            .into(),
        );
    }

    /// Record a downstream disconnect without bypassing attempt facts. The
    /// response-body and converted-body drop guards use this instead of writing
    /// the request fields directly.
    pub fn client_disconnected(&mut self) {
        self.facts.outcome = Outcome::ClientDisconnected;
        self.facts.error_class = Some(ErrorClass::ClientDisconnected);
        self.facts.error_code = Some(ErrorClass::ClientDisconnected.as_str().to_owned());
        if let Some(last) = self.facts.attempt_log.last_mut()
            && !last.retry
            && last.error_class.is_none()
        {
            last.error_class = Some(ErrorClass::ClientDisconnected.as_str().to_owned());
            last.error_code = Some(ErrorClass::ClientDisconnected.as_str().to_owned());
        }
    }

    /// Attach or clear the upstream's structured error object without
    /// changing the gateway classification. Used when the class was already
    /// set (for example a non-2xx response) or when a retry decision will call
    /// `fail` later. `None` clears the previous attempt's fields.
    pub fn set_upstream_error(&mut self, detail: Option<UpstreamErrorDetail>) {
        let (code, kind, message) = match detail {
            Some(detail) => (detail.code, detail.kind, detail.message),
            None => (None, None, None),
        };
        self.facts.upstream_error_code = code;
        self.facts.upstream_error_type = kind;
        self.facts.upstream_error_message = message;
    }

    pub fn fail_with_upstream(&mut self, class: ErrorClass, detail: Option<UpstreamErrorDetail>) {
        self.fail(class);
        self.set_upstream_error(detail);
    }
}

impl Drop for Observation {
    fn drop(&mut self) {
        self.facts.duration = self.started.elapsed();
        if self.facts.status.is_none() && self.facts.outcome == Outcome::Success {
            self.client_disconnected();
            self.attempt_finished();
        }
        // A 2xx SSE stream that we asked to carry usage but reached its end
        // without one is an in-band upstream failure: the body usually is a
        // relay's placeholder reply. Mark the attempt distinctly while still
        // delivering the bytes the client already received.
        if self.facts.outcome == Outcome::Success
            && self.facts.usage_expected
            && self.facts.usage.is_none()
            && self.facts.stream_events_seen
            && self
                .facts
                .status
                .is_some_and(|status| (200..300).contains(&status))
        {
            self.fail(ErrorClass::UpstreamSoftError);
            self.facts.error_code = Some("usage_missing".into());
        }
        if let Some(observer) = &self.observer {
            observer(&self.facts);
        }
    }
}
