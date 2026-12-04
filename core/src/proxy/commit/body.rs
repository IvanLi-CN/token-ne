use super::converted::converted_body;
use super::observation::{Observation, Outcome};
use crate::compression::StreamDecoder;
use crate::config::ErrorClass;
use crate::proxy::attempt::Failure;
use crate::proxy::conversion::StreamConverter;
use crate::proxy::sse::Scanner;
use axum::{
    body::{Body, Bytes},
    http::{HeaderMap, StatusCode, header},
    response::Response,
};
use futures_util::{StreamExt, stream};
use std::borrow::Cow;
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use std::time::Duration;
use tokio::time::{Instant, timeout_at};

pub(in crate::proxy) struct UpstreamBody {
    response: reqwest::Response,
    idle: Duration,
    deadline: Instant,
    last_chunk: Instant,
    bytes_read: Arc<AtomicU64>,
}

impl UpstreamBody {
    pub fn new(response: reqwest::Response, idle: Duration, deadline: Instant) -> Self {
        Self {
            response,
            idle,
            deadline,
            last_chunk: Instant::now(),
            bytes_read: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn bytes_read(&self) -> Arc<AtomicU64> {
        self.bytes_read.clone()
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
        if let Some(chunk) = &chunk {
            self.bytes_read
                .fetch_add(chunk.len() as u64, Ordering::Relaxed);
        }
        Ok(chunk)
    }
}

pub(in crate::proxy) enum Gate {
    Ready(Box<Committed>),
    Failed(Failure),
}

pub(in crate::proxy) struct Committed {
    pub(super) status: StatusCode,
    pub(super) headers: HeaderMap,
    pub(super) prefix: Option<Bytes>,
    pub(super) tail: Option<Bytes>,
    pub(super) body: Option<UpstreamBody>,
    pub(super) scanner: Option<Scanner>,
    pub(super) decoder: Option<StreamDecoder>,
    pub(super) scan_decoder: Option<StreamDecoder>,
    pub(super) upstream_bytes: Arc<AtomicU64>,
    pub(super) decoded_bytes: u64,
    pub(super) track_upstream: bool,
    pub(super) transform: Option<StreamConverter>,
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
            decoder,
            scan_decoder,
            upstream_bytes,
            decoded_bytes,
            track_upstream,
            transform,
        } = self;
        let body_finished = body.is_none();
        let expected_bytes = headers
            .get(header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok());
        let body = if let Some(transform) = transform {
            converted_body(
                prefix,
                tail,
                body,
                scanner,
                decoder,
                upstream_bytes,
                decoded_bytes,
                transform,
                observation,
            )
        } else {
            observed_body(
                response_stream(prefix, tail, body, decoder),
                observation,
                scanner,
                body_finished,
                scan_decoder,
                upstream_bytes,
                decoded_bytes,
                track_upstream,
                expected_bytes,
            )
        };
        let mut response = Response::new(body);
        *response.status_mut() = status;
        *response.headers_mut() = headers;
        response
    }
}

enum ResponseStreamState {
    Raw {
        prefix: Option<Bytes>,
        tail: Option<Bytes>,
        body: Option<UpstreamBody>,
    },
    Decoded {
        prefix: Option<Bytes>,
        tail: Option<Bytes>,
        body: Option<UpstreamBody>,
        decoder: StreamDecoder,
        finished: bool,
    },
}

fn response_stream(
    prefix: Option<Bytes>,
    tail: Option<Bytes>,
    body: Option<UpstreamBody>,
    decoder: Option<StreamDecoder>,
) -> Body {
    let state = match decoder {
        Some(decoder) => ResponseStreamState::Decoded {
            prefix,
            tail,
            body,
            decoder,
            finished: false,
        },
        None => ResponseStreamState::Raw { prefix, tail, body },
    };
    Body::from_stream(stream::unfold(state, |mut state| async move {
        match &mut state {
            ResponseStreamState::Raw { prefix, tail, body } => {
                if let Some(bytes) = prefix.take() {
                    return Some((Ok(bytes), state));
                }
                if let Some(bytes) = tail.take() {
                    return Some((Ok(bytes), state));
                }
                match body.as_mut()?.next().await {
                    Ok(Some(bytes)) => Some((Ok(bytes), state)),
                    Ok(None) => None,
                    Err(failure) => Some((Err(StreamFailure(failure.class)), state)),
                }
            }
            ResponseStreamState::Decoded {
                prefix,
                tail,
                body,
                decoder,
                finished,
            } => {
                if let Some(bytes) = prefix.take() {
                    return Some((Ok(bytes), state));
                }
                if let Some(bytes) = tail.take() {
                    return Some((Ok(bytes), state));
                }
                if *finished {
                    return None;
                }
                if let Some(raw) = body.as_mut() {
                    match raw.next().await {
                        Ok(Some(bytes)) => match decoder.push(&bytes) {
                            Ok(decoded) if decoded.is_empty() => Some((Ok(Bytes::new()), state)),
                            Ok(decoded) => Some((Ok(Bytes::from(decoded)), state)),
                            Err(_) => {
                                Some((Err(StreamFailure(ErrorClass::UpstreamStreamError)), state))
                            }
                        },
                        Ok(None) => {
                            *body = None;
                            match decoder.finish() {
                                Ok(decoded) if !decoded.is_empty() => {
                                    Some((Ok(Bytes::from(decoded)), state))
                                }
                                Ok(_) => {
                                    *finished = true;
                                    None
                                }
                                Err(_) => Some((
                                    Err(StreamFailure(ErrorClass::UpstreamStreamError)),
                                    state,
                                )),
                            }
                        }
                        Err(failure) => Some((Err(StreamFailure(failure.class)), state)),
                    }
                } else {
                    *finished = true;
                    None
                }
            }
        }
    }))
}

#[derive(thiserror::Error)]
#[error("upstream response interrupted")]
pub(super) struct StreamFailure(pub(super) ErrorClass);

impl std::fmt::Debug for StreamFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("StreamFailure")
    }
}

struct ResponseObservation {
    observation: Observation,
    scanner: Option<Scanner>,
    scan_decoder: Option<StreamDecoder>,
    upstream_bytes: Arc<AtomicU64>,
    decoded_bytes: u64,
    track_upstream: bool,
    expected_bytes: Option<u64>,
    finished: bool,
    attempt_finished: bool,
}

impl Drop for ResponseObservation {
    fn drop(&mut self) {
        if self
            .expected_bytes
            .is_some_and(|expected| self.observation.facts.response_bytes >= expected)
        {
            self.finished = true;
        }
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
        if self.track_upstream {
            self.observation.facts.response_bytes_upstream =
                Some(self.upstream_bytes.load(Ordering::Relaxed));
            if self.decoded_bytes > 0 {
                self.observation.facts.response_bytes_decoded = Some(self.decoded_bytes);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn observed_body(
    body: Body,
    observation: Observation,
    scanner: Option<Scanner>,
    attempt_finished: bool,
    scan_decoder: Option<StreamDecoder>,
    upstream_bytes: Arc<AtomicU64>,
    decoded_bytes: u64,
    track_upstream: bool,
    expected_bytes: Option<u64>,
) -> Body {
    let state = ResponseObservation {
        observation,
        scanner,
        scan_decoder,
        upstream_bytes,
        decoded_bytes,
        track_upstream,
        expected_bytes,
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
                    if state
                        .expected_bytes
                        .is_some_and(|expected| state.observation.facts.response_bytes >= expected)
                    {
                        state.finished = true;
                    }
                    if state.track_upstream {
                        state.observation.facts.response_bytes_upstream =
                            Some(state.upstream_bytes.load(Ordering::Relaxed));
                    }
                    let response_bytes = state.observation.facts.response_bytes;
                    state.observation.live_update(move |record| {
                        record.response_bytes = response_bytes;
                        record.response_bytes_downstream = Some(response_bytes);
                    });
                    let decoded: Cow<'_, [u8]> = if let Some(decoder) = &mut state.scan_decoder {
                        match decoder.push(bytes) {
                            Ok(decoded) => Cow::Owned(decoded),
                            Err(_) => {
                                state.observation.fail(ErrorClass::UpstreamStreamError);
                                Cow::Owned(Vec::new())
                            }
                        }
                    } else {
                        Cow::Borrowed(bytes.as_ref())
                    };
                    if state.track_upstream {
                        state.decoded_bytes += decoded.len() as u64;
                        state.observation.facts.response_bytes_decoded = Some(state.decoded_bytes);
                        let upstream_bytes = state.upstream_bytes.load(Ordering::Relaxed);
                        let decoded_bytes = state.decoded_bytes;
                        state.observation.live_update(move |record| {
                            record.response_bytes_upstream = Some(upstream_bytes);
                            record.response_bytes_decoded = Some(decoded_bytes);
                        });
                    }
                    if let Some(scanner) = &mut state.scanner {
                        let scan = scanner.scan(decoded.as_ref(), false);
                        if scan.semantic {
                            state.observation.semantic();
                        }
                        if scan.error {
                            state.observation.fail_with_upstream(
                                ErrorClass::UpstreamStreamError,
                                scan.error_detail,
                            );
                        }
                        state.observation.facts.usage = scanner.usage;
                        state.observation.facts.stream_events_seen |= scanner.saw_data;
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
                None => {
                    if let Some(mut decoder) = state.scan_decoder.take() {
                        match decoder.finish() {
                            Ok(decoded) if !decoded.is_empty() => {
                                if state.track_upstream {
                                    state.decoded_bytes += decoded.len() as u64;
                                    state.observation.facts.response_bytes_decoded =
                                        Some(state.decoded_bytes);
                                }
                                if let Some(scanner) = &mut state.scanner {
                                    let scan = scanner.scan(&decoded, false);
                                    if scan.semantic {
                                        state.observation.semantic();
                                    }
                                    if scan.error {
                                        state.observation.fail_with_upstream(
                                            ErrorClass::UpstreamStreamError,
                                            scan.error_detail,
                                        );
                                    }
                                    state.observation.facts.usage = scanner.usage;
                                    state.observation.facts.stream_events_seen |= scanner.saw_data;
                                }
                            }
                            Ok(_) => {}
                            Err(_) => {
                                if state.track_upstream {
                                    state.decoded_bytes = 0;
                                    state.observation.facts.response_bytes_decoded = None;
                                }
                                state.observation.fail(ErrorClass::UpstreamStreamError);
                            }
                        }
                    }
                    state.finished = true;
                }
            }
            result.map(|chunk| (chunk, (body, state)))
        },
    ))
}
