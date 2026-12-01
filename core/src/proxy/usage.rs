//! Usage event assembly from the forwarding observer facts.
use super::commit::{ForwardingFacts, Outcome};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct UsageEvent {
    pub event_id: String,
    pub request_id: String,
    pub occurred_at: String,
    pub core_version: String,
    pub core_instance: String,
    pub downstream_key_id: String,
    pub upstream_id: Option<String>,
    /// 终态尝试的出口；`attempt_count == 0` 的本地错误两者都省略。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub egress_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub egress_proxy_id: Option<String>,
    pub endpoint: String,
    pub requested_model: String,
    pub resolved_model: Option<String>,
    pub upstream_model: Option<String>,
    pub stream: bool,
    pub http_status: Option<u16>,
    pub outcome: String,
    pub error_class: Option<String>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub attempt_count: u32,
    pub request_bytes: u64,
    pub response_bytes: u64,
    /// 未缓存文本输入；provider 明细超过总量时省略。
    pub text_input_tokens: Option<u64>,
    /// 非推理非音频文本输出；同上。
    pub text_output_tokens: Option<u64>,
    pub input_tokens: Option<u64>,
    pub cached_input_tokens: Option<u64>,
    pub cache_write_tokens: Option<u64>,
    pub audio_input_tokens: Option<u64>,
    pub audio_output_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub reasoning_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
    pub ttft_ms: Option<u64>,
    pub attempt_ttfb_ms: Option<u64>,
    pub duration_ms: u64,
    pub attempt_duration_ms: Option<u64>,
    /// Deprecated v1 aliases; equal to the attempt_* values. The control plane
    /// prefers the attempt_* fields and removes these at the next major.
    pub upstream_ttfb_ms: Option<u64>,
    pub upstream_duration_ms: Option<u64>,
    pub status_rewritten_from: Option<u16>,
}

impl UsageEvent {
    /// Fills the canonical fields from the deprecated aliases for records
    /// written before the rename. The spool replays records from older cores,
    /// so the dual-write invariant must be restored before they are sent.
    pub fn sync_latency_aliases(&mut self) {
        self.attempt_ttfb_ms = self.attempt_ttfb_ms.or(self.upstream_ttfb_ms);
        self.attempt_duration_ms = self.attempt_duration_ms.or(self.upstream_duration_ms);
        self.upstream_ttfb_ms = self.upstream_ttfb_ms.or(self.attempt_ttfb_ms);
        self.upstream_duration_ms = self.upstream_duration_ms.or(self.attempt_duration_ms);
    }
}

pub fn assemble(f: &ForwardingFacts, instance: &str) -> UsageEvent {
    let tokens = f.usage.unwrap_or_default();
    // 只记录产生终态那次尝试的出口；`attempt_count == 0` 的本地错误两者都省略。
    let egress = (f.attempts > 0).then(|| {
        (
            if f.egress_proxy_id.is_some() {
                "proxy"
            } else {
                "direct"
            },
            f.egress_proxy_id.clone(),
        )
    });
    UsageEvent {
        event_id: Uuid::now_v7().to_string(),
        request_id: f.request_id.clone(),
        occurred_at: Utc::now().to_rfc3339(),
        core_version: crate::version::VERSION.into(),
        core_instance: instance.into(),
        downstream_key_id: f.downstream_key_id.clone(),
        upstream_id: f.upstream_id.clone(),
        egress_mode: egress.as_ref().map(|(mode, _)| (*mode).to_owned()),
        egress_proxy_id: egress.and_then(|(_, id)| id),
        endpoint: f.endpoint.clone(),
        requested_model: f.requested_model.clone(),
        resolved_model: f.resolved_model.clone(),
        upstream_model: f.upstream_model.clone(),
        stream: f.stream,
        http_status: f.status,
        outcome: match f.outcome {
            Outcome::Success => "success",
            Outcome::LocalError => "local_error",
            Outcome::UpstreamError => "upstream_error",
            Outcome::ClientDisconnected => "client_disconnected",
            Outcome::Aborted => "aborted",
        }
        .into(),
        error_class: f.error_class.as_ref().map(|e| {
            match e {
                crate::config::ErrorClass::ConnectError => "connect_error",
                crate::config::ErrorClass::DnsError => "dns_error",
                crate::config::ErrorClass::TlsError => "tls_error",
                crate::config::ErrorClass::FirstByteTimeout => "first_byte_timeout",
                crate::config::ErrorClass::IdleTimeout => "idle_timeout",
                crate::config::ErrorClass::UpstreamHttpError => "upstream_http_error",
                crate::config::ErrorClass::UpstreamStreamError => "upstream_stream_error",
                crate::config::ErrorClass::LocalValidationError => "local_validation_error",
                crate::config::ErrorClass::ClientDisconnected => "client_disconnected",
                crate::config::ErrorClass::Aborted => "aborted",
                crate::config::ErrorClass::Unknown => "unknown",
            }
            .into()
        }),
        error_code: f.error_code.as_deref().map(|s| bounded(s, 128)),
        error_message: f.error_message.as_deref().map(|s| bounded(s, 1024)),
        attempt_count: f.attempts,
        request_bytes: f.request_bytes as u64,
        response_bytes: f.response_bytes,
        text_input_tokens: tokens.text_input,
        text_output_tokens: tokens.text_output,
        input_tokens: tokens.input,
        cached_input_tokens: tokens.cached_input,
        cache_write_tokens: tokens.cache_write,
        audio_input_tokens: tokens.audio_input,
        audio_output_tokens: tokens.audio_output,
        output_tokens: tokens.output,
        reasoning_tokens: tokens.reasoning,
        total_tokens: tokens.total,
        ttft_ms: if f.stream {
            f.ttft.map(|d| d.as_millis() as u64)
        } else {
            None
        },
        attempt_ttfb_ms: f.attempt_ttfb.map(|d| d.as_millis() as u64),
        duration_ms: f.duration.as_millis() as u64,
        attempt_duration_ms: f.attempt_duration.map(|d| d.as_millis() as u64),
        upstream_ttfb_ms: f.attempt_ttfb.map(|d| d.as_millis() as u64),
        upstream_duration_ms: f.attempt_duration.map(|d| d.as_millis() as u64),
        status_rewritten_from: f.status_rewritten_from,
    }
}

fn bounded(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}
