use super::{body::PreparedBody, commit::UpstreamBody, upstream};
use crate::config::{EgressProxy, ErrorClass, Upstream, ValidationOptions};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use std::{error::Error, time::Duration};
use tokio::time::{Instant, timeout, timeout_at};

pub(super) const UNAVAILABLE: &str = "upstream_unavailable";
pub(super) const PROTOCOL_ERROR: &str = "upstream_protocol_error";

pub(super) struct Failure {
    pub class: ErrorClass,
    pub status: StatusCode,
    pub code: &'static str,
    pub retry: bool,
    pub rewrite: bool,
    /// Real upstream HTTP status when the gateway synthesizes a different
    /// downstream status. `None` for transport failures and pass-through.
    pub upstream: Option<u16>,
}

impl Failure {
    pub fn transport(class: ErrorClass) -> Self {
        Self {
            class,
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: UNAVAILABLE,
            retry: true,
            rewrite: true,
            upstream: None,
        }
    }

    pub fn fixed(status: StatusCode, code: &'static str) -> Self {
        Self {
            class: ErrorClass::UpstreamHttpError,
            status,
            code,
            retry: false,
            rewrite: false,
            upstream: None,
        }
    }

    /// A synthesized downstream status that still knows the real upstream one;
    /// the usage event records it in `status_rewritten_from`.
    pub fn fixed_from(status: StatusCode, code: &'static str, upstream: u16) -> Self {
        Self {
            upstream: Some(upstream),
            ..Self::fixed(status, code)
        }
    }

    pub fn deadline() -> Self {
        Self {
            class: ErrorClass::Aborted,
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: UNAVAILABLE,
            retry: false,
            rewrite: false,
            upstream: None,
        }
    }
}

/// 一次尝试的目标上游与它绑定的可用出站代理。
#[derive(Clone, Copy)]
pub(super) struct Route<'a> {
    pub upstream: &'a Upstream,
    pub proxy: Option<&'a EgressProxy>,
}

pub(super) struct UpstreamResponse {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: UpstreamBody,
}

pub(super) struct SendRequest<'a> {
    pub route: Route<'a>,
    pub options: &'a ValidationOptions,
    pub path: &'a str,
    pub query: Option<&'a str>,
    pub incoming: &'a HeaderMap,
    pub request_id: &'a str,
    pub session_value: Option<&'a str>,
    pub body: PreparedBody,
    pub deadline: Instant,
    pub first_byte: Duration,
    pub idle: Duration,
}

pub(super) async fn send(request: SendRequest<'_>) -> Result<UpstreamResponse, Failure> {
    let SendRequest {
        route,
        options,
        path,
        query,
        incoming,
        request_id,
        session_value,
        body,
        deadline,
        first_byte,
        idle,
    } = request;
    let Route {
        upstream: target,
        proxy,
    } = route;
    timeout_at(deadline, async {
        let url = upstream::target_url(target, path, query, options)
            .map_err(|_| Failure::fixed(StatusCode::BAD_GATEWAY, PROTOCOL_ERROR))?;
        let mut headers = upstream::request_headers(incoming, target, request_id, session_value)
            .map_err(|_| Failure::fixed(StatusCode::INTERNAL_SERVER_ERROR, "internal_error"))?;
        headers.insert(
            axum::http::header::CONTENT_LENGTH,
            HeaderValue::from(body.bytes.len()),
        );
        if !body.encoding.is_identity()
            && let Ok(value) = body.encoding.as_str().parse()
        {
            headers.insert(axum::http::header::CONTENT_ENCODING, value);
        }
        if let Some(content_type) = &body.content_type
            && let Ok(value) = content_type.parse()
        {
            headers.insert(axum::http::header::CONTENT_TYPE, value);
        }
        let connect = Duration::from_millis(target.connect_timeout_ms.unwrap_or(10_000));
        // 直连在构造客户端时解析并固定地址；代理只解析 Xray 端点，上游域名留给隧道。
        let client = timeout(connect, upstream::client_for(target, proxy, options))
            .await
            .map_err(|_| Failure::transport(ErrorClass::DnsError))?
            .map_err(|error| {
                if proxy.is_some() {
                    Failure::transport(ErrorClass::ConnectError)
                } else if error.0 == "upstreams.dns" {
                    Failure::transport(ErrorClass::DnsError)
                } else {
                    Failure::fixed(StatusCode::BAD_GATEWAY, PROTOCOL_ERROR)
                }
            })?;

        // A non-clonable body prevents the HTTP client replaying the POST on protocol NACKs.
        let body = reqwest::Body::wrap_stream(futures_util::stream::once(async {
            Ok::<_, std::convert::Infallible>(body.bytes)
        }));
        let response = timeout(
            first_byte,
            client.post(url).headers(headers).body(body).send(),
        )
        .await
        .map_err(|_| Failure::transport(ErrorClass::FirstByteTimeout))?
        .map_err(|e| Failure::transport(transport_class(&e)))?;

        let status = response.status();
        let headers = response.headers().clone();
        let body = UpstreamBody::new(response, idle, deadline);
        Ok(UpstreamResponse {
            status,
            headers,
            body,
        })
    })
    .await
    .unwrap_or_else(|_| Err(Failure::deadline()))
}

fn transport_class(error: &reqwest::Error) -> ErrorClass {
    let mut cause = error.source();
    while let Some(source) = cause {
        if source.is::<rustls::Error>()
            || source.downcast_ref::<std::io::Error>().is_some_and(|io| {
                io.get_ref()
                    .is_some_and(|inner| inner.is::<rustls::Error>())
            })
        {
            return ErrorClass::TlsError;
        }
        cause = source.source();
    }
    if error.is_timeout() && !error.is_connect() {
        ErrorClass::FirstByteTimeout
    } else {
        ErrorClass::ConnectError
    }
}
