//! 单次尝试、重试、SSE 和提交策略由后续 forwarding 模块使用这些基础函数。
use super::{compat, egress};
use crate::config::{
    AuthStyle, ConfigError, EgressProxy, Upstream, ValidationOptions, blocked_insecure_ip,
    public_ip, validate_upstream_url,
};
use axum::http::{HeaderMap, HeaderName, HeaderValue, header};
use std::{net::SocketAddr, time::Duration};

pub fn control_client() -> Result<reqwest::Client, reqwest::Error> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
}
pub fn target_url(
    upstream: &Upstream,
    path: &str,
    query: Option<&str>,
    options: &ValidationOptions,
) -> Result<url::Url, ConfigError> {
    let base = validate_upstream_url(&upstream.base_url, options)?;
    if !forwardable_path(path) {
        return Err(ConfigError("request.path".into()));
    }
    // `/v1/images/variations` 是退役端点，路由层直接返回 410；这里也不授予可转发资格，
    // 保证任何路径上都不会把它发往上游。
    // Stored base URLs may still end in the implicit version segment.
    let mut base = base;
    let has_trailing_v1 = base
        .path_segments()
        .is_some_and(|mut segments| segments.rfind(|segment| !segment.is_empty()) == Some("v1"));
    if has_trailing_v1 {
        base.path_segments_mut()
            .map_err(|_| ConfigError("upstreams.base_url".into()))?
            .pop_if_empty()
            .pop();
    }
    let mut url = url::Url::parse(&format!("{}{}", base.as_str().trim_end_matches('/'), path))
        .map_err(|_| ConfigError("upstreams.base_url".into()))?;
    url.set_query(query);
    Ok(url)
}

/// The default endpoint paths plus validated preset overrides. An override
/// still has to look like a path, and the retired variations endpoint never
/// gains forwarding eligibility. The host only ever comes from `base_url`.
fn forwardable_path(path: &str) -> bool {
    matches!(
        path,
        "/v1/chat/completions"
            | "/v1/responses"
            | "/v1/embeddings"
            | "/v1/images/generations"
            | "/v1/images/edits"
    ) || (compat::valid_endpoint_path(path) && path != "/v1/images/variations")
}
/// 每次尝试先解析、检查全部地址，再把结果固定到此客户端，避免 DNS rebinding。
pub async fn client_for(
    upstream: &Upstream,
    proxy: Option<&EgressProxy>,
    options: &ValidationOptions,
) -> Result<reqwest::Client, ConfigError> {
    let connect = Duration::from_millis(upstream.connect_timeout_ms.unwrap_or(10000));
    // 代理尝试走远端 DNS：不解析上游域名，主机名经 SOCKS5h 交给 Xray 后再解析。
    if let Some(proxy) = proxy {
        return egress::proxied_client(&proxy.endpoint, connect)
            .map_err(|_| ConfigError("upstreams.client".into()));
    }
    let url = validate_upstream_url(&upstream.base_url, options)?;
    let host = url.host_str().unwrap_or_default().trim_matches(['[', ']']);
    let port = url
        .port_or_known_default()
        .ok_or_else(|| ConfigError("upstreams.port".into()))?;
    let addresses: Vec<SocketAddr> = tokio::net::lookup_host((host, port))
        .await
        .map_err(|_| ConfigError("upstreams.dns".into()))?
        .collect();
    let blocked = |ip: std::net::IpAddr| {
        if options.allow_insecure_upstreams {
            blocked_insecure_ip(ip)
        } else {
            !public_ip(ip)
        }
    };
    if addresses.is_empty() || addresses.iter().any(|a| blocked(a.ip())) {
        return Err(ConfigError("upstreams.address".into()));
    }
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(connect)
        .resolve_to_addrs(host, &addresses)
        .build()
        .map_err(|_| ConfigError("upstreams.client".into()))
}
pub fn request_headers(
    incoming: &HeaderMap,
    upstream: &Upstream,
    request_id: &str,
    session_value: Option<&str>,
) -> Result<HeaderMap, ConfigError> {
    let connection: Vec<_> = incoming
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(','))
        .map(|s| s.trim().to_ascii_lowercase())
        .collect();
    let mut headers = HeaderMap::new();
    for (name, value) in incoming {
        let n = name.as_str();
        if matches!(
            n,
            "connection"
                | "keep-alive"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
                | "host"
                | "content-length"
                | "authorization"
                | "cookie"
                | "x-api-key"
                | "api-key"
                | "x-goog-api-key"
                | "accept-encoding"
                | "content-encoding"
                | "origin"
                | "referer"
        ) || n.starts_with("proxy-")
            || n.starts_with("x-token-ne-")
            || connection.iter().any(|v| v == n)
        {
            continue;
        }
        headers.append(name.clone(), value.clone());
    }
    // Static gateway headers override the downstream value of the same name,
    // but never credentials, framing or token-ne control headers.
    if let Some(compatibility) = &upstream.compatibility {
        for (name, value) in &compatibility.request_headers {
            let name = HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| ConfigError("upstreams.compatibility.request_headers".into()))?;
            if compat::forbidden_header(name.as_str()) {
                return Err(ConfigError(
                    "upstreams.compatibility.request_headers".into(),
                ));
            }
            let value = HeaderValue::from_str(value)
                .map_err(|_| ConfigError("upstreams.compatibility.request_headers".into()))?;
            headers.insert(name, value);
        }
        if let (Some(header), Some(value)) = (&compatibility.session_header, session_value) {
            let name = HeaderName::from_bytes(header.name.as_bytes())
                .map_err(|_| ConfigError("upstreams.compatibility.session_header".into()))?;
            if compat::forbidden_session_header(name.as_str()) {
                return Err(ConfigError("upstreams.compatibility.session_header".into()));
            }
            let value = HeaderValue::from_str(value)
                .map_err(|_| ConfigError("upstreams.compatibility.session_header".into()))?;
            headers.insert(name, value);
        }
    }
    headers.insert(
        header::ACCEPT_ENCODING,
        header::HeaderValue::from_static("gzip, deflate, zstd"),
    );
    headers.insert(
        "x-request-id",
        request_id
            .parse()
            .map_err(|_| ConfigError("request_id".into()))?,
    );
    // Auth is written last and always wins.
    let (name, value) = match upstream.auth_style {
        AuthStyle::Bearer => ("authorization", format!("Bearer {}", upstream.api_key)),
        AuthStyle::ApiKey => ("x-api-key", upstream.api_key.clone()),
    };
    headers.insert(
        name,
        value
            .parse()
            .map_err(|_| ConfigError("upstreams.api_key".into()))?,
    );
    Ok(headers)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{
        Compatibility, RequestCompressionAlgorithm, SessionHeader, SessionHeaderSource,
    };
    use std::collections::BTreeMap;

    fn upstream() -> Upstream {
        Upstream {
            id: "0193f0c2-7b1a-7c3e-9f00-000000000002".into(),
            name: "upstream".into(),
            base_url: "https://api.example.com".into(),
            auth_style: AuthStyle::Bearer,
            api_key: "sk-secret".into(),
            enabled: true,
            tier: None,
            connect_timeout_ms: None,
            first_byte_timeout_ms: None,
            idle_timeout_ms: None,
            wire_protocol: None,
            egress_proxy_id: None,
            egress_proxy_ids: Vec::new(),
            egress_selection: crate::config::EgressSelection::Sticky,
            request_compression_algorithm: RequestCompressionAlgorithm::Identity,
            image_max_attempts: 1,
            compatibility: None,
        }
    }

    #[test]
    fn compatibility_headers_cannot_restore_origin() {
        let mut upstream = upstream();
        upstream.compatibility = Some(Compatibility {
            request_headers: BTreeMap::from([("Origin".into(), "https://admin.example".into())]),
            ..Default::default()
        });
        let error = request_headers(&HeaderMap::new(), &upstream, "req", None).unwrap_err();
        assert_eq!(error.0, "upstreams.compatibility.request_headers");
    }

    #[test]
    fn origin_and_referer_are_not_forwarded() {
        let mut incoming = HeaderMap::new();
        incoming.insert("origin", "https://admin.example".parse().unwrap());
        incoming.insert(
            "referer",
            "https://admin.example/upstreams".parse().unwrap(),
        );
        let headers = request_headers(&incoming, &upstream(), "req", None).unwrap();
        assert!(!headers.contains_key("origin"));
        assert!(!headers.contains_key("referer"));
    }

    #[test]
    fn compatibility_headers_never_override_auth() {
        let mut incoming = HeaderMap::new();
        incoming.insert("x-title", "downstream".parse().unwrap());
        let mut upstream = upstream();
        upstream.compatibility = Some(Compatibility {
            request_headers: BTreeMap::from([("X-Title".into(), "token-ne".into())]),
            session_header: Some(SessionHeader {
                name: "x-opencode-session".into(),
                source: SessionHeaderSource::Affinity,
                hash: false,
            }),
            ..Default::default()
        });
        let headers = request_headers(&incoming, &upstream, "req", Some("session")).unwrap();
        assert_eq!(headers["x-title"], "token-ne");
        assert_eq!(headers["x-opencode-session"], "session");
        assert_eq!(headers["authorization"], "Bearer sk-secret");
        assert_eq!(headers["x-request-id"], "req");

        // A forbidden name fails closed even if a bad snapshot slips past
        // control-plane validation.
        upstream.compatibility.as_mut().unwrap().request_headers =
            BTreeMap::from([("Authorization".into(), "Bearer attacker".into())]);
        assert!(request_headers(&incoming, &upstream, "req", None).is_err());
    }

    #[test]
    fn target_url_accepts_validated_overrides_only() {
        let upstream = upstream();
        let options = ValidationOptions::default();
        assert_eq!(
            target_url(&upstream, "/chat/completions", None, &options)
                .unwrap()
                .as_str(),
            "https://api.example.com/chat/completions"
        );
        assert_eq!(
            target_url(&upstream, "/v1/chat/completions", None, &options)
                .unwrap()
                .as_str(),
            "https://api.example.com/v1/chat/completions"
        );
        for invalid in [
            "/v1/../admin",
            "/v1/images/variations",
            "https://evil.example",
        ] {
            assert!(
                target_url(&upstream, invalid, None, &options).is_err(),
                "forwarded {invalid}"
            );
        }
    }
}
