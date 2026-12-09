//! Usage event assembly from the forwarding observer facts.
use super::commit::{ForwardingFacts, Outcome};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Keep headroom for the control plane's null-filled JSON encoding, which is
/// larger than serde's skip-serializing representation.
const TRACE_BUDGET: usize = 6144;

/// One upstream attempt inside a request. Only the terminal attempt feeds
/// accounting; every attempt is retained for routing observability.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct AttemptFact {
    pub attempt_index: u32,
    pub upstream_id: String,
    pub upstream_model: String,
    pub egress_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub egress_proxy_id: Option<String>,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttfb_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_class: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    pub retry: bool,
    pub terminal: bool,
}

/// One candidate considered when the request was routed. The snapshot is
/// recorded before the first attempt; later configuration changes must not
/// rewrite it.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct RouteCandidate {
    pub upstream_id: String,
    pub upstream_model: String,
    /// Upstream tier used by the affinity ranking (`primary`, `standard`, ...).
    #[serde(default)]
    pub tier: String,
    /// 1-based attempt order recorded at decision time.
    #[serde(default)]
    pub order: u32,
    pub state: String,
    pub selected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Structured reason for this candidate's position. The first candidate
    /// carries the decision code; later candidates carry the comparison code.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub reason_code: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct RouteExcluded {
    pub upstream_id: String,
    pub upstream_model: String,
    pub reason: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct RouteSnapshot {
    pub requested_model: String,
    pub resolved_model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub affinity: Option<serde_json::Value>,
    pub candidates: Vec<RouteCandidate>,
    #[serde(default)]
    pub excluded: Vec<RouteExcluded>,
    #[serde(default)]
    pub truncated: bool,
}

/// A request refused before any upstream attempt. It travels beside usage
/// events and is never part of terminal accounting.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Rejection {
    pub occurred_at: String,
    pub request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub downstream_key_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub http_status: u16,
    pub count: u32,
    pub sampled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct UsageEvent {
    pub event_id: String,
    pub request_id: String,
    pub occurred_at: String,
    pub core_version: String,
    pub core_instance: String,
    pub downstream_key_id: String,
    /// Optional realtime conversation key; never request or response content.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_cache_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub affinity_epoch: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub affinity_generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub affinity_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub affinity_upstream_id: Option<String>,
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
    /// 终态尝试使用的转换器；未转换时为 `None`。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversion: Option<String>,
    pub stream: bool,
    pub http_status: Option<u16>,
    pub outcome: String,
    pub error_class: Option<String>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_error_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_error_message: Option<String>,
    pub attempt_count: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attempts: Vec<AttemptFact>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route_trace: Option<RouteSnapshot>,
    pub request_bytes: u64,
    #[serde(default)]
    pub request_bytes_downstream: Option<u64>,
    #[serde(default)]
    pub request_bytes_decoded: Option<u64>,
    #[serde(default)]
    pub request_bytes_upstream: Option<u64>,
    #[serde(default)]
    pub request_content_encoding_downstream: Option<String>,
    #[serde(default)]
    pub request_content_encoding_upstream: Option<String>,
    #[serde(default)]
    pub request_compression_algorithm: Option<String>,
    #[serde(default)]
    pub request_compression_mode: Option<String>,
    #[serde(default)]
    pub request_compression_level: Option<String>,
    #[serde(default)]
    pub request_body_rewritten: Option<bool>,
    pub response_bytes: u64,
    #[serde(default)]
    pub response_bytes_downstream: Option<u64>,
    #[serde(default)]
    pub response_bytes_upstream: Option<u64>,
    #[serde(default)]
    pub response_bytes_decoded: Option<u64>,
    #[serde(default)]
    pub response_content_encoding_upstream: Option<String>,
    #[serde(default)]
    pub response_content_encoding_downstream: Option<String>,
    #[serde(default)]
    pub response_compression_mode: Option<String>,
    /// 未缓存文本输入；provider 明细超过总量时省略。
    pub text_input_tokens: Option<u64>,
    /// 非推理非音频文本输出；同上。
    pub text_output_tokens: Option<u64>,
    pub input_tokens: Option<u64>,
    pub cached_input_tokens: Option<u64>,
    /// 图像输入（不含缓存图像输入）。
    #[serde(default)]
    pub image_input_tokens: Option<u64>,
    /// 缓存图像输入；provider 不报告该分区时为空。
    #[serde(default)]
    pub cached_image_input_tokens: Option<u64>,
    /// 图像输出；流式生图顶层 `output_tokens` 计入这里。
    #[serde(default)]
    pub image_output_tokens: Option<u64>,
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
    /// Rewrite rule code emitted downstream; absent for pass-through and fixed
    /// local mappings. Bounded like other codes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewritten_code: Option<String>,
    /// Reasoning effort requested by the client; absent when omitted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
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
        self.request_bytes_downstream = self.request_bytes_downstream.or(Some(self.request_bytes));
        self.response_bytes_downstream =
            self.response_bytes_downstream.or(Some(self.response_bytes));
    }

    /// The server bounds attempts + route_trace together. Keep that budget in
    /// the producer so a long attempt chain can never make the whole usage
    /// batch fail validation.
    fn fit_trace(&mut self) {
        let attempts = &self.attempts;
        let Some(route) = self.route_trace.as_mut() else {
            return;
        };
        while trace_size(attempts, route) > TRACE_BUDGET {
            route.truncated = true;
            if !route.excluded.is_empty() {
                route.excluded.clear();
            } else if !route.candidates.is_empty() {
                route.candidates.pop();
            } else if route.resolution.is_some() {
                route.resolution = None;
            } else if route.affinity.is_some() {
                route.affinity = None;
            } else {
                break;
            }
        }
        if trace_size(attempts, route) > TRACE_BUDGET {
            self.route_trace = None;
        }
    }
}

fn trace_size(attempts: &[AttemptFact], route: &RouteSnapshot) -> usize {
    serde_json::to_vec(&serde_json::json!({
        "attempts": attempts,
        "route_trace": route,
    }))
    .map_or(usize::MAX, |raw| raw.len())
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
    // The source is known even when a local error prevents the first attempt;
    // disabled in particular must survive because it wins over "no key".
    let affinity = f.attempts > 0;
    let affinity_source = f.affinity_source.map(|source| source.as_str().to_owned());
    let mut event = UsageEvent {
        event_id: Uuid::now_v7().to_string(),
        request_id: f.request_id.clone(),
        occurred_at: Utc::now().to_rfc3339(),
        core_version: crate::version::VERSION.into(),
        core_instance: instance.into(),
        downstream_key_id: f.downstream_key_id.clone(),
        prompt_cache_key: f.prompt_cache_key.clone(),
        affinity_epoch: affinity.then_some(f.affinity_epoch).flatten(),
        affinity_generation: affinity.then_some(f.affinity_generation).flatten(),
        affinity_source,
        affinity_upstream_id: affinity.then(|| f.affinity_upstream_id.clone()).flatten(),
        upstream_id: f.upstream_id.clone(),
        egress_mode: egress.as_ref().map(|(mode, _)| (*mode).to_owned()),
        egress_proxy_id: egress.and_then(|(_, id)| id),
        endpoint: f.endpoint.clone(),
        requested_model: f.requested_model.clone(),
        resolved_model: f.resolved_model.clone(),
        upstream_model: f.upstream_model.clone(),
        conversion: f.conversion.clone(),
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
        error_class: f.error_class.as_ref().map(|e| e.as_str().into()),
        error_code: f.error_code.as_deref().map(|s| bounded(s, 128)),
        error_message: f.error_message.as_deref().map(|s| bounded(s, 1024)),
        upstream_error_code: f.upstream_error_code.as_deref().map(|s| bounded(s, 128)),
        upstream_error_type: f.upstream_error_type.as_deref().map(|s| bounded(s, 128)),
        upstream_error_message: f
            .upstream_error_message
            .as_deref()
            .map(|s| bounded(s, 1024)),
        rewritten_code: f.rewritten_code.as_deref().map(|s| bounded(s, 128)),
        reasoning_effort: f.reasoning_effort.as_deref().map(|s| bounded(s, 64)),
        attempt_count: f.attempts,
        attempts: {
            let mut attempts = f.attempt_log.clone();
            for attempt in &mut attempts {
                attempt.upstream_model = bounded(&attempt.upstream_model, 128);
                attempt.error_class = attempt.error_class.as_deref().map(|s| bounded(s, 64));
                attempt.error_code = attempt.error_code.as_deref().map(|s| bounded(s, 64));
            }
            if let Some(last) = attempts.last_mut() {
                last.terminal = true;
                last.retry = false;
            }
            attempts
        },
        route_trace: f.route_trace.clone(),
        request_bytes: f.request_bytes as u64,
        request_bytes_downstream: Some(f.request_bytes as u64),
        request_bytes_decoded: f.request_bytes_decoded,
        request_bytes_upstream: f.request_bytes_upstream,
        request_content_encoding_downstream: f.request_content_encoding_downstream.clone(),
        request_content_encoding_upstream: f.request_content_encoding_upstream.clone(),
        request_compression_algorithm: f.request_compression_algorithm.clone(),
        request_compression_mode: f.request_compression_mode.clone(),
        request_compression_level: f.request_compression_level.clone(),
        request_body_rewritten: f.request_body_rewritten,
        response_bytes: f.response_bytes,
        response_bytes_downstream: Some(f.response_bytes),
        response_bytes_upstream: f.response_bytes_upstream,
        response_bytes_decoded: f.response_bytes_decoded,
        response_content_encoding_upstream: f.response_content_encoding_upstream.clone(),
        response_content_encoding_downstream: f.response_content_encoding_downstream.clone(),
        response_compression_mode: f.response_compression_mode.clone(),
        text_input_tokens: tokens.text_input,
        text_output_tokens: tokens.text_output,
        input_tokens: tokens.input,
        cached_input_tokens: tokens.cached_input,
        image_input_tokens: tokens.image_input,
        cached_image_input_tokens: tokens.cached_image_input,
        image_output_tokens: tokens.image_output,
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
    };
    if let Some(route) = event.route_trace.as_mut() {
        let requested = bounded(&route.requested_model, 256);
        let resolved = bounded(&route.resolved_model, 256);
        if requested != route.requested_model || resolved != route.resolved_model {
            route.truncated = true;
        }
        route.requested_model = requested;
        route.resolved_model = resolved;
    }
    event.fit_trace();
    event
}

fn bounded(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}
