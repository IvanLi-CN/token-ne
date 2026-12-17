//! Per-attempt preparation: body rewrite, observation facts and upstream send.

use super::setup::Session;
use crate::{
    config::{EgressProxy, EgressSelection, ErrorClass, Upstream},
    proxy::{
        attempt::{self, Failure, Route, UpstreamResponse},
        body::{BodyError, PreparedBody},
        commit::Observation,
        compat,
        conversion::{self, Direction},
        egress,
        routing::{self, Candidate},
    },
    server::api_error,
};
use axum::{http::StatusCode, response::Response};
use std::borrow::Cow;
use std::time::Duration;
use tokio::time::Instant;

#[derive(Debug)]
pub(super) enum PrepareFailure {
    /// 终态响应：直接交给下游（请求体或转换错误）。
    Respond(Box<Response>),
    /// 该候选本次没有可用出口：跳过它继续下一个候选，而不是终结请求。
    Skip,
}

pub(super) struct Attempt<'a> {
    pub(super) candidate: Candidate<'a>,
    pub(super) conversion: Option<Direction>,
    pub(super) path: String,
    pub(super) prepared: PreparedBody,
    /// Derived session header value, stable across retries of this request.
    pub(super) session_value: Option<String>,
    pub(super) probe: Option<&'a EgressProxy>,
    pub(super) first_byte: Duration,
    pub(super) idle: Duration,
    pub(super) started: Instant,
}

impl<'a> Session<'a> {
    /// 选路与记账共用的作用域：sticky/lru 是上游 id；load_balance 是
    /// `(上游 id, 亲和键)`，两者缺一都会让换候选时不同上游互相覆盖绑定。
    fn egress_scope<'b>(&'b self, upstream: &'b Upstream) -> Option<Cow<'b, str>> {
        match upstream.egress_selection() {
            EgressSelection::LoadBalance => self
                .egress_scope
                .as_deref()
                .map(|key| Cow::Owned(egress::balance_scope(upstream.id.as_str(), key))),
            _ => Some(Cow::Borrowed(upstream.id.as_str())),
        }
    }

    /// 本次尝试的出口：空池是直连；池非空却没有可用成员时跳过该候选，既不回退
    /// 直连，也不借用其他候选的出口。
    ///
    /// 同一请求的原地重试沿用已选定成员：`lru` 按请求轮换，不得因重试在同一
    /// 请求内换出口。成员被冷却或禁用后才重新选路。
    fn egress_probe(
        &mut self,
        candidate: &Candidate<'a>,
    ) -> Result<Option<&'a EgressProxy>, PrepareFailure> {
        let upstream = candidate.upstream;
        let members = egress::members(self.config, upstream);
        if members.is_empty() {
            return Ok(None);
        }
        if let Some((upstream_id, pinned)) = self.egress_pin
            && upstream_id == upstream.id
            && self.egress.ready(pinned)
        {
            return Ok(Some(pinned));
        }
        match self.egress.pick(
            upstream.egress_selection(),
            self.egress_scope(upstream).as_deref(),
            &members,
        ) {
            Some(proxy) => {
                self.egress_pin = Some((&upstream.id, proxy));
                Ok(Some(proxy))
            }
            // 门控之后成员才被并发打冷：该候选本次没有可用出口，交由上层换候选。
            None => {
                self.egress_pin = None;
                Err(PrepareFailure::Skip)
            }
        }
    }

    pub(super) async fn prepare(
        &mut self,
        candidate: Candidate<'a>,
        observation: &mut Observation,
    ) -> Result<Attempt<'a>, PrepareFailure> {
        // Upstream error detail belongs to the terminal attempt. Clear it
        // before any early return so a local conversion error cannot inherit
        // the previous attempt's upstream detail.
        observation.set_upstream_error(None);
        let path = self.parts.uri.path();
        let mapped = routing::effective_model_name(self.model, candidate.capability);
        let conversion = candidate
            .upstream
            .wire_protocol
            .and_then(|protocol| conversion::direction(self.endpoint, protocol));
        let upstream_chat = match conversion {
            Some(Direction::ResponsesToChat) => true,
            Some(Direction::ChatToResponses) => false,
            None => path == "/v1/chat/completions",
        };
        let inject_usage =
            !self.image && upstream_chat && self.config.features.stream_usage_injection;
        let compatibility = candidate.upstream.compatibility.as_ref();
        let session_value = compatibility.and_then(|compatibility| {
            compat::session_value(
                compatibility,
                self.session_affinity_key.as_deref(),
                &self.request_uuid,
                self.key_id,
            )
        });
        let prepared = match self
            .body
            .prepare_for_attempt(
                mapped,
                inject_usage,
                conversion,
                path,
                candidate.upstream.request_compression_algorithm,
                self.config.request_compression_level,
                compatibility,
                session_value.as_deref(),
            )
            .await
        {
            Ok(prepared) => prepared,
            Err(BodyError::Conversion(param)) => {
                observation.fail(ErrorClass::LocalValidationError);
                return Err(PrepareFailure::Respond(Box::new(super::conversion_error(
                    param,
                ))));
            }
            Err(BodyError::Compatibility) => {
                observation.fail(ErrorClass::LocalValidationError);
                return Err(PrepareFailure::Respond(Box::new(api_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                ))));
            }
            Err(_) => {
                observation.fail(ErrorClass::LocalValidationError);
                return Err(PrepareFailure::Respond(Box::new(api_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                ))));
            }
        };
        let target_path = prepared.path.clone();
        // 出口探测必须晚于本地校验：body 转换失败等本地错误从未发出字节，
        // 让它改变成员的使用时序或粘住绑定会白白挪动 LRU 与亲和出口。
        // 探测放在记账之前：跳过该候选时 attempt 计数与上游归因保持上一次
        // 尝试的状态（REQ-EGP-002）。
        let probe = self.egress_probe(&candidate)?;
        observation.facts.conversion = conversion.map(|conversion| conversion.id().to_owned());
        observation.facts.attempts += 1;
        observation.facts.usage_expected = upstream_chat && !self.image && prepared.usage_expected;
        observation.facts.stream_events_seen = false;
        observation.facts.usage = None;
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
            self.body.encoding.as_str().to_owned(),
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
        observation.facts.egress_proxy_id = probe.map(|binding| binding.id.clone());
        observation.facts.upstream_model = Some(mapped.to_owned());
        if self.config.features.route_trace {
            // A retry flag describes an attempt that was actually followed by
            // another send. Marking it when the cursor merely plans a retry can
            // leave the last attempt both retry=true and terminal=true when the
            // deadline expires before the next send.
            if let Some(last) = observation.facts.attempt_log.last_mut() {
                last.retry = true;
            }
            observation
                .facts
                .attempt_log
                .push(crate::proxy::usage::AttemptFact {
                    attempt_index: observation.facts.attempts,
                    upstream_id: candidate.upstream.id.clone(),
                    upstream_model: mapped.to_owned(),
                    egress_mode: if observation.facts.egress_proxy_id.is_some() {
                        "proxy"
                    } else {
                        "direct"
                    }
                    .to_owned(),
                    egress_proxy_id: observation.facts.egress_proxy_id.clone(),
                    started_at: chrono::Utc::now().to_rfc3339(),
                    ttfb_ms: None,
                    duration_ms: None,
                    http_status: None,
                    error_class: None,
                    error_code: None,
                    retry: false,
                    terminal: false,
                });
        }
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
            record.phase = crate::live::Phase::Requesting;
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
        let started = Instant::now();
        observation.attempt_started = Some(started);
        // 生图端点使用配置的生图超时，其余端点沿用上游自己的超时。
        let (first_byte, idle) = if self.image {
            (
                Duration::from_millis(self.config.limits.image_first_byte_timeout_ms),
                Duration::from_millis(self.config.limits.image_idle_timeout_ms),
            )
        } else {
            (
                Duration::from_millis(candidate.upstream.first_byte_timeout_ms.unwrap_or(90_000)),
                Duration::from_millis(candidate.upstream.idle_timeout_ms.unwrap_or(300_000)),
            )
        };
        Ok(Attempt {
            candidate,
            conversion,
            path: target_path,
            prepared,
            session_value,
            probe,
            first_byte,
            idle,
            started,
        })
    }

    pub(super) async fn exchange(
        &self,
        attempt: Attempt<'a>,
        observation: &mut Observation,
    ) -> (Option<UpstreamResponse>, Option<Failure>) {
        // 代理侧失败按 (作用域, 成员) 记账；出口在这次尝试开始时已确定。
        let proxy = attempt.probe;
        let upstream = attempt.candidate.upstream;
        let scope = self
            .egress_scope(upstream)
            .unwrap_or(Cow::Borrowed(upstream.id.as_str()));
        let request_id = self
            .parts
            .headers
            .get("x-request-id")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        match attempt::send(attempt::SendRequest {
            route: Route {
                upstream: attempt.candidate.upstream,
                proxy: attempt.probe,
            },
            options: self.options,
            path: attempt.path.as_str(),
            query: self.parts.uri.query(),
            incoming: &self.parts.headers,
            request_id,
            session_value: attempt.session_value.as_deref(),
            body: attempt.prepared,
            deadline: self.deadline,
            first_byte: attempt.first_byte,
            idle: attempt.idle,
        })
        .await
        {
            Ok(received) => {
                if let Some(proxy) = proxy {
                    // 一次完整往返抵消之前的连续失败。
                    self.egress.record_success(scope.as_ref(), &proxy.id);
                }
                observation.facts.attempt_ttfb = Some(attempt.started.elapsed());
                if let Some(last) = observation.facts.attempt_log.last_mut() {
                    last.http_status = Some(received.status.as_u16());
                    last.ttfb_ms = observation.facts.attempt_ttfb.map(|d| d.as_millis() as u64);
                }
                let classification = super::classify_response(&received, &self.config.retry);
                if let Some(failure) = &classification
                    && let Some(last) = observation.facts.attempt_log.last_mut()
                {
                    last.error_class = Some(failure.class.as_str().to_owned());
                    last.error_code = Some(failure.code.to_owned());
                }
                (Some(received), classification)
            }
            Err(failure) => {
                if let Some(proxy) = proxy
                    && failure.upstream.is_none()
                    && matches!(
                        failure.class,
                        ErrorClass::ConnectError | ErrorClass::DnsError
                    )
                {
                    // 只有发出上游字节之前的失败才算代理侧：连续两次才换成员。
                    self.egress.record_failure(scope.as_ref(), &proxy.id);
                }
                if let Some(last) = observation.facts.attempt_log.last_mut() {
                    last.http_status = failure.upstream;
                    last.error_class = Some(failure.class.as_str().to_owned());
                    last.error_code = Some(failure.code.to_owned());
                }
                (None, Some(failure))
            }
        }
    }
}
