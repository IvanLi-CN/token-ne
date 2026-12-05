use super::body::{StreamFailure, UpstreamBody};
use super::observation::{Observation, Outcome};
use crate::compression::StreamDecoder;
use crate::config::ErrorClass;
use crate::proxy::conversion::StreamConverter;
use crate::proxy::sse::Scanner;
use axum::body::{Body, Bytes};
use futures_util::stream;
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};

struct ConvertedState {
    prefix: Option<Bytes>,
    tail: Option<Bytes>,
    body: Option<UpstreamBody>,
    scanner: Option<Scanner>,
    decoder: Option<StreamDecoder>,
    upstream_bytes: Arc<AtomicU64>,
    decoded_bytes: u64,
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
                    observation
                        .fail_with_upstream(ErrorClass::UpstreamStreamError, scan.error_detail);
                }
                observation.facts.usage = scanner.usage;
                observation.facts.stream_events_seen |= scanner.saw_data;
            }
        }
        match self.transform.feed(bytes) {
            Ok(out) => {
                if let Some(observation) = &mut self.observation {
                    observation.facts.response_bytes += out.len() as u64;
                    let count = observation.facts.response_bytes;
                    observation.live_update(move |record| {
                        record.response_bytes = count;
                        record.response_bytes_downstream = Some(count);
                    });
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

    fn finish_decoder(&mut self) -> Result<Option<Bytes>, ()> {
        let Some(mut decoder) = self.decoder.take() else {
            return Ok(None);
        };
        let decoded = decoder.finish().map_err(|_| ())?;
        self.decoded_bytes += decoded.len() as u64;
        if let Some(observation) = &mut self.observation {
            observation.facts.response_bytes_upstream =
                Some(self.upstream_bytes.load(Ordering::Relaxed));
            observation.facts.response_bytes_decoded = Some(self.decoded_bytes);
        }
        if decoded.is_empty() {
            return Ok(None);
        }
        let out = self.scan(&Bytes::from(decoded));
        if self.failed {
            return Err(());
        }
        Ok(out)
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
            let completed = self
                .scanner
                .as_ref()
                .is_some_and(|scanner| scanner.terminal)
                && observation.facts.outcome == Outcome::Success;
            if !self.finished && !completed {
                observation.facts.outcome = Outcome::ClientDisconnected;
                observation.facts.error_class = Some(ErrorClass::ClientDisconnected);
            }
            if !self.attempt_finished {
                observation.attempt_finished();
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn converted_body(
    prefix: Option<Bytes>,
    tail: Option<Bytes>,
    body: Option<UpstreamBody>,
    scanner: Option<Scanner>,
    decoder: Option<StreamDecoder>,
    upstream_bytes: Arc<AtomicU64>,
    decoded_bytes: u64,
    transform: StreamConverter,
    mut observation: Observation,
) -> Body {
    observation.facts.response_bytes_upstream = Some(upstream_bytes.load(Ordering::Relaxed));
    observation.facts.response_bytes_decoded = Some(decoded_bytes);
    let state = ConvertedState {
        prefix,
        tail,
        body,
        scanner,
        decoder,
        upstream_bytes,
        decoded_bytes,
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
                    let decoded = match state.decoder.as_mut() {
                        Some(decoder) => match decoder.push(&bytes) {
                            Ok(decoded) => decoded,
                            Err(_) => {
                                state.failed = true;
                                state.finished = true;
                                if let Some(observation) = &mut state.observation {
                                    observation.fail(ErrorClass::UpstreamStreamError);
                                }
                                return Some((
                                    Err(StreamFailure(ErrorClass::UpstreamStreamError)),
                                    state,
                                ));
                            }
                        },
                        None => bytes.to_vec(),
                    };
                    state.decoded_bytes += decoded.len() as u64;
                    state
                        .observation
                        .as_mut()
                        .unwrap()
                        .facts
                        .response_bytes_upstream =
                        Some(state.upstream_bytes.load(Ordering::Relaxed));
                    state
                        .observation
                        .as_mut()
                        .unwrap()
                        .facts
                        .response_bytes_decoded = Some(state.decoded_bytes);
                    let decoded = Bytes::from(decoded);
                    if let Some(out) = state.scan(&decoded) {
                        return Some((Ok(out), state));
                    }
                }
                Some(Ok(None)) => {
                    state.body = None;
                    match state.finish_decoder() {
                        Ok(Some(out)) => return Some((Ok(out), state)),
                        Ok(None) => {}
                        Err(_) => {
                            state.failed = true;
                            state.finished = true;
                            if let Some(observation) = &mut state.observation {
                                observation.fail(ErrorClass::UpstreamStreamError);
                            }
                            return Some((
                                Err(StreamFailure(ErrorClass::UpstreamStreamError)),
                                state,
                            ));
                        }
                    }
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
                    match state.finish_decoder() {
                        Ok(Some(out)) => return Some((Ok(out), state)),
                        Ok(None) => {}
                        Err(_) => {
                            state.failed = true;
                            state.finished = true;
                            if let Some(observation) = &mut state.observation {
                                observation.fail(ErrorClass::UpstreamStreamError);
                            }
                            return Some((
                                Err(StreamFailure(ErrorClass::UpstreamStreamError)),
                                state,
                            ));
                        }
                    }
                    if let Some(out) = state.finish() {
                        return Some((Ok(out), state));
                    }
                }
            }
        }
    }))
}
