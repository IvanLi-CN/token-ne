//! Failure settlement and response commit.

use super::{
    mark_affinity_retry, parse_content_encoding, read_upstream_error, retry_after, retry_at,
    setup::Session, terminal_failure, uncharged_failure,
};
use crate::{
    config::ErrorClass,
    live::Phase,
    proxy::{
        attempt::{Failure, UpstreamResponse},
        commit::{self, Committed, Gate, Kind, Observation},
        conversion::Direction,
    },
};
use axum::{
    http::{HeaderValue, header},
    response::Response,
};
use tokio::time::{Instant, sleep_until};

/// 收尾顺序：重试下一候选、直接结束、或继续交给提交阶段。
pub(super) enum AfterFailure {
    Retry,
    Respond(Response),
    Commit,
}

/// 提交阶段结果：重试、直接结束、或交出可提交的响应体。
pub(super) enum Delivery {
    Retry,
    Respond(Response),
    Ready(Box<Committed>),
}

impl<'a> Session<'a> {
    fn note_rate_limit(
        &self,
        status: Option<u16>,
        hint: Option<&HeaderValue>,
        observation: &Observation,
    ) {
        if status != Some(429) {
            return;
        }
        if let Some(upstream) = observation.facts.upstream_id.as_deref() {
            let upstream_model = observation
                .facts
                .upstream_model
                .as_deref()
                .unwrap_or(&self.model.model_id);
            self.ratelimit
                .mark_429(upstream, upstream_model, hint.and_then(retry_after));
        }
    }

    /// 重试条件成立时标记亲和性并返回应等待到的时刻。
    fn retry_schedule(
        &mut self,
        failure: &Failure,
        retry_after: Option<&HeaderValue>,
        status: Option<u16>,
        observation: &mut Observation,
    ) -> Option<Instant> {
        // 生图只在未计费失败上重复同一候选；其余端点沿用失败自身的 retry 标记。
        let retryable = if self.image {
            uncharged_failure(failure, status, &self.config.retry.retry_statuses)
        } else {
            failure.retry
        };
        if !retryable {
            self.note_candidate_fault(failure, observation);
            return None;
        }
        let at = match retry_at(
            &self.config.retry,
            observation.facts.attempts,
            retry_after,
            self.deadline,
        ) {
            Some(at) => at,
            None => {
                self.note_candidate_fault(failure, observation);
                return None;
            }
        };
        if !self.cursor.plan_retry(failure) {
            self.note_candidate_fault(failure, observation);
            return None;
        }
        if let Some(last) = observation.facts.attempt_log.last_mut() {
            let duration = observation
                .attempt_started
                .map(|t| t.elapsed().as_millis() as u64);
            last.duration_ms = duration;
            // Freeze the attempt latency before the retry backoff. Otherwise a
            // deadline during the wait makes attempt_finished measure through
            // the backoff and disagree with the recorded attempt.
            observation.facts.attempt_duration = duration.map(std::time::Duration::from_millis);
            if last.ttfb_ms.is_none() {
                last.ttfb_ms = observation.facts.attempt_ttfb.map(|d| d.as_millis() as u64);
            }
            if last.http_status.is_none() {
                last.http_status = status.or(failure.upstream);
            }
            last.error_class = Some(failure.class.as_str().to_owned());
            last.error_code = Some(failure.code.to_owned());
        }
        let switched = self
            .cursor
            .pending_upstream()
            .is_some_and(|next| observation.facts.upstream_id.as_deref() != Some(next));
        if switched {
            self.note_candidate_fault(failure, observation);
            mark_affinity_retry(observation, status);
        }
        Some(at)
    }

    /// Record a failed upstream attempt for this conversation. The next request
    /// orders the failed candidate after healthy candidates.
    fn note_candidate_fault(&self, failure: &Failure, observation: &Observation) {
        if !failure.class.is_upstream_fault()
            || matches!(failure.upstream, Some(400 | 404 | 409 | 422))
        {
            return;
        }
        let (Some(runtime), Some(key), Some(upstream)) = (
            self.affinity_runtime,
            self.affinity_key.as_ref(),
            observation.facts.upstream_id.as_deref(),
        ) else {
            return;
        };
        runtime.mark_fault(key, upstream);
    }

    pub(super) async fn after_failure(
        &mut self,
        failure: &Failure,
        upstream: &mut Option<UpstreamResponse>,
        observation: &mut Observation,
    ) -> AfterFailure {
        let status = upstream.as_ref().map(|response| response.status);
        let retry_after = upstream
            .as_ref()
            .and_then(|response| response.headers.get(header::RETRY_AFTER))
            .cloned();
        self.note_rate_limit(
            status.map(|status| status.as_u16()),
            retry_after.as_ref(),
            observation,
        );
        let schedule = self.retry_schedule(
            failure,
            retry_after.as_ref(),
            status.map(|status| status.as_u16()),
            observation,
        );
        if let Some(at) = schedule {
            *upstream = None;
            sleep_until(at).await;
            return AfterFailure::Retry;
        }
        if let Some(response) = terminal_failure(
            failure,
            status,
            retry_after.as_ref(),
            self.config,
            self.opt_out,
            observation,
        ) {
            // The synthesized response replaces the upstream one, so this is
            // the last chance to read the upstream body for its structured
            // error object and for the sizes it transferred: no response body
            // stream remains afterwards, and the transfer view would otherwise
            // report 未记录 for a response that was in fact read.
            //
            // Reading must not happen on the pass-through branch below: an
            // opted-out (or rewriting-disabled) retry-exhausted 4xx/5xx keeps
            // its upstream status and body, and draining it here would turn a
            // 429 into a 502 or empty a 5xx.
            if let Some(received) = upstream.as_mut()
                && let Some(read) = read_upstream_error(
                    received,
                    self.config.limits.nonstream_inspect_bytes as usize,
                )
                .await
            {
                if read.detail.is_some() {
                    observation.set_upstream_error(read.detail);
                }
                observation.facts.response_bytes_upstream = Some(read.wire_bytes);
                observation.facts.response_bytes_decoded = read.decoded_bytes;
                observation.facts.response_content_encoding_upstream =
                    parse_content_encoding(&received.headers)
                        .ok()
                        .map(|encoding| encoding.as_str().to_owned());
            }
            return AfterFailure::Respond(response);
        }
        AfterFailure::Commit
    }

    pub(super) async fn deliver(
        &mut self,
        received: UpstreamResponse,
        conversion: Option<Direction>,
        observation: &mut Observation,
    ) -> Delivery {
        let status = received.status;
        let retry_after = received.headers.get(header::RETRY_AFTER).cloned();
        self.note_rate_limit(Some(status.as_u16()), retry_after.as_ref(), observation);
        let normalize = status.is_client_error();
        let kind = match conversion {
            Some(Direction::ResponsesToChat) => Kind::Chat,
            Some(Direction::ChatToResponses) => Kind::Responses,
            None => Kind::of(self.parts.uri.path()),
        };
        let scan_stream = self.body.stream() && status.is_success() && kind != Kind::Embeddings;
        if !status.is_success() {
            observation.fail(ErrorClass::UpstreamHttpError);
        }
        match commit::gate(
            received,
            observation,
            &self.config.limits,
            scan_stream,
            normalize,
            kind,
            &self.parts.headers,
            conversion,
        )
        .await
        {
            Gate::Ready(ready) => {
                if status.is_success()
                    && let Some(upstream) = observation.facts.upstream_id.as_deref()
                {
                    let upstream_model = observation
                        .facts
                        .upstream_model
                        .as_deref()
                        .unwrap_or(&self.model.model_id);
                    self.ratelimit.clear(upstream, upstream_model);
                }
                observation.facts.status = Some(status.as_u16());
                observation.live_update(|record| record.phase = Phase::Responding);
                Delivery::Ready(ready)
            }
            Gate::Failed(failure) => {
                // The HTTP status already consumed the retry decision for a non-2xx attempt.
                let schedule = if status.is_success() {
                    self.retry_schedule(
                        &failure,
                        retry_after.as_ref(),
                        Some(status.as_u16()),
                        observation,
                    )
                } else {
                    None
                };
                if let Some(at) = schedule {
                    sleep_until(at).await;
                    return Delivery::Retry;
                }
                Delivery::Respond(
                    terminal_failure(
                        &failure,
                        Some(status),
                        retry_after.as_ref(),
                        self.config,
                        self.opt_out,
                        observation,
                    )
                    .expect("gate failures always have a synthetic response"),
                )
            }
        }
    }
}
