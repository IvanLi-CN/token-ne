use axum::{
    Router,
    body::{Body, to_bytes},
    extract::State,
    http::{HeaderMap, HeaderValue, Request, StatusCode, header},
    response::IntoResponse,
    routing::post,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use token_ne_core::{
    affinity::AffinityRuntime,
    compression::{ContentEncoding, decode_bytes, encode_bytes},
    config::RequestCompressionLevel,
    config::{Config, ValidationOptions},
    proxy::commit::ForwardingObserver,
    server::{ServerState, router as core_router},
    state::{ConfigSource, CoreState, SignatureMode, StateOptions},
    telemetry::ControlPlane,
};
use tower::ServiceExt;

const INSTANCE: &str = "0193f0c2-7b1a-7c3e-9f00-000000000002";

fn configured(base_url: String) -> Arc<CoreState> {
    configured_with(base_url, |_| {})
}

fn configured_with(base_url: String, mutate: impl FnOnce(&mut Value)) -> Arc<CoreState> {
    configured_with_validation(base_url, true, mutate)
}

fn configured_with_validation(
    base_url: String,
    allow_insecure: bool,
    mutate: impl FnOnce(&mut Value),
) -> Arc<CoreState> {
    let validation = ValidationOptions {
        allow_insecure_upstreams: allow_insecure,
    };
    let mut config: Value =
        serde_json::from_slice(include_bytes!("../../../docs/fixtures/config.v1.json")).unwrap();
    config["downstream_keys"][0]["sha256"] = hex::encode(Sha256::digest(b"test-key")).into();
    config["upstreams"][0]["base_url"] = base_url.clone().into();
    let mut second = config["upstreams"][0].clone();
    second["id"] = "0193f0c2-7b1a-7c3e-9f00-000000000005".into();
    second["name"] = "second".into();
    config["upstreams"].as_array_mut().unwrap().push(second);
    let mut capability = config["upstream_models"][0].clone();
    capability["upstream_id"] = "0193f0c2-7b1a-7c3e-9f00-000000000005".into();
    capability["upstream_model_id"] = "gpt-5-2026-xx".into();
    config["upstream_models"]
        .as_array_mut()
        .unwrap()
        .push(capability.clone());
    let mut third = config["upstreams"][0].clone();
    third["id"] = "0193f0c2-7b1a-7c3e-9f00-000000000006".into();
    third["name"] = "third".into();
    config["upstreams"].as_array_mut().unwrap().push(third);
    capability["upstream_id"] = "0193f0c2-7b1a-7c3e-9f00-000000000006".into();
    config["upstream_models"]
        .as_array_mut()
        .unwrap()
        .push(capability);
    mutate(&mut config);
    let state = CoreState::new(
        INSTANCE.into(),
        StateOptions {
            validation,
            signature_mode: SignatureMode::Warn,
            ..StateOptions::default()
        },
    );
    let config =
        Config::parse(&serde_json::to_vec(&config).unwrap(), INSTANCE, &validation).unwrap();
    state
        .apply(
            &serde_json::to_vec(&config).unwrap(),
            ConfigSource::ControlPlane,
            None,
        )
        .unwrap();
    state
}

async fn upstream(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{address}")
}

fn downstream(body: Value) -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri("/v1/chat/completions?trace=1")
        .header("authorization", "Bearer test-key")
        .header("content-type", "application/json")
        .header("x-api-key", "downstream-secret")
        .header("x-goog-api-key", "google-secret")
        .header("api-key", "another-secret")
        .header("x-token-ne-no-status-rewrite", "1")
        .body(Body::from(serde_json::to_vec(&body).unwrap()))
        .unwrap()
}

async fn respond(router: Router, body: Value) -> axum::response::Response {
    router.oneshot(downstream(body)).await.unwrap()
}

async fn retrying_target(
    statuses: Vec<StatusCode>,
    retry_after: Option<&'static str>,
    body: &'static str,
    content_type: &'static str,
) -> (String, Arc<AtomicUsize>) {
    let count = Arc::new(AtomicUsize::new(0));
    let counter = count.clone();
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let index = counter.fetch_add(1, Ordering::SeqCst);
            let status = statuses.get(index).copied().unwrap_or(StatusCode::OK);
            let mut response = (
                status,
                [(axum::http::header::CONTENT_TYPE, content_type)],
                body,
            )
                .into_response();
            if let Some(value) = retry_after {
                response
                    .headers_mut()
                    .insert(axum::http::header::RETRY_AFTER, value.parse().unwrap());
            }
            async move { response }
        }),
    ))
    .await;
    (target, count)
}

#[tokio::test]
async fn retries_503_then_forwards_unchanged_success_and_rewrites_request_once() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let seen = attempts.clone();
    let target = upstream(
        Router::new().route(
            "/v1/chat/completions",
            post(
                move |State(counter): State<Arc<AtomicUsize>>, request: Request<Body>| async move {
                    let attempt = counter.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(request.uri().query(), Some("trace=1"));
                    assert_eq!(request.headers()["authorization"], "Bearer sk-example");
                    for name in ["x-api-key", "api-key", "x-goog-api-key"] {
                        assert!(!request.headers().contains_key(name));
                    }
                    let bytes = to_bytes(request.into_body(), 1024).await.unwrap();
                    let json: Value = serde_json::from_slice(&bytes).unwrap();
                    assert_eq!(json["model"], "gpt-5-2026-xx");
                    assert_eq!(json["extra"], json!({"preserve": true}));
                    if attempt == 0 {
                        (StatusCode::SERVICE_UNAVAILABLE, "try again").into_response()
                    } else {
                        (
                            StatusCode::OK,
                            [(axum::http::header::CONTENT_TYPE, "application/json")],
                            "{\"id\":\"raw\",\"usage\":{\"total_tokens\":9}}",
                        )
                            .into_response()
                    }
                },
            )
            .with_state(seen),
        ),
    )
    .await;
    let response = respond(
        core_router(ServerState::new(configured(target), "control".into())),
        json!({"model":"gpt-5","stream":false,"extra":{"preserve":true}}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["x-token-ne-attempts"], "2");
    let bytes = to_bytes(response.into_body(), 1024).await.unwrap();
    assert_eq!(&bytes[..], br#"{"id":"raw","usage":{"total_tokens":9}}"#);
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn compatibility_applies_path_headers_and_a_stable_session_across_retries() {
    let attempts = Arc::new(AtomicUsize::new(0));
    type Captured = (Option<String>, Option<String>, Option<String>, Value);
    let seen: Arc<Mutex<Vec<Captured>>> = Arc::new(Mutex::new(Vec::new()));
    let counter = attempts.clone();
    let recorder = seen.clone();
    let target = upstream(Router::new().route(
        // The preset path, not the default `/v1/chat/completions`.
        "/chat/completions",
        post(move |request: Request<Body>| {
            let attempt = counter.fetch_add(1, Ordering::SeqCst);
            let headers = request.headers().clone();
            async move {
                let bytes = to_bytes(request.into_body(), 1024).await.unwrap();
                let body: Value = serde_json::from_slice(&bytes).unwrap();
                recorder.lock().unwrap().push((
                    headers
                        .get("x-title")
                        .and_then(|value| value.to_str().ok())
                        .map(str::to_owned),
                    headers
                        .get("x-opencode-session")
                        .and_then(|value| value.to_str().ok())
                        .map(str::to_owned),
                    headers
                        .get("authorization")
                        .and_then(|value| value.to_str().ok())
                        .map(str::to_owned),
                    body,
                ));
                if attempt == 0 {
                    (StatusCode::SERVICE_UNAVAILABLE, "try again").into_response()
                } else {
                    (
                        StatusCode::OK,
                        [(axum::http::header::CONTENT_TYPE, "application/json")],
                        "{\"id\":\"raw\",\"usage\":{\"total_tokens\":9}}",
                    )
                        .into_response()
                }
            }
        }),
    ))
    .await;
    let state = configured_with(target, |config| {
        for feature in [
            "upstream_endpoint_paths",
            "upstream_request_headers",
            "upstream_body_defaults",
            "upstream_rewrite_ops",
            "upstream_session_header",
        ] {
            config["features"][feature] = json!(true);
        }
        // Every candidate carries the same preset data: the retry switches
        // upstreams and must still derive the same session value.
        for upstream in config["upstreams"].as_array_mut().unwrap() {
            upstream["compatibility"] = json!({
                "endpoint_paths": {"chat_completions": "/chat/completions"},
                "request_headers": {"X-Title": "token-ne"},
                "body_defaults": {"temperature": 0.2},
                "rewrite_ops": [{"op": "set", "path": "/compat_marker", "value": "once"}],
                "session_header": {
                    "name": "x-opencode-session",
                    "source": "affinity",
                    "hash": true
                }
            });
        }
    });
    let response = respond(
        core_router(ServerState::new(state, "control".into())),
        json!({"model":"gpt-5","stream":false,"prompt_cache_key":"conv-1"}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["x-token-ne-attempts"], "2");
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 2);
    for (title, session, auth, body) in seen.iter() {
        assert_eq!(title.as_deref(), Some("token-ne"));
        assert_eq!(auth.as_deref(), Some("Bearer sk-example"));
        let session = session.as_ref().expect("derived session header");
        assert_eq!(session.len(), 32);
        assert!(session.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_eq!(body["temperature"], 0.2);
        assert_eq!(body["compat_marker"], "once");
    }
    assert_eq!(seen[0].1, seen[1].1, "retries reuse the same session value");
    assert_eq!(seen[0].3["temperature"], 0.2);
    assert_eq!(seen[1].3["temperature"], 0.2);
    assert_eq!(seen[0].3["compat_marker"], "once");
    assert_eq!(seen[1].3["compat_marker"], "once");
}

#[tokio::test]
async fn uuid_session_header_is_stable_across_retries() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let seen: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
    let counter = attempts.clone();
    let recorder = seen.clone();
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(move |headers: HeaderMap| {
            let attempt = counter.fetch_add(1, Ordering::SeqCst);
            recorder.lock().unwrap().push(
                headers
                    .get("x-session")
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_owned),
            );
            async move {
                if attempt == 0 {
                    (StatusCode::SERVICE_UNAVAILABLE, "try again").into_response()
                } else {
                    (
                        StatusCode::OK,
                        [(axum::http::header::CONTENT_TYPE, "application/json")],
                        "{\"id\":\"raw\"}",
                    )
                        .into_response()
                }
            }
        }),
    ))
    .await;
    let state = configured_with(target, |config| {
        config["features"]["upstream_session_header"] = json!(true);
        for upstream in config["upstreams"].as_array_mut().unwrap() {
            upstream["compatibility"] = json!({
                "session_header": {
                    "name": "x-session",
                    "source": "uuid",
                    "hash": false
                }
            });
        }
    });
    let response = respond(
        core_router(ServerState::new(state, "control".into())),
        json!({"model":"gpt-5","stream":false}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 2);
    let first = seen[0].as_ref().expect("first session header");
    let second = seen[1].as_ref().expect("second session header");
    assert_eq!(first, second, "retries reuse the request UUID");
    assert_eq!(first.len(), 36);
    assert!(first.contains('-'));
}

#[tokio::test]
async fn retries_corrupt_compressed_response_before_commit() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let counter = attempts.clone();
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let attempt = counter.fetch_add(1, Ordering::SeqCst);
            async move {
                if attempt == 0 {
                    (
                        StatusCode::OK,
                        [
                            (header::CONTENT_TYPE, "application/json"),
                            (header::CONTENT_ENCODING, "gzip"),
                        ],
                        b"not-gzip".to_vec(),
                    )
                        .into_response()
                } else {
                    (
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, "application/json")],
                        r#"{"id":"recovered"}"#,
                    )
                        .into_response()
                }
            }
        }),
    ))
    .await;
    let response = respond(
        core_router(ServerState::new(configured(target), "control".into())),
        json!({"model":"gpt-5"}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["x-token-ne-attempts"], "2");
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn bodyless_response_with_encoding_is_not_decoded() {
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            (StatusCode::NO_CONTENT, [(header::CONTENT_ENCODING, "gzip")]).into_response()
        }),
    ))
    .await;
    let response = respond(
        core_router(ServerState::new(configured(target), "control".into())),
        json!({"model":"gpt-5"}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(!response.headers().contains_key(header::CONTENT_ENCODING));
}

#[tokio::test]
async fn terminal_failure_preserves_upstream_bytes() {
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            (
                StatusCode::BAD_REQUEST,
                [(header::CONTENT_TYPE, "text/plain")],
                "bad-json",
            )
                .into_response()
        }),
    ))
    .await;
    type Observed = (Option<u64>, Option<u64>, Option<u16>);
    let captured: Arc<Mutex<Option<Observed>>> = Arc::new(Mutex::new(None));
    let sink = captured.clone();
    let app = core_router(
        ServerState::new(configured(target), "control".into()).with_forwarding_observer(Arc::new(
            move |facts: &token_ne_core::proxy::commit::ForwardingFacts| {
                *sink.lock().unwrap() = Some((
                    facts.response_bytes_upstream,
                    facts.response_bytes_decoded,
                    facts.status,
                ));
            },
        )),
    );
    let response = app
        .oneshot(downstream(json!({"model":"gpt-5"})))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    let _ = to_bytes(response.into_body(), 1024).await.unwrap();
    let observed = captured.lock().unwrap().take().expect("observer called");
    assert_eq!(observed.0, Some(8));
    assert_eq!(observed.1, Some(8));
    assert_eq!(observed.2, Some(502));
}

#[tokio::test]
async fn compressed_sse_is_decoded_and_semantically_scanned() {
    let sse = b": ping\r\nevent: message\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\r\n\r\ndata: {\"choices\":[],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1,\"total_tokens\":2}}\r\n\r\ndata: [DONE]\r\n\r\n".to_vec();
    let encoded = encode_bytes(&sse, ContentEncoding::Gzip, RequestCompressionLevel::Fast).unwrap();
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let encoded = encoded.clone();
            async move {
                (
                    StatusCode::OK,
                    [
                        (header::CONTENT_TYPE, "text/event-stream"),
                        (header::CONTENT_ENCODING, "gzip"),
                    ],
                    encoded,
                )
            }
        }),
    ))
    .await;
    let captured: Arc<Mutex<Option<Option<u64>>>> = Arc::new(Mutex::new(None));
    let sink = captured.clone();
    let app = core_router(
        ServerState::new(configured(target), "control".into()).with_forwarding_observer(Arc::new(
            move |facts: &token_ne_core::proxy::commit::ForwardingFacts| {
                *sink.lock().unwrap() = Some(facts.usage.and_then(|usage| usage.total));
            },
        )),
    );
    let response = app
        .oneshot(downstream(json!({"model":"gpt-5","stream":true})))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["x-token-ne-attempts"], "1");
    assert_eq!(
        to_bytes(response.into_body(), 4096).await.unwrap().as_ref(),
        &sse[..]
    );
    assert_eq!(captured.lock().unwrap().take(), Some(Some(2)));
}

#[tokio::test]
async fn rejects_when_downstream_accepts_no_available_encoding() {
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            (
                StatusCode::OK,
                [(header::CONTENT_ENCODING, "gzip")],
                b"unused".to_vec(),
            )
                .into_response()
        }),
    ))
    .await;
    let mut request = downstream(json!({"model":"gpt-5"}));
    request.headers_mut().insert(
        header::ACCEPT_ENCODING,
        "identity;q=0, gzip;q=0".parse().unwrap(),
    );
    let response = core_router(ServerState::new(configured(target), "control".into()))
        .oneshot(request)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_ACCEPTABLE);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(body["error"]["code"], "not_acceptable");
}

#[tokio::test]
async fn rejects_unsupported_encoding_chain_after_retry_exhaustion() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let counter = attempts.clone();
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let _ = counter.fetch_add(1, Ordering::SeqCst);
            async move {
                (
                    StatusCode::OK,
                    [(header::CONTENT_ENCODING, "gzip, br")],
                    b"unused".to_vec(),
                )
                    .into_response()
            }
        }),
    ))
    .await;
    let response = respond(
        core_router(ServerState::new(configured(target), "control".into())),
        json!({"model":"gpt-5"}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(response.headers()["x-token-ne-attempts"], "3");
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(body["error"]["code"], "upstream_encoding_error");
    assert_eq!(attempts.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn rejects_unsupported_downstream_request_encoding() {
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "unexpected") }),
    ))
    .await;
    let mut request = downstream(json!({"model":"gpt-5"}));
    request
        .headers_mut()
        .insert(header::CONTENT_ENCODING, "br".parse().unwrap());
    let response = core_router(ServerState::new(configured(target), "control".into()))
        .oneshot(request)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn rejects_non_utf8_downstream_content_encoding() {
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "unexpected") }),
    ))
    .await;
    let mut request = downstream(json!({"model":"gpt-5"}));
    request.headers_mut().insert(
        header::CONTENT_ENCODING,
        HeaderValue::from_bytes(b"\xff").unwrap(),
    );
    let response = core_router(ServerState::new(configured(target), "control".into()))
        .oneshot(request)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn rejects_oversized_decoded_request_body() {
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "unexpected") }),
    ))
    .await;
    let state = configured_with(target, |config| {
        config["limits"]["max_request_body_bytes"] = 128.into();
    });
    let encoded = encode_bytes(
        &[b'a'; 200],
        ContentEncoding::Gzip,
        RequestCompressionLevel::Fast,
    )
    .unwrap();
    let mut request = downstream(json!({"model":"gpt-5"}));
    request
        .headers_mut()
        .insert(header::CONTENT_ENCODING, "gzip".parse().unwrap());
    *request.body_mut() = Body::from(encoded);
    let response = core_router(ServerState::new(state, "control".into()))
        .oneshot(request)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn raw_sse_is_identical_after_commit_and_stays_streaming() {
    let sse = b": ping\r\nevent: message\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\r\n\r\ndata: [DONE]\r\n\r\n".to_vec();
    let returned = sse.clone();
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let bytes = returned.clone();
            async move {
                (
                    StatusCode::OK,
                    [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                    bytes,
                )
            }
        }),
    ))
    .await;
    let response = respond(
        core_router(ServerState::new(configured(target), "control".into())),
        json!({"model":"gpt-5","stream":true}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["x-token-ne-attempts"], "1");
    let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
    assert_eq!(&bytes[..], &sse[..]);
}

#[tokio::test]
async fn retry_after_is_preserved_on_rewritten_429() {
    let (target, count) = retrying_target(
        vec![StatusCode::TOO_MANY_REQUESTS; 3],
        Some("0"),
        r#"{"error":{"message":"busy","type":"rate_limit_error","code":"rate_limit_exceeded"}}"#,
        "application/json",
    )
    .await;
    let mut downstream = downstream(json!({"model":"gpt-5"}));
    downstream
        .headers_mut()
        .remove("x-token-ne-no-status-rewrite");
    let response = core_router(ServerState::new(configured(target), "control".into()))
        .oneshot(downstream)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.headers()["retry-after"], "0");
    assert_eq!(response.headers()["x-token-ne-attempts"], "3");
    assert_eq!(count.load(Ordering::SeqCst), 3);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1024).await.unwrap()).unwrap();
    assert_eq!(body["error"]["code"], "upstream_rate_limited");
}

#[tokio::test]
async fn opted_out_429_reaches_the_client_with_its_body() {
    let (target, count) = retrying_target(
        vec![StatusCode::TOO_MANY_REQUESTS; 3],
        Some("0"),
        r#"{"error":{"message":"busy","type":"rate_limit_error","code":"rate_limit_exceeded"}}"#,
        "application/json",
    )
    .await;
    // The default downstream() opts out of status rewriting, so once the retries
    // are exhausted the upstream 429 is the response: same status, same body.
    let response = respond(
        core_router(ServerState::new(configured(target), "control".into())),
        json!({"model":"gpt-5"}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1024).await.unwrap()).unwrap();
    assert_eq!(body["error"]["code"], "rate_limit_exceeded");
    assert_eq!(count.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn opted_out_5xx_reaches_the_client_with_its_body() {
    let (target, count) = retrying_target(
        vec![StatusCode::SERVICE_UNAVAILABLE; 3],
        None,
        r#"{"error":{"message":"down","type":"server_error","code":"overloaded"}}"#,
        "application/json",
    )
    .await;
    // Same rule as the 429 case: without a matching rewrite rule the upstream
    // 5xx is the response, so its body must survive the retry loop.
    let response = respond(
        core_router(ServerState::new(configured(target), "control".into())),
        json!({"model":"gpt-5"}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1024).await.unwrap()).unwrap();
    assert_eq!(body["error"]["code"], "overloaded");
    assert_eq!(count.load(Ordering::SeqCst), 3);
}

// REQ-RD-008 / docs/errors.md: a transport failure that never received a
// usable upstream body must not claim an upstream HTTP status. The control
// plane rejects that combination with a 422 and the core drops the event, so
// the failure would vanish from usage entirely.
#[tokio::test]
async fn mid_body_timeout_on_a_2xx_records_no_upstream_status() {
    let target =
        upstream(Router::new().route(
            "/v1/chat/completions",
            post(|| async {
                let first = futures_util::stream::once(async {
                    Ok::<_, std::convert::Infallible>(axum::body::Bytes::from_static(b"{\"ok\":"))
                });
                let stream = futures_util::StreamExt::chain(
                    first,
                    futures_util::stream::pending::<
                        Result<axum::body::Bytes, std::convert::Infallible>,
                    >(),
                );
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "application/json")],
                    Body::from_stream(stream),
                )
            }),
        ))
        .await;
    type Observed = (Option<u16>, Option<String>);
    let captured: Arc<Mutex<Option<Observed>>> = Arc::new(Mutex::new(None));
    let sink = captured.clone();
    let app = core_router(
        ServerState::new(
            configured_with(target, |config| {
                // Every candidate must time out quickly: a retry moves to the
                // next upstream, and the default five-minute idle would
                // otherwise stall the test on the second attempt.
                for upstream in config["upstreams"].as_array_mut().unwrap() {
                    upstream["idle_timeout_ms"] = json!(100);
                }
            }),
            "control".into(),
        )
        .with_forwarding_observer(Arc::new(
            move |facts: &token_ne_core::proxy::commit::ForwardingFacts| {
                *sink.lock().unwrap() = Some((
                    facts.status_rewritten_from,
                    facts
                        .error_class
                        .as_ref()
                        .map(|class| class.as_str().to_owned()),
                ));
            },
        )),
    );
    let response = app
        .oneshot(downstream(json!({"model":"gpt-5"})))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let _ = to_bytes(response.into_body(), 1024).await.unwrap();
    let observed = captured.lock().unwrap().take().expect("observer called");
    assert_eq!(
        observed.1.as_deref(),
        Some("idle_timeout"),
        "the stalled body must be an idle timeout: {observed:?}"
    );
    assert_eq!(
        observed.0, None,
        "a transport failure must not claim an upstream status"
    );
}

// The class gate sits on two write sites. The opt-out stall test above settles
// through terminal_failure's else branch because the shipped policy has no rule
// for a transport class; this one injects such a rule so a matched failure takes
// the *rewrite* branch, which is the other site and the one no test reached.
#[tokio::test]
async fn mid_body_timeout_with_a_matching_rule_records_no_upstream_status() {
    let target =
        upstream(Router::new().route(
            "/v1/chat/completions",
            post(|| async {
                let first = futures_util::stream::once(async {
                    Ok::<_, std::convert::Infallible>(axum::body::Bytes::from_static(b"{\"ok\":"))
                });
                let stream = futures_util::StreamExt::chain(
                    first,
                    futures_util::stream::pending::<
                        Result<axum::body::Bytes, std::convert::Infallible>,
                    >(),
                );
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "application/json")],
                    Body::from_stream(stream),
                )
            }),
        ))
        .await;
    type Observed = (Option<u16>, Option<String>, Option<String>);
    let captured: Arc<Mutex<Option<Observed>>> = Arc::new(Mutex::new(None));
    let sink = captured.clone();
    // Dropping the opt-out is what lets a rule match, so the failure settles
    // through the rewrite branch rather than the else branch.
    let mut downstream = downstream(json!({"model":"gpt-5"}));
    downstream
        .headers_mut()
        .remove("x-token-ne-no-status-rewrite");
    let app = core_router(
        ServerState::new(
            configured_with(target, |config| {
                for upstream in config["upstreams"].as_array_mut().unwrap() {
                    upstream["idle_timeout_ms"] = json!(100);
                }
                // The fixture has rules for 429 and 408/5xx only, so a stall on
                // a 2xx reaches no rule. This one matches the class alone, which
                // is what routes the failure through the rewrite branch.
                config["status_rewrite"]["rules"] = json!([{
                    "id": "stalled-body",
                    "match": {
                        "committed": false,
                        "retry_exhausted": true,
                        "error_class": ["idle_timeout"],
                    },
                    "response": {
                        "status": 503,
                        "code": "upstream_unavailable",
                        "message": "stalled",
                        "retryable": true,
                    },
                }]);
            }),
            "control".into(),
        )
        .with_forwarding_observer(Arc::new(
            move |facts: &token_ne_core::proxy::commit::ForwardingFacts| {
                *sink.lock().unwrap() = Some((
                    facts.status_rewritten_from,
                    facts
                        .error_class
                        .as_ref()
                        .map(|class| class.as_str().to_owned()),
                    facts.rewritten_code.clone(),
                ));
            },
        )),
    );
    let response = app.oneshot(downstream).await.unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let _ = to_bytes(response.into_body(), 1024).await.unwrap();
    let observed = captured.lock().unwrap().take().expect("observer called");
    assert_eq!(
        observed.1.as_deref(),
        Some("idle_timeout"),
        "the stalled body must be an idle timeout: {observed:?}"
    );
    assert_eq!(
        observed.0, None,
        "the rewrite branch must not claim an upstream status either"
    );
    // A matched rule is what makes this the rewrite branch; the else branch
    // never sets the code.
    assert_eq!(
        observed.2.as_deref(),
        Some("upstream_unavailable"),
        "{observed:?}"
    );
}

#[tokio::test]
async fn bad_request_is_not_retried_and_normalizes_error_shape() {
    let (target, count) = retrying_target(
        vec![StatusCode::BAD_REQUEST],
        None,
        r#"{"error":{"message":"bad input","type":"invalid_request_error"}}"#,
        "application/json",
    )
    .await;
    let response = respond(
        core_router(ServerState::new(configured(target), "control".into())),
        json!({"model":"gpt-5"}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(count.load(Ordering::SeqCst), 1);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1024).await.unwrap()).unwrap();
    assert!(body["error"]["param"].is_null());
    assert!(body["error"]["code"].is_null());
}

#[tokio::test]
async fn precommit_sse_error_retries_and_nonsemantic_bytes_are_preserved() {
    let count = Arc::new(AtomicUsize::new(0));
    let counter = count.clone();
    let target = upstream(Router::new().route("/v1/chat/completions", post(move || {
        let attempt = counter.fetch_add(1, Ordering::SeqCst);
        async move {
            if attempt == 0 {
                (StatusCode::OK, [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                 b"event: error\ndata: {\"type\":\"error\",\"error\":{}}\n\n".to_vec())
            } else {
                (StatusCode::OK, [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                 b": ping\r\nevent: message\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\r\n\r\n".to_vec())
            }
        }
    }))).await;
    let response = respond(
        core_router(ServerState::new(configured(target), "control".into())),
        json!({"model":"gpt-5","stream":true}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["x-token-ne-attempts"], "2");
    let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
    assert_eq!(&bytes[..], b": ping\r\nevent: message\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\r\n\r\n");
    assert_eq!(count.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn connection_failure_is_reported_and_rewritten() {
    let target = "http://127.0.0.1:1".to_string();
    let mut downstream = downstream(json!({"model":"gpt-5"}));
    downstream
        .headers_mut()
        .remove("x-token-ne-no-status-rewrite");
    let response = core_router(ServerState::new(configured(target), "control".into()))
        .oneshot(downstream)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(
        !response
            .headers()
            .contains_key("x-token-ne-upstream-status")
    );
}

#[tokio::test]
async fn first_byte_timeout_uses_next_candidate_before_commit() {
    let slow = upstream(Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            (StatusCode::OK, r#"{"ok":true}"#)
        }),
    ))
    .await;
    let fast = upstream(Router::new().route(
        "/v1/chat/completions",
        post(|| async { (StatusCode::OK, r#"{"ok":true}"#) }),
    ))
    .await;
    let mut config: Value =
        serde_json::from_slice(include_bytes!("../../../docs/fixtures/config.v1.json")).unwrap();
    config["downstream_keys"][0]["sha256"] = hex::encode(Sha256::digest(b"test-key")).into();
    let mut first = config["upstreams"][0].clone();
    first["base_url"] = slow.into();
    first["first_byte_timeout_ms"] = 100.into();
    let mut second = first.clone();
    second["id"] = "0193f0c2-7b1a-7c3e-9f00-000000000005".into();
    second["name"] = "fast".into();
    second["base_url"] = fast.into();
    second["first_byte_timeout_ms"] = 2000.into();
    config["upstreams"] = json!([first, second]);
    let mut mapping = config["upstream_models"][0].clone();
    mapping["upstream_id"] = "0193f0c2-7b1a-7c3e-9f00-000000000005".into();
    mapping["upstream_model_id"] = "gpt-5-2026-xx".into();
    config["upstream_models"]
        .as_array_mut()
        .unwrap()
        .push(mapping);

    let state = CoreState::new(
        INSTANCE.into(),
        StateOptions {
            validation: ValidationOptions {
                allow_insecure_upstreams: true,
            },
            signature_mode: SignatureMode::Warn,
            ..StateOptions::default()
        },
    );
    let validation = ValidationOptions {
        allow_insecure_upstreams: true,
    };
    let validated =
        Config::parse(&serde_json::to_vec(&config).unwrap(), INSTANCE, &validation).unwrap();
    state
        .apply(
            &serde_json::to_vec(&validated).unwrap(),
            ConfigSource::ControlPlane,
            None,
        )
        .unwrap();
    let response = respond(
        core_router(ServerState::new(state, "control".into())),
        json!({"model":"gpt-5"}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["x-token-ne-attempts"], "2");
}

#[tokio::test]
async fn compresses_upstream_request_and_decodes_compressed_response() {
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(|request: Request<Body>| async move {
            assert_eq!(request.headers()[header::CONTENT_ENCODING], "gzip");
            let raw = to_bytes(request.into_body(), 1 << 20).await.unwrap();
            let decoded = decode_bytes(&raw, ContentEncoding::Gzip, 1 << 20).unwrap();
            let json: Value = serde_json::from_slice(&decoded).unwrap();
            assert_eq!(json["model"], "gpt-5-2026-xx");
            let payload = br#"{"id":"ok","usage":{"total_tokens":3}}"#;
            let encoded = encode_bytes(
                payload,
                ContentEncoding::Gzip,
                RequestCompressionLevel::Fast,
            )
            .unwrap();
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, "application/json"),
                    (header::CONTENT_ENCODING, "gzip"),
                ],
                encoded,
            )
        }),
    ))
    .await;
    let state = configured_with(target, |config| {
        config["features"]["http_compression"] = true.into();
        for upstream in config["upstreams"].as_array_mut().unwrap() {
            upstream["request_compression_algorithm"] = "gzip".into();
        }
        config["request_compression_level"] = "fast".into();
        for capability in config["upstream_models"].as_array_mut().unwrap() {
            if capability["model_id"] == "gpt-5" {
                capability["upstream_model_id"] = "gpt-5-2026-xx".into();
            }
        }
    });
    type Observed = (
        u64,
        Option<u64>,
        Option<u64>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<u64>,
        u64,
        Option<u64>,
        Option<u64>,
    );
    let captured: Arc<Mutex<Option<Observed>>> = Arc::new(Mutex::new(None));
    let sink = captured.clone();
    let app = core_router(
        ServerState::new(state, "control".into()).with_forwarding_observer(Arc::new(
            move |facts: &token_ne_core::proxy::commit::ForwardingFacts| {
                *sink.lock().unwrap() = Some((
                    facts.request_bytes as u64,
                    facts.request_bytes_decoded,
                    facts.request_bytes_upstream,
                    facts.request_compression_algorithm.clone(),
                    facts.response_content_encoding_upstream.clone(),
                    facts.response_compression_mode.clone(),
                    facts.usage.and_then(|usage| usage.total),
                    facts.response_bytes,
                    facts.response_bytes_decoded,
                    facts.response_bytes_upstream,
                ));
            },
        )),
    );
    let body = serde_json::json!({"model":"gpt-5","messages":[]}).to_string();
    let compressed = encode_bytes(
        body.as_bytes(),
        ContentEncoding::Zstd,
        RequestCompressionLevel::Fast,
    )
    .unwrap();
    let compressed_len = compressed.len() as u64;

    let request = Request::builder()
        .method("POST")
        .uri("/v1/chat/completions")
        .header(header::AUTHORIZATION, "Bearer test-key")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "zstd")
        .header(header::ACCEPT_ENCODING, "gzip")
        .body(Body::from(compressed))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CONTENT_ENCODING], "gzip");
    let raw = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    let decoded = decode_bytes(&raw, ContentEncoding::Gzip, 1 << 20).unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&decoded).unwrap()["id"],
        "ok"
    );
    let observed = captured.lock().unwrap().take().unwrap();
    assert_eq!(observed.0, compressed_len);
    assert_eq!(observed.1, Some((body.len() + 8) as u64));
    assert!(observed.2.is_some_and(|bytes| bytes > 0));
    assert_eq!(observed.3.as_deref(), Some("gzip"));
    assert_eq!(observed.4.as_deref(), Some("gzip"));
    assert_eq!(observed.5.as_deref(), Some("passthrough"));
    assert_eq!(observed.6, Some(3));
    assert_eq!(observed.8, Some(38));
    assert_eq!(observed.7, observed.9.unwrap_or_default());
    assert!(observed.9.is_some_and(|bytes| bytes > 38));

    let request = Request::builder()
        .method("POST")
        .uri("/v1/chat/completions")
        .header(header::AUTHORIZATION, "Bearer test-key")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "zstd")
        .body(Body::from(
            encode_bytes(
                body.as_bytes(),
                ContentEncoding::Zstd,
                RequestCompressionLevel::Fast,
            )
            .unwrap(),
        ))
        .unwrap();
    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response.headers().get(header::CONTENT_ENCODING).is_none());
    let raw = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&raw).unwrap()["id"], "ok");
    let observed = captured.lock().unwrap().take().unwrap();
    assert_eq!(observed.7, 38);
    assert_eq!(observed.8, Some(38));
    assert!(observed.9.is_some_and(|bytes| bytes > 38));
}

#[tokio::test]
async fn retries_rewrite_the_mapped_model_on_every_attempt() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let counter = attempts.clone();
    let target = upstream(
        Router::new().route(
            "/v1/chat/completions",
            post(
                move |State(counter): State<Arc<AtomicUsize>>, request: Request<Body>| async move {
                    let attempt = counter.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(request.headers()[header::CONTENT_ENCODING], "gzip");
                    let raw = to_bytes(request.into_body(), 1 << 20).await.unwrap();
                    let decoded = decode_bytes(&raw, ContentEncoding::Gzip, 1 << 20).unwrap();
                    let json: Value = serde_json::from_slice(&decoded).unwrap();
                    assert_eq!(json["model"], "gpt-5-2026-xx");
                    if attempt == 0 {
                        (StatusCode::SERVICE_UNAVAILABLE, "retry").into_response()
                    } else {
                        (
                            StatusCode::OK,
                            [(header::CONTENT_TYPE, "application/json")],
                            r#"{"id":"retried"}"#,
                        )
                            .into_response()
                    }
                },
            )
            .with_state(counter),
        ),
    )
    .await;
    let state = configured_with(target, |config| {
        config["features"]["http_compression"] = true.into();
        for upstream in config["upstreams"].as_array_mut().unwrap() {
            upstream["request_compression_algorithm"] = "gzip".into();
        }
        config["request_compression_level"] = "fast".into();
        for capability in config["upstream_models"].as_array_mut().unwrap() {
            if capability["model_id"] == "gpt-5" {
                capability["upstream_model_id"] = "gpt-5-2026-xx".into();
            }
        }
    });
    let response = respond(
        core_router(ServerState::new(state, "control".into())),
        json!({"model":"gpt-5"}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["x-token-ne-attempts"], "2");
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
}

// REQ-RD-008: the rewrite path must capture the upstream structured error,
// because the synthesized 503 never exposes the upstream body to the client.
#[tokio::test]
async fn rewritten_429_captures_upstream_error_detail() {
    let (target, _count) = retrying_target(
        vec![StatusCode::TOO_MANY_REQUESTS; 3],
        Some("0"),
        r#"{"error":{"message":"slow down","type":"rate_limit_error","code":"gateway_concurrency_limit"}}"#,
        "application/json",
    )
    .await;
    type Observed = (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<u16>,
        Option<u16>,
    );
    let captured: Arc<Mutex<Option<Observed>>> = Arc::new(Mutex::new(None));
    let sink = captured.clone();
    let mut downstream = downstream(json!({"model":"gpt-5"}));
    downstream
        .headers_mut()
        .remove("x-token-ne-no-status-rewrite");
    let response = core_router(
        ServerState::new(configured(target), "control".into()).with_forwarding_observer(Arc::new(
            move |facts: &token_ne_core::proxy::commit::ForwardingFacts| {
                *sink.lock().unwrap() = Some((
                    facts.upstream_error_code.clone(),
                    facts.upstream_error_type.clone(),
                    facts.upstream_error_message.clone(),
                    facts.status,
                    facts.status_rewritten_from,
                ));
            },
        )),
    )
    .oneshot(downstream)
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let _ = to_bytes(response.into_body(), 1024).await.unwrap();
    let observed = captured.lock().unwrap().take().expect("observer called");
    assert_eq!(observed.0.as_deref(), Some("gateway_concurrency_limit"));
    assert_eq!(observed.1.as_deref(), Some("rate_limit_error"));
    assert_eq!(observed.2.as_deref(), Some("slow down"));
    assert_eq!(observed.3, Some(503));
    assert_eq!(observed.4, Some(429));
}

// A normalized upstream error replaces the body the upstream sent, so this is
// the last point its wire bytes exist. Without them the transfer view reports
// 未记录 for a response that was in fact read, which is what a 4xx upstream
// produced on 89% of a production week.
#[tokio::test]
async fn normalized_upstream_error_records_wire_bytes() {
    let (target, _count) = retrying_target(
        vec![StatusCode::TOO_MANY_REQUESTS; 3],
        Some("0"),
        r#"{"error":{"message":"slow down","type":"rate_limit_error","code":"gateway_concurrency_limit"}}"#,
        "application/json",
    )
    .await;
    type Observed = (Option<u64>, Option<u64>);
    let captured: Arc<Mutex<Option<Observed>>> = Arc::new(Mutex::new(None));
    let sink = captured.clone();
    let mut downstream = downstream(json!({"model":"gpt-5"}));
    downstream
        .headers_mut()
        .remove("x-token-ne-no-status-rewrite");
    let response = core_router(
        ServerState::new(configured(target), "control".into()).with_forwarding_observer(Arc::new(
            move |facts: &token_ne_core::proxy::commit::ForwardingFacts| {
                *sink.lock().unwrap() =
                    Some((facts.response_bytes_upstream, facts.response_bytes_decoded));
            },
        )),
    )
    .oneshot(downstream)
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let _ = to_bytes(response.into_body(), 1024).await.unwrap();
    let observed = captured.lock().unwrap().take().expect("observer called");
    assert!(
        observed.0.is_some_and(|bytes| bytes > 0),
        "the upstream wire bytes of a normalized error must be recorded, got {:?}",
        observed.0
    );
    assert!(
        observed.1.is_some_and(|bytes| bytes > 0),
        "the decoded size of a normalized error must be recorded, got {:?}",
        observed.1
    );
}

// REQ-RD-008: a body that cannot be decoded must not report a decoded size.
// `0 B` would read as a successful decode to zero, which the transfer view
// presents as a real fact about the leg.
#[tokio::test]
async fn undecodable_upstream_error_body_reports_no_decoded_size() {
    const BODY: &str = "not gzip at all";
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            (
                StatusCode::TOO_MANY_REQUESTS,
                [
                    (header::CONTENT_TYPE, "application/json"),
                    (header::CONTENT_ENCODING, "gzip"),
                ],
                BODY,
            )
                .into_response()
        }),
    ))
    .await;
    type Observed = (Option<u64>, Option<u64>, Option<String>);
    let captured: Arc<Mutex<Option<Observed>>> = Arc::new(Mutex::new(None));
    let sink = captured.clone();
    let mut downstream = downstream(json!({"model":"gpt-5"}));
    downstream
        .headers_mut()
        .remove("x-token-ne-no-status-rewrite");
    let response = core_router(
        ServerState::new(configured(target), "control".into()).with_forwarding_observer(Arc::new(
            move |facts: &token_ne_core::proxy::commit::ForwardingFacts| {
                *sink.lock().unwrap() = Some((
                    facts.response_bytes_upstream,
                    facts.response_bytes_decoded,
                    facts.upstream_error_code.clone(),
                ));
            },
        )),
    )
    .oneshot(downstream)
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let _ = to_bytes(response.into_body(), 1024).await.unwrap();
    let observed = captured.lock().unwrap().take().expect("observer called");
    assert_eq!(
        observed.0,
        Some(BODY.len() as u64),
        "the wire body was transferred"
    );
    assert_eq!(observed.1, None, "a failed decode is not a decode to zero");
    assert_eq!(
        observed.2, None,
        "an undecodable body yields no structured detail"
    );
}

// REQ-RD-008 and REQ-RD-010: the byte facts describe what the upstream actually
// transferred, so a chunk past the inspection limit still counts. Summing only
// the accepted prefix reports 0 B for a body that was read, which the transfer
// view would show as a real zero-size leg.
#[tokio::test]
async fn overflowing_upstream_error_body_still_counts_its_bytes() {
    const BODY: &str = "{\"error\":{\"message\":\"0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000\",\"type\":\"rate_limit_error\",\"code\":\"rate_limit_exceeded\"}}";
    let (target, _count) = retrying_target(
        vec![StatusCode::TOO_MANY_REQUESTS; 3],
        Some("0"),
        BODY,
        "application/json",
    )
    .await;
    type Observed = (Option<u64>, Option<u64>);
    let captured: Arc<Mutex<Option<Observed>>> = Arc::new(Mutex::new(None));
    let sink = captured.clone();
    let mut downstream = downstream(json!({"model":"gpt-5"}));
    downstream
        .headers_mut()
        .remove("x-token-ne-no-status-rewrite");
    let response = core_router(
        ServerState::new(
            configured_with(target, |config| {
                // Below the body size, so the read overflows on its first chunk.
                config["limits"]["nonstream_inspect_bytes"] = json!(8);
            }),
            "control".into(),
        )
        .with_forwarding_observer(Arc::new(
            move |facts: &token_ne_core::proxy::commit::ForwardingFacts| {
                *sink.lock().unwrap() =
                    Some((facts.response_bytes_upstream, facts.response_bytes_decoded));
            },
        )),
    )
    .oneshot(downstream)
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let _ = to_bytes(response.into_body(), 1024).await.unwrap();
    let observed = captured.lock().unwrap().take().expect("observer called");
    assert!(
        observed.0.is_some_and(|bytes| bytes > 8),
        "a chunk past the inspection limit still counts as transferred, got {:?}",
        observed.0
    );
    assert_eq!(
        observed.1, None,
        "a truncated body was never decoded in full"
    );
}

// REQ-RD-008: 401/403 map to a fixed 502 on the first attempt; the real
// upstream status must still be recorded for the failure chain.
#[tokio::test]
async fn upstream_auth_failure_records_original_status() {
    let (target, count) = retrying_target(
        vec![StatusCode::UNAUTHORIZED],
        None,
        r#"{"error":{"message":"bad key","type":"invalid_request_error","code":"invalid_api_key"}}"#,
        "application/json",
    )
    .await;
    type Observed = (Option<u16>, Option<u16>, Option<String>);
    let captured: Arc<Mutex<Option<Observed>>> = Arc::new(Mutex::new(None));
    let sink = captured.clone();
    let response = core_router(
        ServerState::new(
            configured_with(target, |config| {
                config["upstreams"].as_array_mut().unwrap().truncate(1);
                config["upstream_models"]
                    .as_array_mut()
                    .unwrap()
                    .truncate(1);
            }),
            "control".into(),
        )
        .with_forwarding_observer(Arc::new(
            move |facts: &token_ne_core::proxy::commit::ForwardingFacts| {
                *sink.lock().unwrap() = Some((
                    facts.status,
                    facts.status_rewritten_from,
                    facts.upstream_error_code.clone(),
                ));
            },
        )),
    )
    .oneshot(downstream(json!({"model":"gpt-5"})))
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(count.load(Ordering::SeqCst), 1);
    let _ = to_bytes(response.into_body(), 1024).await.unwrap();
    let observed = captured.lock().unwrap().take().expect("observer called");
    assert_eq!(observed.0, Some(502));
    assert_eq!(observed.1, Some(401));
    assert_eq!(observed.2.as_deref(), Some("invalid_api_key"));
}

#[tokio::test]
async fn upstream_auth_failure_switches_to_the_next_candidate() {
    let (target, count) = retrying_target(
        vec![StatusCode::UNAUTHORIZED],
        None,
        r#"{"id":"ok","usage":{"total_tokens":1}}"#,
        "application/json",
    )
    .await;
    let response = core_router(ServerState::new(configured(target), "control".into()))
        .oneshot(downstream(json!({"model":"gpt-5"})))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(count.load(Ordering::SeqCst), 2);
    let _ = to_bytes(response.into_body(), 1024).await.unwrap();
}

// REQ-RD-008: a non-JSON upstream error body must not fabricate detail and
// must not change the rewritten status. The wire size is asserted too, because
// both nulls hold trivially when nothing reads the body at all.
#[tokio::test]
async fn rewritten_non_json_upstream_body_keeps_fields_null() {
    let (target, _count) = retrying_target(
        vec![StatusCode::SERVICE_UNAVAILABLE; 3],
        None,
        "not json",
        "text/plain",
    )
    .await;
    type Observed = (Option<String>, Option<u16>, Option<u64>);
    let captured: Arc<Mutex<Option<Observed>>> = Arc::new(Mutex::new(None));
    let sink = captured.clone();
    let mut downstream = downstream(json!({"model":"gpt-5"}));
    downstream
        .headers_mut()
        .remove("x-token-ne-no-status-rewrite");
    let response = core_router(
        ServerState::new(configured(target), "control".into()).with_forwarding_observer(Arc::new(
            move |facts: &token_ne_core::proxy::commit::ForwardingFacts| {
                *sink.lock().unwrap() = Some((
                    facts.upstream_error_code.clone(),
                    facts.status_rewritten_from,
                    facts.response_bytes_upstream,
                ));
            },
        )),
    )
    .oneshot(downstream)
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let _ = to_bytes(response.into_body(), 1024).await.unwrap();
    let observed = captured.lock().unwrap().take().expect("observer called");
    assert_eq!(observed.0, None);
    // 503 -> 503 is an identity mapping, so no rewrite provenance is recorded.
    assert_eq!(observed.1, None);
    assert_eq!(
        observed.2,
        Some("not json".len() as u64),
        "the unparsable body was still read and measured"
    );
}

fn schema_three_tiers(config: &mut Value, tiers: [&str; 3], urls: [&str; 3]) {
    config["config_schema_version"] = 3.into();
    for i in 0..3 {
        config["upstreams"][i]["tier"] = tiers[i].into();
        config["upstreams"][i]["enabled"] = (!matches!(tiers[i], "blocked" | "disabled")).into();
        config["upstreams"][i]["base_url"] = urls[i].into();
    }
}

#[tokio::test]
async fn tier_order_prefers_primary_before_standard_and_last_resort() {
    let (primary, primary_count) =
        retrying_target(vec![], None, r#"{"id":"primary"}"#, "application/json").await;
    let (standard, standard_count) =
        retrying_target(vec![], None, r#"{"id":"standard"}"#, "application/json").await;
    let (last, last_count) =
        retrying_target(vec![], None, r#"{"id":"last"}"#, "application/json").await;
    let response = core_router(ServerState::new(
        configured_with(primary.clone(), |config| {
            schema_three_tiers(
                config,
                ["primary", "standard", "last_resort"],
                [primary.as_str(), standard.as_str(), last.as_str()],
            );
        }),
        "control".into(),
    ))
    .oneshot(downstream(json!({"model":"gpt-5"})))
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(primary_count.load(Ordering::SeqCst), 1);
    assert_eq!(standard_count.load(Ordering::SeqCst), 0);
    assert_eq!(last_count.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn blocked_and_disabled_tiers_never_become_candidates() {
    let (blocked, blocked_count) =
        retrying_target(vec![], None, r#"{"id":"blocked"}"#, "application/json").await;
    let (standard, standard_count) =
        retrying_target(vec![], None, r#"{"id":"standard"}"#, "application/json").await;
    let (disabled, disabled_count) =
        retrying_target(vec![], None, r#"{"id":"disabled"}"#, "application/json").await;
    let response = core_router(ServerState::new(
        configured_with(blocked.clone(), |config| {
            schema_three_tiers(
                config,
                ["blocked", "standard", "disabled"],
                [blocked.as_str(), standard.as_str(), disabled.as_str()],
            );
        }),
        "control".into(),
    ))
    .oneshot(downstream(json!({"model":"gpt-5"})))
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(blocked_count.load(Ordering::SeqCst), 0);
    assert_eq!(standard_count.load(Ordering::SeqCst), 1);
    assert_eq!(disabled_count.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn automatic_429_cooldown_skips_the_cooling_candidate() {
    let (first, first_count) = retrying_target(
        vec![StatusCode::TOO_MANY_REQUESTS],
        Some("5"),
        r#"{"error":{"message":"slow down","type":"rate_limit_error","code":"rate_limit_exceeded"}}"#,
        "application/json",
    )
    .await;
    let (second, second_count) = retrying_target(
        vec![],
        None,
        r#"{"id":"ok","usage":{"total_tokens":1}}"#,
        "application/json",
    )
    .await;
    let router = core_router(ServerState::new(
        configured_with(first.clone(), |config| {
            config["upstreams"][0]["base_url"] = first.as_str().into();
            config["upstreams"][1]["base_url"] = second.as_str().into();
            config["upstreams"].as_array_mut().unwrap().truncate(2);
            config["upstream_models"]
                .as_array_mut()
                .unwrap()
                .truncate(3);
            config["retry"]["respect_retry_after"] = false.into();
        }),
        "control".into(),
    ));
    let first_response = router
        .clone()
        .oneshot(downstream(json!({"model":"gpt-5"})))
        .await
        .unwrap();
    let status = first_response.status();
    let body = to_bytes(first_response.into_body(), 1024).await.unwrap();
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(first_count.load(Ordering::SeqCst), 1);
    assert_eq!(second_count.load(Ordering::SeqCst), 1);
    let second_response = router
        .oneshot(downstream(json!({"model":"gpt-5"})))
        .await
        .unwrap();
    assert_eq!(second_response.status(), StatusCode::OK);
    assert_eq!(first_count.load(Ordering::SeqCst), 1);
    assert_eq!(second_count.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn cooldown_is_shared_by_system_models_that_use_one_upstream_model() {
    let (first, first_count) = retrying_target(
        vec![StatusCode::TOO_MANY_REQUESTS],
        Some("5"),
        r#"{"error":{"message":"slow down","type":"rate_limit_error","code":"rate_limit_exceeded"}}"#,
        "application/json",
    )
    .await;
    let (second, second_count) = retrying_target(
        vec![],
        None,
        r#"{"id":"ok","usage":{"total_tokens":1}}"#,
        "application/json",
    )
    .await;
    let router = core_router(ServerState::new(
        configured_with(first.clone(), |config| {
            config["upstreams"][0]["base_url"] = first.as_str().into();
            config["upstreams"][1]["base_url"] = second.as_str().into();
            config["upstreams"].as_array_mut().unwrap().truncate(2);
            config["upstream_models"]
                .as_array_mut()
                .unwrap()
                .truncate(3);
            let mut tier_model = config["models"][0].clone();
            tier_model["model_id"] = "gpt-5-tier".into();
            config["models"].as_array_mut().unwrap().push(tier_model);
            let mut tier = config["upstream_models"][0].clone();
            tier["model_id"] = "gpt-5-tier".into();
            config["upstream_models"].as_array_mut().unwrap().push(tier);
            let mut tier_second = config["upstream_models"][2].clone();
            tier_second["model_id"] = "gpt-5-tier".into();
            config["upstream_models"]
                .as_array_mut()
                .unwrap()
                .push(tier_second);
            config["retry"]["respect_retry_after"] = false.into();
        }),
        "control".into(),
    ));
    let first_response = router
        .clone()
        .oneshot(downstream(json!({"model":"gpt-5"})))
        .await
        .unwrap();
    assert_eq!(first_response.status(), StatusCode::OK);
    assert_eq!(first_count.load(Ordering::SeqCst), 1);
    assert_eq!(second_count.load(Ordering::SeqCst), 1);
    let second_response = router
        .oneshot(downstream(json!({"model":"gpt-5-tier"})))
        .await
        .unwrap();
    assert_eq!(second_response.status(), StatusCode::OK);
    assert_eq!(
        first_count.load(Ordering::SeqCst),
        1,
        "the shared upstream model must stay cooling"
    );
    assert_eq!(second_count.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn success_clears_a_cooldown_shared_by_system_models() {
    use tokio::sync::Notify;

    let count = Arc::new(AtomicUsize::new(0));
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let target = {
        let count = count.clone();
        let entered = entered.clone();
        let release = release.clone();
        upstream(Router::new().route(
            "/v1/chat/completions",
            post(move || {
                let count = count.clone();
                let entered = entered.clone();
                let release = release.clone();
                async move {
                    if count.fetch_add(1, Ordering::SeqCst) == 0 {
                        entered.notify_one();
                        release.notified().await;
                    }
                    (
                        StatusCode::OK,
                        [(axum::http::header::CONTENT_TYPE, "application/json")],
                        r#"{"id":"ok","usage":{"total_tokens":1}}"#,
                    )
                        .into_response()
                }
            }),
        ))
        .await
    };
    let state = configured_with(target, |config| {
        config["upstreams"].as_array_mut().unwrap().truncate(1);
        config["upstream_models"]
            .as_array_mut()
            .unwrap()
            .truncate(1);
        let mut tier = config["upstream_models"][0].clone();
        tier["model_id"] = "gpt-5-tier".into();
        config["upstream_models"].as_array_mut().unwrap().push(tier);
        let mut tier_model = config["models"][0].clone();
        tier_model["model_id"] = "gpt-5-tier".into();
        config["models"].as_array_mut().unwrap().push(tier_model);
    });
    let router = core_router(ServerState::new(state.clone(), "control".into()));
    let entered_wait = entered.notified();
    let first_router = router.clone();
    let first = tokio::spawn(async move {
        first_router
            .oneshot(downstream(json!({"model": "gpt-5-tier"})))
            .await
    });
    tokio::time::timeout(std::time::Duration::from_secs(2), entered_wait)
        .await
        .expect("the first attempt must reach the upstream");
    let upstream_id = "0193f0c2-7b1a-7c3e-9f00-000000000004";
    state.ratelimit.mark_429(
        upstream_id,
        "gpt-5",
        Some(std::time::Duration::from_secs(10)),
    );
    assert!(state.ratelimit.cooling(upstream_id, "gpt-5"));
    release.notify_one();
    let first_response = first.await.unwrap().unwrap();
    assert_eq!(first_response.status(), StatusCode::OK);
    assert!(
        !state.ratelimit.cooling(upstream_id, "gpt-5"),
        "a success through the sibling system model must clear the shared key"
    );
    let second_response = router
        .oneshot(downstream(json!({"model": "gpt-5"})))
        .await
        .unwrap();
    assert_eq!(second_response.status(), StatusCode::OK);
    assert_eq!(count.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn all_cooling_candidates_return_429_with_retry_after() {
    let (first, first_count) = retrying_target(
        vec![StatusCode::TOO_MANY_REQUESTS; 2],
        Some("5"),
        r#"{"error":{"message":"first","type":"rate_limit_error","code":"rate_limit_exceeded"}}"#,
        "application/json",
    )
    .await;
    let (second, second_count) = retrying_target(
        vec![StatusCode::TOO_MANY_REQUESTS; 2],
        Some("7"),
        r#"{"error":{"message":"second","type":"rate_limit_error","code":"rate_limit_exceeded"}}"#,
        "application/json",
    )
    .await;
    let state = configured_with(first.clone(), |config| {
        config["upstreams"][0]["base_url"] = first.as_str().into();
        config["upstreams"][1]["base_url"] = second.as_str().into();
        config["upstreams"].as_array_mut().unwrap().truncate(2);
        config["upstream_models"]
            .as_array_mut()
            .unwrap()
            .truncate(3);
        config["retry"]["respect_retry_after"] = false.into();
    });
    let router = core_router(ServerState::new(state.clone(), "control".into()));
    let first_response = router
        .clone()
        .oneshot(downstream(json!({"model":"gpt-5"})))
        .await
        .unwrap();
    let status = first_response.status();
    let body = to_bytes(first_response.into_body(), 1024).await.unwrap();
    assert_eq!(
        status,
        StatusCode::TOO_MANY_REQUESTS,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(first_count.load(Ordering::SeqCst), 1);
    assert_eq!(second_count.load(Ordering::SeqCst), 1);
    assert!(
        state
            .ratelimit
            .cooling("0193f0c2-7b1a-7c3e-9f00-000000000004", "gpt-5"),
        "the first upstream should be cooling"
    );
    assert!(
        state
            .ratelimit
            .cooling("0193f0c2-7b1a-7c3e-9f00-000000000005", "gpt-5-2026-xx"),
        "the second upstream should be cooling"
    );
    let second_response = router
        .oneshot(downstream(json!({"model":"gpt-5"})))
        .await
        .unwrap();
    assert_eq!(second_response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(
        second_response
            .headers()
            .get(axum::http::header::RETRY_AFTER)
            .is_some()
    );
    assert_eq!(first_count.load(Ordering::SeqCst), 1);
    assert_eq!(second_count.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn manual_affinity_reports_its_own_cooldown() {
    let (first, first_count) =
        retrying_target(vec![], None, r#"{"id":"ok"}"#, "application/json").await;
    let (second, second_count) =
        retrying_target(vec![], None, r#"{"id":"ok"}"#, "application/json").await;
    let control = upstream(
        Router::new()
            .route(
                "/internal/v1/affinity/resolve",
                post(|| async {
                    axum::Json(json!({
                        "epoch": 1,
                        "fallback": null,
                        "exact": {
                            "upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000004",
                            "generation": 1,
                            "source": "manual_seed",
                            "last_input_tokens": 100_001
                        },
                        "recent_upstreams": []
                    }))
                }),
            )
            .route(
                "/internal/v1/affinity/observe",
                post(|| async {
                    axum::Json(json!({
                        "applied": false,
                        "reason": "not_complete_success",
                        "epoch": 1,
                        "fallback": null,
                        "exact": null,
                        "recent_upstreams": []
                    }))
                }),
            ),
    )
    .await;
    let runtime = Arc::new(AffinityRuntime::new(
        ControlPlane::new(&control, "token".into()).unwrap(),
        INSTANCE.into(),
    ));
    runtime.start();
    let state = configured_with(first.clone(), |config| {
        config["upstreams"][0]["base_url"] = first.as_str().into();
        config["upstreams"][1]["base_url"] = second.as_str().into();
        config["upstreams"].as_array_mut().unwrap().truncate(2);
        config["upstreams"][0]["tier"] = "primary".into();
        config["upstreams"][1]["tier"] = "standard".into();
        config["upstream_models"]
            .as_array_mut()
            .unwrap()
            .truncate(3);
        // The manual target's provider-facing name differs from the resolved
        // system model so the test can distinguish the upstream-model key from
        // the old resolved-model key.
        config["upstream_models"][0]["upstream_model_id"] = "gpt-5-2026-xx".into();
        config["config_schema_version"] = 3.into();
        config["features"]["conversation_affinity"] = true.into();
        config["affinity_preferences"] = json!({
            "last_resort_max_context_tokens": 100_000,
            "standard_max_context_tokens": 50_000
        });
    });
    state.ratelimit.mark_429(
        "0193f0c2-7b1a-7c3e-9f00-000000000004",
        "gpt-5-2026-xx",
        Some(std::time::Duration::from_secs(10)),
    );
    state.ratelimit.mark_429(
        "0193f0c2-7b1a-7c3e-9f00-000000000005",
        "gpt-5-2026-xx",
        Some(std::time::Duration::from_secs(1)),
    );
    let router = core_router(ServerState::new(state, "control".into()).with_affinity(runtime));
    let response = router
        .oneshot(downstream(json!({
            "model": "gpt-5",
            "prompt_cache_key": "manual-cooling",
            "messages": [{"role": "user", "content": "hi"}]
        })))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    let retry_after = response.headers()["retry-after"]
        .to_str()
        .unwrap()
        .parse::<u64>()
        .unwrap();
    assert!(
        retry_after >= 5,
        "manual target cooldown must win over a shorter sibling cooldown: {retry_after}"
    );
    assert_eq!(first_count.load(Ordering::SeqCst), 0);
    assert_eq!(second_count.load(Ordering::SeqCst), 0);
}

async fn counted_target(
    name: &'static str,
    hits: Arc<Mutex<Vec<&'static str>>>,
    status: Arc<dyn Fn() -> StatusCode + Send + Sync>,
) -> String {
    upstream(Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let hits = hits.clone();
            let status = status.clone();
            async move {
                hits.lock().expect("hits").push(name);
                (
                    status(),
                    [(header::CONTENT_TYPE, "application/json")],
                    r#"{"id":"x"}"#,
                )
                    .into_response()
            }
        }),
    ))
    .await
}

#[tokio::test]
async fn candidate_fault_overrides_the_tier_preference_after_a_failed_switch() {
    let hits = Arc::new(Mutex::new(Vec::<&'static str>::new()));
    let flaky_calls = Arc::new(AtomicUsize::new(0));
    let failing = counted_target(
        "failing",
        hits.clone(),
        Arc::new(|| StatusCode::BAD_GATEWAY),
    )
    .await;
    let flaky = {
        let flaky_calls = flaky_calls.clone();
        counted_target(
            "flaky",
            hits.clone(),
            Arc::new(move || {
                if flaky_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    StatusCode::BAD_GATEWAY
                } else {
                    StatusCode::OK
                }
            }),
        )
        .await
    };
    let healthy = counted_target("healthy", hits.clone(), Arc::new(|| StatusCode::OK)).await;
    let control = upstream(
        Router::new()
            .route(
                "/internal/v1/affinity/resolve",
                post(|| async {
                    axum::Json(json!({
                        "epoch": 1,
                        "fallback": null,
                        "exact": {
                            "upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000004",
                            "generation": 1,
                            "source": "automatic",
                            "last_input_tokens": 100_001
                        },
                        "recent_upstreams": []
                    }))
                }),
            )
            .route(
                "/internal/v1/affinity/observe",
                post(|| async {
                    axum::Json(json!({
                        "applied": true,
                        "reason": "replaced",
                        "epoch": 1,
                        "fallback": null,
                        "exact": {
                            "upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000005",
                            "generation": 2,
                            "source": "automatic",
                            "last_input_tokens": 100_001
                        },
                        "recent_upstreams": []
                    }))
                }),
            ),
    )
    .await;
    let runtime = Arc::new(AffinityRuntime::new(
        ControlPlane::new(&control, "token".into()).unwrap(),
        INSTANCE.into(),
    ));
    runtime.start();
    let state = configured_with(failing.clone(), |config| {
        config["config_schema_version"] = 3.into();
        config["features"]["conversation_affinity"] = true.into();
        config["affinity_preferences"] = json!({
            "last_resort_max_context_tokens": 100_000,
            "standard_max_context_tokens": 50_000
        });
        config["retry"]["max_attempts"] = 4.into();
        schema_three_tiers(
            config,
            ["last_resort", "primary", "standard"],
            [failing.as_str(), flaky.as_str(), healthy.as_str()],
        );
    });
    let observer: ForwardingObserver = {
        let runtime = runtime.clone();
        Arc::new(move |facts| {
            runtime.mark_fault_from_facts(facts);
            runtime.observe(facts);
        })
    };
    let router = core_router(
        ServerState::new(state, "control".into())
            .with_affinity(runtime)
            .with_forwarding_observer(observer),
    );
    let body = json!({
        "model": "gpt-5",
        "prompt_cache_key": "fault-conv",
        "messages": [{"role": "user", "content": "hi"}]
    });
    let first = router
        .clone()
        .oneshot(downstream(body.clone()))
        .await
        .unwrap();
    assert!(
        !first.status().is_success(),
        "the first request fails after the last-resort binding and the flaky primary"
    );
    let second = router.oneshot(downstream(body)).await.unwrap();
    assert_eq!(second.status(), StatusCode::OK);
    assert_eq!(
        *hits.lock().expect("hits"),
        ["failing", "failing", "failing", "flaky", "healthy"],
        "the faulted binding and the failed primary must be tried after the healthy candidate"
    );
}

#[tokio::test]
async fn malformed_client_error_does_not_mark_the_binding() {
    let hits = Arc::new(Mutex::new(Vec::<&'static str>::new()));
    let failing = counted_target(
        "failing",
        hits.clone(),
        Arc::new(|| StatusCode::UNPROCESSABLE_ENTITY),
    )
    .await;
    let healthy = counted_target("healthy", hits.clone(), Arc::new(|| StatusCode::OK)).await;
    let spare = counted_target("spare", hits.clone(), Arc::new(|| StatusCode::OK)).await;
    let control = upstream(
        Router::new()
            .route(
                "/internal/v1/affinity/resolve",
                post(|| async {
                    axum::Json(json!({
                        "epoch": 1,
                        "fallback": null,
                        "exact": {
                            "upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000004",
                            "generation": 1,
                            "source": "automatic",
                            "last_input_tokens": 10_000
                        },
                        "recent_upstreams": []
                    }))
                }),
            )
            .route(
                "/internal/v1/affinity/observe",
                post(|| async {
                    axum::Json(json!({
                        "applied": false,
                        "reason": "not_complete_success",
                        "epoch": 1,
                        "fallback": null,
                        "exact": null,
                        "recent_upstreams": []
                    }))
                }),
            ),
    )
    .await;
    let runtime = Arc::new(AffinityRuntime::new(
        ControlPlane::new(&control, "token".into()).unwrap(),
        INSTANCE.into(),
    ));
    runtime.start();
    let state = configured_with(failing.clone(), |config| {
        config["config_schema_version"] = 3.into();
        config["features"]["conversation_affinity"] = true.into();
        config["affinity_preferences"] = json!({
            "last_resort_max_context_tokens": 100_000,
            "standard_max_context_tokens": 50_000
        });
        config["retry"]["max_attempts"] = 1.into();
        schema_three_tiers(
            config,
            ["primary", "standard", "last_resort"],
            [failing.as_str(), healthy.as_str(), spare.as_str()],
        );
    });
    let observer: ForwardingObserver = {
        let runtime = runtime.clone();
        Arc::new(move |facts| {
            runtime.mark_fault_from_facts(facts);
            runtime.observe(facts);
        })
    };
    let router = core_router(
        ServerState::new(state, "control".into())
            .with_affinity(runtime)
            .with_forwarding_observer(observer),
    );
    let body = json!({
        "model": "gpt-5",
        "prompt_cache_key": "malformed-client-error",
        "messages": [{"role": "user", "content": "hi"}]
    });
    let first = router
        .clone()
        .oneshot(downstream(body.clone()))
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::BAD_GATEWAY);
    let _ = to_bytes(first.into_body(), 1024).await.unwrap();
    let second = router.oneshot(downstream(body)).await.unwrap();
    assert_eq!(second.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(
        *hits.lock().expect("hits"),
        ["failing", "failing"],
        "a malformed client error must not mark the binding as faulted"
    );
}

#[tokio::test]
async fn snapshot_relaxed_policy_reaches_a_loopback_upstream_under_strict_deployment() {
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            (
                StatusCode::OK,
                [(axum::http::header::CONTENT_TYPE, "application/json")],
                "{\"id\":\"ok\",\"usage\":{\"total_tokens\":1}}",
            )
        }),
    ))
    .await;
    let state = configured_with_validation(target, false, |config| {
        config["upstream_egress"] = json!({"allow_insecure": true});
        config["features"]["upstream_insecure_egress"] = json!(true);
    });
    let response = respond(
        core_router(ServerState::new(state, "control".into())),
        json!({"model": "gpt-5", "stream": false}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
}

#[test]
fn snapshot_strict_policy_overrides_relaxed_deployment() {
    let mut config: Value =
        serde_json::from_slice(include_bytes!("../../../docs/fixtures/config.v1.json")).unwrap();
    config["upstreams"][0]["base_url"] = json!("http://127.0.0.1:9");
    config["upstream_egress"] = json!({"allow_insecure": false});
    config["features"]["upstream_insecure_egress"] = json!(true);
    let bytes = serde_json::to_vec(&config).unwrap();
    let error = match Config::parse(
        &bytes,
        INSTANCE,
        &ValidationOptions {
            allow_insecure_upstreams: true,
        },
    ) {
        Ok(_) => panic!("snapshot strict policy did not override the relaxed deployment"),
        Err(error) => error,
    };
    assert_eq!(error.0, "upstreams.base_url");
}
