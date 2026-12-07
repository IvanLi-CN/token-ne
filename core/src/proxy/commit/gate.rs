use super::body::{Committed, Gate, UpstreamBody, observed_body};
use super::observation::{Kind, Observation};
use super::usage::{UsageTokens, response_usage};
use crate::compression::{
    ContentEncoding, StreamDecoder, decode_bytes, downstream_accepts, parse_content_encoding,
};
use crate::config::{ErrorClass, Limits};
use crate::proxy::attempt::{Failure, UpstreamResponse};
use crate::proxy::conversion::{self, Direction, StreamConverter};
use crate::proxy::sse::{Mode, PRECOMMIT_LIMIT, Scanner, upstream_error_detail};
use axum::{
    body::{Body, Bytes},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::Response,
};
use serde_json::Value;
use std::borrow::Cow;
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};

const NONSTREAM_LIMIT: usize = 1024 * 1024;

pub(in crate::proxy) fn observe_terminal(
    mut response: Response,
    observation: Observation,
) -> Response {
    let upstream_bytes = observation.facts.response_bytes_upstream.unwrap_or(0);
    let body = std::mem::replace(response.body_mut(), Body::empty());
    *response.body_mut() = observed_body(
        body,
        observation,
        None,
        true,
        None,
        Arc::new(AtomicU64::new(upstream_bytes)),
        0,
        false,
        None,
    );
    response
}

struct StreamSetup {
    bodyless: bool,
    forward_raw: bool,
    upstream_encoding: ContentEncoding,
    decoder: Option<StreamDecoder>,
    scan_decoder: Option<StreamDecoder>,
}

struct ScannedStream {
    prefix: Vec<u8>,
    tail: Option<Bytes>,
    finished: bool,
    decoded_total: u64,
}

fn stream_decoder(encoding: ContentEncoding) -> Result<Option<StreamDecoder>, Failure> {
    if encoding.is_identity() {
        return Ok(None);
    }
    StreamDecoder::new(encoding)
        .map(Some)
        .map_err(|_| Failure::fixed(StatusCode::BAD_GATEWAY, "upstream_encoding_error"))
}

#[allow(clippy::too_many_arguments)]
pub(in crate::proxy) async fn gate(
    mut upstream: UpstreamResponse,
    observation: &mut Observation,
    limits: &Limits,
    scan_stream: bool,
    normalize_error: bool,
    kind: Kind,
    downstream_headers: &HeaderMap,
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
    let active_conversion = conversion.filter(|_| upstream.status.is_success());
    if let Some(direction) = active_conversion
        && !scan_stream
    {
        return converted_buffered(
            &mut upstream,
            observation,
            limits,
            kind,
            downstream_headers,
            direction,
        )
        .await;
    }
    let mut scanner = scan_stream.then(|| Scanner::new_with_limit(mode, limit));
    let StreamSetup {
        bodyless,
        forward_raw,
        upstream_encoding,
        mut decoder,
        mut scan_decoder,
    } = match prepare_stream(
        &upstream,
        observation,
        downstream_headers,
        active_conversion,
        normalize_error,
    ) {
        Ok(setup) => setup,
        Err(failure) => return Gate::Failed(failure),
    };
    let upstream_bytes = upstream.body.bytes_read();
    let ScannedStream {
        mut prefix,
        tail,
        finished,
        decoded_total,
    } = match scan_stream_body(
        &mut upstream.body,
        observation,
        &mut decoder,
        &mut scan_decoder,
        &mut scanner,
        limit,
        forward_raw,
    )
    .await
    {
        Ok(scanned) => scanned,
        Err(failure) => return Gate::Failed(failure),
    };

    if finished && scanner.is_none() {
        let value = json_body_value(&prefix, forward_raw, upstream_encoding, limit);
        if let Err(failure) = apply_inspection(
            &mut prefix,
            &mut upstream.headers,
            value.as_ref(),
            observation,
            kind,
            upstream.status,
            normalize_error,
        ) {
            return Gate::Failed(failure);
        }
    } else if normalize_error {
        return Gate::Failed(Failure::fixed(
            StatusCode::BAD_GATEWAY,
            crate::proxy::attempt::PROTOCOL_ERROR,
        ));
    }

    if finished {
        observation.attempt_finished();
    }
    // The gate decoder consumed prefix/tail for pre-commit scanning. A fresh
    // decoder lets the response scanner replay the whole raw stream exactly once.
    let committed_scan_decoder = match stream_decoder(if forward_raw {
        upstream_encoding
    } else {
        ContentEncoding::Identity
    }) {
        Ok(decoder) => decoder,
        Err(failure) => return Gate::Failed(failure),
    };
    let mut headers = response_headers(&upstream.headers, forward_raw && !bodyless);
    let mut transform = None;
    if let Some(direction) = active_conversion {
        let mut converter = StreamConverter::new(direction.response());
        match converter.feed(&prefix) {
            Ok(converted) => prefix = converted,
            Err(_) => {
                return Gate::Failed(Failure::fixed(
                    StatusCode::BAD_GATEWAY,
                    crate::proxy::attempt::PROTOCOL_ERROR,
                ));
            }
        }
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/event-stream"),
        );
        transform = Some(converter);
    }
    let committed_decoded = if transform.is_some() || normalize_error {
        decoded_total
    } else {
        0
    };
    Gate::Ready(Box::new(Committed {
        status: upstream.status,
        headers,
        prefix: (!prefix.is_empty()).then(|| Bytes::from(prefix)),
        tail,
        body: (!finished).then_some(upstream.body),
        scanner,
        decoder,
        scan_decoder: committed_scan_decoder,
        upstream_bytes,
        decoded_bytes: committed_decoded,
        track_upstream: transform.is_none() && !normalize_error,
        transform,
    }))
}

/// Buffers a successful response body so a protocol conversion can rewrite it
/// before commit. Terminal: every outcome is returned as a `Gate`.
async fn converted_buffered(
    upstream: &mut UpstreamResponse,
    observation: &mut Observation,
    limits: &Limits,
    kind: Kind,
    downstream_headers: &HeaderMap,
    direction: Direction,
) -> Gate {
    let body_limit = limits.max_request_body_bytes as usize;
    let upstream_bytes = upstream.body.bytes_read();
    let encoding = parse_content_encoding(&upstream.headers).unwrap_or(ContentEncoding::Identity);
    if !downstream_accepts(downstream_headers, ContentEncoding::Identity) {
        return Gate::Failed(Failure {
            class: ErrorClass::LocalValidationError,
            status: StatusCode::NOT_ACCEPTABLE,
            code: "not_acceptable",
            retry: false,
            rewrite: false,
            upstream: None,
        });
    }
    let mut decoder = match stream_decoder(encoding) {
        Ok(decoder) => decoder,
        Err(failure) => return Gate::Failed(failure),
    };
    let mut body = Vec::new();
    let mut decoded_total = 0_u64;
    loop {
        match upstream.body.next().await {
            Ok(Some(bytes)) => {
                let decoded = match decoder.as_mut() {
                    Some(decoder) => match decoder.push(&bytes) {
                        Ok(decoded) => decoded,
                        Err(_) => {
                            return Gate::Failed(Failure {
                                retry: true,
                                ..Failure::fixed(StatusCode::BAD_GATEWAY, "upstream_encoding_error")
                            });
                        }
                    },
                    None => bytes.to_vec(),
                };
                decoded_total += decoded.len() as u64;
                if body.len() + decoded.len() > body_limit {
                    return Gate::Failed(Failure::fixed(
                        StatusCode::BAD_GATEWAY,
                        crate::proxy::attempt::PROTOCOL_ERROR,
                    ));
                }
                body.extend_from_slice(&decoded);
            }
            Ok(None) => break,
            Err(error) => return Gate::Failed(error),
        }
    }
    if let Some(decoder) = decoder.as_mut() {
        match decoder.finish() {
            Ok(decoded) => {
                decoded_total += decoded.len() as u64;
                body.extend_from_slice(&decoded);
            }
            Err(_) => {
                return Gate::Failed(Failure {
                    retry: true,
                    ..Failure::fixed(StatusCode::BAD_GATEWAY, "upstream_encoding_error")
                });
            }
        }
    }
    observation.facts.response_content_encoding_upstream = Some(encoding.as_str().to_owned());
    observation.facts.response_content_encoding_downstream =
        Some(ContentEncoding::Identity.as_str().to_owned());
    observation.facts.response_compression_mode = Some(
        if encoding.is_identity() {
            "identity"
        } else {
            "decoded"
        }
        .to_owned(),
    );
    observation.facts.response_bytes_decoded = Some(decoded_total);
    let Ok(value) = serde_json::from_slice::<Value>(&body) else {
        return Gate::Failed(Failure::fixed(
            StatusCode::BAD_GATEWAY,
            crate::proxy::attempt::PROTOCOL_ERROR,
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
            crate::proxy::attempt::PROTOCOL_ERROR,
        ));
    };
    let Ok(bytes) = serde_json::to_vec(&converted) else {
        return Gate::Failed(Failure::fixed(
            StatusCode::BAD_GATEWAY,
            crate::proxy::attempt::PROTOCOL_ERROR,
        ));
    };
    let mut headers = response_headers(&upstream.headers, false);
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    observation.facts.response_bytes_upstream = Some(upstream_bytes.load(Ordering::Relaxed));
    observation.attempt_finished();
    Gate::Ready(Box::new(Committed {
        status: upstream.status,
        headers,
        prefix: Some(Bytes::from(bytes)),
        tail: None,
        body: None,
        scanner: None,
        decoder: None,
        scan_decoder: None,
        upstream_bytes,
        decoded_bytes: 0,
        track_upstream: false,
        transform: None,
    }))
}

/// Resolves encoding policy for the streaming path and records the initial
/// encoding facts that later chunks stream through `live_update`.
fn prepare_stream(
    upstream: &UpstreamResponse,
    observation: &mut Observation,
    downstream_headers: &HeaderMap,
    active_conversion: Option<Direction>,
    normalize_error: bool,
) -> Result<StreamSetup, Failure> {
    // 204/304 没有响应体；上游即使误带 Content-Encoding 也不得启动解码或
    // 因下游拒绝 identity 而返回 406。
    let bodyless = matches!(
        upstream.status,
        StatusCode::NO_CONTENT | StatusCode::NOT_MODIFIED
    );
    let upstream_encoding = if bodyless {
        ContentEncoding::Identity
    } else {
        parse_content_encoding(&upstream.headers).unwrap_or(ContentEncoding::Identity)
    };
    let identity_ok = bodyless || downstream_accepts(downstream_headers, ContentEncoding::Identity);
    let encoding_ok = downstream_accepts(downstream_headers, upstream_encoding);
    // 协议转换必须在解码后的 JSON/SSE 上进行；不能把上游压缩字节直接改写。
    let forward_raw = active_conversion.is_none() && !normalize_error && encoding_ok;
    if !forward_raw && !identity_ok {
        return Err(Failure {
            class: ErrorClass::LocalValidationError,
            status: StatusCode::NOT_ACCEPTABLE,
            code: "not_acceptable",
            retry: false,
            rewrite: false,
            upstream: None,
        });
    }
    let decoder = if forward_raw {
        None
    } else {
        stream_decoder(upstream_encoding)?
    };
    let scan_decoder = if forward_raw {
        stream_decoder(upstream_encoding)?
    } else {
        None
    };
    observation.facts.response_content_encoding_upstream =
        Some(upstream_encoding.as_str().to_owned());
    observation.facts.response_content_encoding_downstream = Some(
        if forward_raw {
            upstream_encoding.as_str()
        } else {
            ContentEncoding::Identity.as_str()
        }
        .to_owned(),
    );
    observation.facts.response_compression_mode = Some(
        if upstream_encoding.is_identity() {
            "identity"
        } else if forward_raw {
            "passthrough"
        } else {
            "decoded"
        }
        .to_owned(),
    );
    let live_encoding = (
        upstream_encoding.as_str().to_owned(),
        if forward_raw {
            upstream_encoding.as_str().to_owned()
        } else {
            ContentEncoding::Identity.as_str().to_owned()
        },
        observation
            .facts
            .response_compression_mode
            .clone()
            .unwrap_or_default(),
    );
    observation.live_update(move |record| {
        record.response_content_encoding_upstream = Some(live_encoding.0.clone());
        record.response_content_encoding_downstream = Some(live_encoding.1.clone());
        record.response_compression_mode = Some(live_encoding.2.clone());
    });
    Ok(StreamSetup {
        bodyless,
        forward_raw,
        upstream_encoding,
        decoder,
        scan_decoder,
    })
}

/// Pre-commit scan loop: forwards up to the inspect limit, keeps the tail, and
/// drains decoder state when the upstream body ends.
async fn scan_stream_body(
    upstream: &mut UpstreamBody,
    observation: &mut Observation,
    decoder: &mut Option<StreamDecoder>,
    scan_decoder: &mut Option<StreamDecoder>,
    scanner: &mut Option<Scanner>,
    limit: usize,
    forward_raw: bool,
) -> Result<ScannedStream, Failure> {
    let upstream_bytes = upstream.bytes_read();
    let mut decoded_total = 0_u64;
    let mut prefix = Vec::new();
    let mut tail = None;
    let finished = loop {
        let raw = match upstream.next().await {
            Ok(Some(bytes)) => bytes,
            Ok(None) => break true,
            Err(error) => return Err(error),
        };
        observation.facts.response_bytes_upstream = Some(upstream_bytes.load(Ordering::Relaxed));
        let decoded = match decoder.as_mut() {
            Some(decoder) => match decoder.push(&raw) {
                Ok(decoded) => Some(decoded),
                Err(_) => {
                    return Err(Failure {
                        retry: true,
                        ..Failure::fixed(StatusCode::BAD_GATEWAY, "upstream_encoding_error")
                    });
                }
            },
            None => None,
        };
        let scan_bytes: Cow<'_, [u8]> = match scan_decoder.as_mut() {
            Some(decoder) => match decoder.push(&raw) {
                Ok(decoded) => Cow::Owned(decoded),
                Err(_) => {
                    return Err(Failure {
                        retry: true,
                        ..Failure::fixed(StatusCode::BAD_GATEWAY, "upstream_encoding_error")
                    });
                }
            },
            None => Cow::Borrowed(decoded.as_deref().unwrap_or(raw.as_ref())),
        };
        decoded_total += scan_bytes.len() as u64;
        observation.facts.response_bytes_decoded = Some(decoded_total);
        observation.facts.response_bytes_upstream = Some(upstream_bytes.load(Ordering::Relaxed));
        let available = limit.saturating_sub(prefix.len());
        let within = scan_bytes.len().min(available);
        let forward: &[u8] = if forward_raw {
            raw.as_ref()
        } else {
            decoded.as_deref().unwrap_or(raw.as_ref())
        };
        let forward_within = forward.len().min(available);
        if let Some(scanner) = scanner.as_mut() {
            let scan = scanner.scan(&scan_bytes[..within], true);
            if scan.semantic {
                observation.semantic();
            }
            if scan.error {
                if !scan.semantic && !scan.overflow {
                    observation.set_upstream_error(scan.error_detail);
                    return Err(Failure::transport(ErrorClass::UpstreamStreamError));
                }
                observation.fail_with_upstream(ErrorClass::UpstreamStreamError, scan.error_detail);
            }
            observation.facts.usage = scanner.usage;
            observation.facts.stream_events_seen |= scanner.saw_data;
            if scan.semantic || scan.overflow || within == available {
                prefix.extend_from_slice(&forward[..forward_within]);
                tail = (forward_within < forward.len()).then(|| {
                    if forward_raw {
                        raw.slice(forward_within..)
                    } else {
                        Bytes::copy_from_slice(&forward[forward_within..])
                    }
                });
                break false;
            }
        } else if forward_within < forward.len() {
            prefix.extend_from_slice(&forward[..forward_within]);
            tail = Some(if forward_raw {
                raw.slice(forward_within..)
            } else {
                Bytes::copy_from_slice(&forward[forward_within..])
            });
            break false;
        }
        prefix.extend_from_slice(forward);
    };

    if finished && let Some(decoder) = decoder.as_mut().or(scan_decoder.as_mut()) {
        let decoded = match decoder.finish() {
            Ok(decoded) => decoded,
            Err(_) => {
                return Err(Failure {
                    retry: true,
                    ..Failure::fixed(StatusCode::BAD_GATEWAY, "upstream_encoding_error")
                });
            }
        };
        if !decoded.is_empty() {
            decoded_total += decoded.len() as u64;
            observation.facts.response_bytes_decoded = Some(decoded_total);
            if !forward_raw {
                prefix.extend_from_slice(&decoded);
            }
            if let Some(scanner) = scanner.as_mut() {
                let scan = scanner.scan(&decoded, true);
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
    }

    Ok(ScannedStream {
        prefix,
        tail,
        finished,
        decoded_total,
    })
}

/// Decodes the committed buffer (when forwarding raw compressed bytes) and
/// parses it as JSON for usage/error inspection.
fn json_body_value(
    prefix: &[u8],
    forward_raw: bool,
    encoding: ContentEncoding,
    limit: usize,
) -> Option<Value> {
    if forward_raw && !encoding.is_identity() {
        decode_bytes(prefix, encoding, limit)
            .ok()
            .and_then(|decoded| serde_json::from_slice::<Value>(&decoded).ok())
    } else {
        serde_json::from_slice::<Value>(prefix).ok()
    }
}

/// Applies the non-scanned finalize step: error normalization or usage parsing,
/// failing when a required normalized error is missing.
pub(super) fn apply_inspection(
    prefix: &mut Vec<u8>,
    headers: &mut HeaderMap,
    value: Option<&Value>,
    observation: &mut Observation,
    kind: Kind,
    status: StatusCode,
    normalize_error: bool,
) -> Result<(), Failure> {
    if normalize_error {
        observation.set_upstream_error(upstream_error_detail(value));
        let Some(normalized) = value.and_then(normalize_openai_error) else {
            return Err(Failure::fixed(
                StatusCode::BAD_GATEWAY,
                crate::proxy::attempt::PROTOCOL_ERROR,
            ));
        };
        *prefix = normalized;
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
    } else if let Some(value) = value {
        if !status.is_success() {
            observation.set_upstream_error(upstream_error_detail(Some(value)));
        }
        if status == StatusCode::OK && transient_json_error(value) {
            // The failure is retryable. Do not mark the request as failed here;
            // terminal_failure records the class if no candidate remains, and
            // prepare clears the detail before a successful retry.
            observation.set_upstream_error(upstream_error_detail(Some(value)));
            return Err(Failure::transport(ErrorClass::UpstreamHttpError));
        }
        observation.facts.usage = match kind {
            Kind::Images => UsageTokens::from_image_usage(&value["usage"]),
            Kind::Responses => response_usage(value),
            Kind::Chat | Kind::Embeddings => UsageTokens::from_json(&value["usage"]),
        };
    }
    Ok(())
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

pub(super) fn response_headers(incoming: &HeaderMap, preserve_encoding: bool) -> HeaderMap {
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
                    | "set-cookie"
                    | "server"
                    | "location"
                    | "x-request-id"
            ) && (preserve_encoding || !matches!(name, "content-length" | "content-encoding"))
                && !name.starts_with("proxy-")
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
