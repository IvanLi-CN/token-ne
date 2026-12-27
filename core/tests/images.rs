use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    http::{Request, StatusCode, header},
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
    config::{Config, ValidationOptions},
    proxy::usage,
    server::{ServerState, router as core_router},
    state::{ConfigSource, CoreState, SignatureMode, StateOptions},
};
use tower::ServiceExt;

const INSTANCE: &str = "0193f0c2-7b1a-7c3e-9f00-000000000002";
const UPSTREAM: &str = "0193f0c2-7b1a-7c3e-9f00-000000000004";
const SECOND: &str = "0193f0c2-7b1a-7c3e-9f00-000000000005";

fn fixture() -> Value {
    serde_json::from_slice(include_bytes!("../../docs/fixtures/config.v1.json")).unwrap()
}

fn image_config(images: bool) -> Value {
    let mut f = fixture();
    f["downstream_keys"][0]["sha256"] = hex::encode(Sha256::digest(b"test-key")).into();
    f["features"]["images"] = json!(images);
    f["models"].as_array_mut().unwrap().push(json!({
        "model_id": "gpt-image-1",
        "enabled": true,
        "shutdown_date": null,
        "created_at": 1764806400,
        "billing": {
            "input_usd_per_mtok": 1.0,
            "cached_input_usd_per_mtok": null,
            "output_usd_per_mtok": 2.0
        }
    }));
    f["upstream_models"].as_array_mut().unwrap().push(json!({
        "upstream_id": UPSTREAM,
        "model_id": "gpt-image-1",
        "upstream_model_id": "gpt-image-1-up",
        "enabled": true
    }));
    f
}

fn add_second_candidate(f: &mut Value, base_url: &str) {
    let mut second = f["upstreams"][0].clone();
    second["id"] = SECOND.into();
    second["name"] = "second".into();
    second["base_url"] = base_url.into();
    f["upstreams"].as_array_mut().unwrap().push(second);
    let mut binding = f["upstream_models"][2].clone();
    binding["upstream_id"] = SECOND.into();
    binding["upstream_model_id"] = "gpt-image-1-second".into();
    f["upstream_models"].as_array_mut().unwrap().push(binding);
}

fn apply(f: &Value) -> Arc<CoreState> {
    let validation = ValidationOptions {
        allow_insecure_upstreams: true,
    };
    let parsed = Config::parse(&serde_json::to_vec(f).unwrap(), INSTANCE, &validation).unwrap();
    let state = CoreState::new(
        INSTANCE.into(),
        StateOptions {
            validation,
            signature_mode: SignatureMode::Warn,
            ..StateOptions::default()
        },
    );
    state
        .apply(
            &serde_json::to_vec(&parsed).unwrap(),
            ConfigSource::ControlPlane,
            None,
        )
        .unwrap();
    state
}

async fn serve(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{address}")
}

fn request(path: &str, content_type: &str, body: impl Into<Body>) -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri(path)
        .header("authorization", "Bearer test-key")
        .header("content-type", content_type)
        .body(body.into())
        .unwrap()
}

async fn body_json(response: axum::response::Response) -> Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap()).unwrap()
}

fn json_body(value: &Value) -> Body {
    Body::from(serde_json::to_vec(value).unwrap())
}

fn multipart(parts: &[(String, Vec<u8>)], boundary: &str) -> Vec<u8> {
    let mut out = Vec::new();
    for (headers, content) in parts {
        out.extend_from_slice(format!("--{boundary}\r\n{headers}\r\n\r\n").as_bytes());
        out.extend_from_slice(content);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    out
}

#[test]
fn feature_defaults_off_and_limits_use_published_defaults() {
    let f = fixture();
    let parsed = Config::parse(
        &serde_json::to_vec(&f).unwrap(),
        INSTANCE,
        &ValidationOptions::default(),
    )
    .unwrap();
    assert!(!parsed.features.images);
    assert_eq!(parsed.limits.image_max_request_body_bytes, 134_217_728);
    assert_eq!(parsed.limits.image_first_byte_timeout_ms, 300_000);
    assert_eq!(parsed.limits.image_idle_timeout_ms, 300_000);
    assert_eq!(parsed.limits.image_nonstream_inspect_bytes, 67_108_864);
    assert_eq!(parsed.limits.image_sse_event_bytes, 67_108_864);
}

#[tokio::test]
async fn image_gate_retired_variations_and_unknown_paths() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let target = serve(Router::new().route(
        "/v1/images/generations",
        post(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            async { (StatusCode::OK, r#"{"ok":true}"#) }
        }),
    ))
    .await;
    let mut f = image_config(false);
    f["upstreams"][0]["base_url"] = target.into();
    let app = core_router(ServerState::new(apply(&f), "control".into()));

    // 能力关闭：两个生图端点在解析请求体前返回 403，且不访问上游。
    for (path, payload) in [
        (
            "/v1/images/generations",
            json_body(&json!({"model": "gpt-image-1", "prompt": "draw"})),
        ),
        (
            "/v1/images/edits",
            json_body(&json!({
                "model": "gpt-image-1",
                "prompt": "draw",
                "images": [{"file_id": "file-1"}]
            })),
        ),
    ] {
        let response = app
            .clone()
            .oneshot(request(path, "application/json", payload))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let body = body_json(response).await;
        assert_eq!(body["error"]["code"], "feature_disabled");
        assert_eq!(body["error"]["type"], "permission_error");
        assert_eq!(body["error"]["feature"], "images.generate");
    }
    assert_eq!(calls.load(Ordering::SeqCst), 0);

    let response = app
        .clone()
        .oneshot(request(
            "/v1/images/variations",
            "application/json",
            json_body(&json!({"image": "x"})),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::GONE);
    let body = body_json(response).await;
    assert_eq!(body["error"]["code"], "endpoint_retired");
    assert_eq!(body["error"]["type"], "invalid_request_error");

    let response = app
        .oneshot(request(
            "/v1/images/foo",
            "application/json",
            json_body(&json!({})),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        body_json(response).await["error"]["code"],
        "unknown_endpoint"
    );
}

#[tokio::test]
async fn generations_rewrites_only_model_and_passes_response_bytes_through() {
    let seen = Arc::new(Mutex::new(None));
    let returned = Arc::new(
        br#"{"created":1764806400,"data":[{"b64_json":"AAAA"}],"usage":{"input_tokens":10,"input_tokens_details":{"image_tokens":10},"output_tokens":1024,"total_tokens":1034}}"#
            .to_vec(),
    );
    let target = serve(Router::new().route(
        "/v1/images/generations",
        post({
            let seen = seen.clone();
            let returned = returned.clone();
            move |request: Request<Body>| {
                let seen = seen.clone();
                let returned = returned.clone();
                async move {
                    let bytes = to_bytes(request.into_body(), 8 << 20).await.unwrap();
                    *seen.lock().unwrap() = Some(serde_json::from_slice::<Value>(&bytes).unwrap());
                    (
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, "application/json")],
                        returned.as_ref().clone(),
                    )
                        .into_response()
                }
            }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["upstreams"][0]["base_url"] = target.into();
    let state = apply(&f);
    let app = core_router(ServerState::new(state.clone(), "control".into()));
    let body = json!({
        "model": "gpt-image-1",
        "prompt": "draw a cat",
        "n": 2,
        "size": "1024x1024",
        "quality": "high",
        "output_format": "png",
        "output_compression": 80,
        "background": "transparent",
        "moderation": "low",
        "stream": false,
        "partial_images": 1,
        "user": "owner"
    });
    let response = app
        .oneshot(request(
            "/v1/images/generations",
            "application/json",
            json_body(&body),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["x-token-ne-attempts"], "1");
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    assert_eq!(&bytes[..], returned.as_slice());

    let mut expected = body.clone();
    expected["model"] = json!("gpt-image-1-up");
    assert_eq!(seen.lock().unwrap().as_ref(), Some(&expected));
    assert!(
        token_ne_core::telemetry::metrics(&state)
            .contains("token_ne_core_endpoint_requests_total{endpoint=\"images\"} 1")
    );
}

#[tokio::test]
async fn retryable_image_failure_is_not_retried_on_the_second_candidate() {
    let first_calls = Arc::new(AtomicUsize::new(0));
    let second_calls = Arc::new(AtomicUsize::new(0));
    let first = first_calls.clone();
    let target = serve(Router::new().route(
        "/v1/images/generations",
        post(move || {
            first.fetch_add(1, Ordering::SeqCst);
            async { (StatusCode::SERVICE_UNAVAILABLE, "busy") }
        }),
    ))
    .await;
    let second = second_calls.clone();
    let fallback = serve(Router::new().route(
        "/v1/images/generations",
        post(move || {
            second.fetch_add(1, Ordering::SeqCst);
            async { (StatusCode::OK, r#"{"data":[]}"#) }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["upstreams"][0]["base_url"] = target.into();
    add_second_candidate(&mut f, &fallback);
    let app = core_router(ServerState::new(apply(&f), "control".into()));
    let response = app
        .oneshot(request(
            "/v1/images/generations",
            "application/json",
            json_body(&json!({"model": "gpt-image-1", "prompt": "draw"})),
        ))
        .await
        .unwrap();
    assert_eq!(response.headers()["x-token-ne-attempts"], "1");
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(first_calls.load(Ordering::SeqCst), 1);
    assert_eq!(second_calls.load(Ordering::SeqCst), 0);
}

/// REQ-IMG-016：预算 1 等于今天的行为，恰好一次上游调用。
#[tokio::test]
async fn image_budget_one_attempts_once() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let target = serve(Router::new().route(
        "/v1/images/generations",
        post(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            async { (StatusCode::SERVICE_UNAVAILABLE, "busy") }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["features"]["image_attempt_budget"] = json!(true);
    f["upstreams"][0]["base_url"] = target.into();
    f["upstreams"][0]["image_max_attempts"] = json!(1);
    let app = core_router(ServerState::new(apply(&f), "control".into()));
    let response = app
        .oneshot(request(
            "/v1/images/generations",
            "application/json",
            json_body(&json!({"model": "gpt-image-1", "prompt": "draw"})),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.headers()["x-token-ne-attempts"], "1");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

/// REQ-IMG-011：未计费失败在同一候选内重试到预算上限，候选永不切换。
#[tokio::test]
async fn image_budget_retries_the_same_candidate_until_success() {
    let first_calls = Arc::new(AtomicUsize::new(0));
    let second_calls = Arc::new(AtomicUsize::new(0));
    let first = first_calls.clone();
    let target = serve(Router::new().route(
        "/v1/images/generations",
        post(move || {
            let index = first.fetch_add(1, Ordering::SeqCst);
            async move {
                if index < 2 {
                    (StatusCode::SERVICE_UNAVAILABLE, "busy").into_response()
                } else {
                    (
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, "application/json")],
                        r#"{"created":1,"data":[]}"#,
                    )
                        .into_response()
                }
            }
        }),
    ))
    .await;
    let second = second_calls.clone();
    let fallback = serve(Router::new().route(
        "/v1/images/generations",
        post(move || {
            second.fetch_add(1, Ordering::SeqCst);
            async { (StatusCode::OK, r#"{"data":[]}"#) }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["features"]["image_attempt_budget"] = json!(true);
    f["upstreams"][0]["base_url"] = target.into();
    f["upstreams"][0]["image_max_attempts"] = json!(3);
    add_second_candidate(&mut f, &fallback);
    let app = core_router(ServerState::new(apply(&f), "control".into()));
    let response = app
        .oneshot(request(
            "/v1/images/generations",
            "application/json",
            json_body(&json!({"model": "gpt-image-1", "prompt": "draw"})),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["x-token-ne-attempts"], "3");
    assert_eq!(first_calls.load(Ordering::SeqCst), 3);
    assert_eq!(second_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn multipart_edits_preserve_every_part_and_rewrite_only_model() {
    let captured = Arc::new(Mutex::new(None));
    let target = serve(Router::new().route(
        "/v1/images/edits",
        post({
            let captured = captured.clone();
            move |request: Request<Body>| {
                let captured = captured.clone();
                async move {
                    let content_type = request.headers()[header::CONTENT_TYPE]
                        .to_str()
                        .unwrap()
                        .to_owned();
                    let bytes = to_bytes(request.into_body(), 8 << 20).await.unwrap();
                    *captured.lock().unwrap() = Some((content_type, bytes.to_vec()));
                    (
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, "application/json")],
                        br#"{"created":1,"data":[]}"#.to_vec(),
                    )
                }
            }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["upstreams"][0]["base_url"] = target.into();
    let app = core_router(ServerState::new(apply(&f), "control".into()));

    let parts = vec![
        (
            r#"Content-Disposition: form-data; name="model""#.to_owned(),
            b"gpt-image-1".to_vec(),
        ),
        (
            r#"Content-Disposition: form-data; name="prompt""#.to_owned(),
            "make it blue".as_bytes().to_vec(),
        ),
        (
            "Content-Disposition: form-data; name=\"image\"; filename=\"a.png\"\r\nContent-Type: image/png"
                .to_owned(),
            b"\x89PNG\r\n\x1a\nfirst-image-bytes".to_vec(),
        ),
        (
            "Content-Disposition: form-data; name=\"image[]\"; filename=\"b.png\"\r\nContent-Type: image/png"
                .to_owned(),
            b"second\r\n--edge-boundary-123X-not-a-boundary\r\nimage-bytes".to_vec(),
        ),
        (
            "Content-Disposition: form-data; name=\"mask\"; filename=\"mask.png\"\r\nContent-Type: image/png"
                .to_owned(),
            b"mask-bytes".to_vec(),
        ),
        (
            r#"Content-Disposition: form-data; name="stream""#.to_owned(),
            b"false".to_vec(),
        ),
    ];
    let original = multipart(&parts, "edge-boundary-123");
    let response = app
        .oneshot(request(
            "/v1/images/edits",
            "multipart/form-data; boundary=edge-boundary-123",
            Body::from(original.clone()),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let (content_type, received) = captured.lock().unwrap().clone().unwrap();
    let boundary = content_type
        .split("boundary=")
        .nth(1)
        .expect("regenerated boundary")
        .trim()
        .to_owned();
    assert_ne!(boundary, "edge-boundary-123");
    let mut expected_parts = parts.clone();
    expected_parts[0].1 = b"gpt-image-1-up".to_vec();
    assert_eq!(received, multipart(&expected_parts, &boundary));
    // 文件名与文件字节逐字节保留。
    let text = String::from_utf8_lossy(&received);
    assert!(text.contains(r#"filename="a.png""#));
    assert!(text.contains(r#"filename="b.png""#));
    assert!(text.contains(r#"filename="mask.png""#));
}

#[tokio::test]
async fn json_edits_preserve_every_field_and_rewrite_only_model() {
    let seen = Arc::new(Mutex::new(None));
    let target = serve(Router::new().route(
        "/v1/images/edits",
        post({
            let seen = seen.clone();
            move |request: Request<Body>| {
                let seen = seen.clone();
                async move {
                    let bytes = to_bytes(request.into_body(), 8 << 20).await.unwrap();
                    *seen.lock().unwrap() = Some(serde_json::from_slice::<Value>(&bytes).unwrap());
                    (
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, "application/json")],
                        br#"{"created":1,"data":[]}"#.to_vec(),
                    )
                }
            }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["upstreams"][0]["base_url"] = target.into();
    let app = core_router(ServerState::new(apply(&f), "control".into()));
    let body = json!({
        "model": "gpt-image-1",
        "images": [
            {"image_url": "https://cdn.example/a.png"},
            {"file_id": "file-1"}
        ],
        "mask": {"image_url": "https://cdn.example/m.png"},
        "markup": {"kind": "boxes", "items": [{"x": 1, "y": 2}]},
        "prompt": "paint it",
        "stream": false
    });
    let response = app
        .oneshot(request(
            "/v1/images/edits",
            "application/json",
            json_body(&body),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let mut expected = body.clone();
    expected["model"] = json!("gpt-image-1-up");
    assert_eq!(seen.lock().unwrap().as_ref(), Some(&expected));
}

#[tokio::test]
async fn invalid_edit_bodies_are_rejected_without_contacting_the_upstream() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let target = serve(Router::new().route(
        "/v1/images/edits",
        post(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            async { StatusCode::OK }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["upstreams"][0]["base_url"] = target.into();
    let state = apply(&f);
    let app = core_router(ServerState::new(state, "control".into()));

    let model_part = (
        r#"Content-Disposition: form-data; name="model""#.to_owned(),
        b"gpt-image-1".to_vec(),
    );
    let prompt_part = (
        r#"Content-Disposition: form-data; name="prompt""#.to_owned(),
        b"draw".to_vec(),
    );
    let image_part = (
        "Content-Disposition: form-data; name=\"image\"; filename=\"a.png\"\r\nContent-Type: image/png"
            .to_owned(),
        b"\x89PNG\r\n\x1a\nimage-bytes".to_vec(),
    );
    let cases: Vec<(&str, String, Vec<u8>)> = vec![
        (
            "missing model",
            "multipart/form-data; boundary=b1".to_owned(),
            multipart(&[image_part.clone(), prompt_part.clone()], "b1"),
        ),
        (
            "duplicate model",
            "multipart/form-data; boundary=b2".to_owned(),
            multipart(
                &[
                    image_part.clone(),
                    model_part.clone(),
                    model_part.clone(),
                    prompt_part.clone(),
                ],
                "b2",
            ),
        ),
        (
            "unknown boundary",
            "multipart/form-data; boundary=b3".to_owned(),
            multipart(
                &[image_part.clone(), model_part.clone(), prompt_part.clone()],
                "other",
            ),
        ),
        (
            "missing boundary",
            "multipart/form-data".to_owned(),
            multipart(
                &[image_part.clone(), model_part.clone(), prompt_part.clone()],
                "b4",
            ),
        ),
        (
            "missing prompt",
            "multipart/form-data; boundary=b5".to_owned(),
            multipart(&[image_part.clone(), model_part.clone()], "b5"),
        ),
    ];
    for (name, content_type, body) in cases {
        let response = app
            .clone()
            .oneshot(request("/v1/images/edits", &content_type, Body::from(body)))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{name}");
        assert_eq!(
            body_json(response).await["error"]["code"],
            "invalid_request",
            "{name}"
        );
    }
    let response = app
        .clone()
        .oneshot(request(
            "/v1/images/edits",
            "application/json",
            Body::from("{not json"),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let response = app
        .clone()
        .oneshot(request(
            "/v1/images/edits",
            "application/json",
            json_body(&json!({"model": "gpt-image-1", "prompt": "draw"})),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let response = app
        .oneshot(request(
            "/v1/images/generations",
            "application/json",
            json_body(&json!({"model": "gpt-image-1"})),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn oversized_image_body_returns_payload_too_large() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let target = serve(Router::new().route(
        "/v1/images/generations",
        post(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            async { StatusCode::OK }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["upstreams"][0]["base_url"] = target.into();
    f["limits"]["image_max_request_body_bytes"] = json!(64);
    let app = core_router(ServerState::new(apply(&f), "control".into()));
    let response = app
        .oneshot(request(
            "/v1/images/generations",
            "application/json",
            json_body(&json!({
                "model": "gpt-image-1",
                "prompt": "x".repeat(256)
            })),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(
        body_json(response).await["error"]["code"],
        "payload_too_large"
    );
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

fn observed(state: Arc<CoreState>) -> (Router, Arc<Mutex<Vec<usage::UsageEvent>>>) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let recorded = events.clone();
    let app = core_router(
        ServerState::new(state, "control".into()).with_forwarding_observer(Arc::new(
            move |facts| {
                recorded
                    .lock()
                    .unwrap()
                    .push(usage::assemble(facts, INSTANCE));
            },
        )),
    );
    (app, events)
}

#[tokio::test]
async fn streaming_image_usage_is_extracted_from_an_oversized_completed_event() {
    let note = "x".repeat(300 * 1024);
    let sse = format!(
        "data: {}\n\ndata: {}\n\n",
        json!({"type": "image_generation.partial_image", "partial_image_b64": "AAAA"}),
        json!({
            "type": "image_generation.completed",
            "note": note,
            "usage": {
                "input_tokens": 100,
                "input_tokens_details": {"text_tokens": 10, "image_tokens": 90},
                "output_tokens": 800,
                "total_tokens": 900
            }
        })
    )
    .into_bytes();
    let returned = sse.clone();
    let target = serve(Router::new().route(
        "/v1/images/generations",
        post(move || {
            let returned = returned.clone();
            async move {
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "text/event-stream")],
                    returned,
                )
            }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["upstreams"][0]["base_url"] = target.into();
    let (app, events) = observed(apply(&f));
    let response = app
        .oneshot(request(
            "/v1/images/generations",
            "application/json",
            json_body(&json!({"model": "gpt-image-1", "prompt": "draw", "stream": true})),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), 4 << 20).await.unwrap();
    assert_eq!(&bytes[..], &sse[..]);

    let events = events.lock().unwrap();
    assert_eq!(events.len(), 1);
    let event = &events[0];
    assert_eq!(event.endpoint, "/v1/images/generations");
    assert_eq!(event.outcome, "success");
    assert!(event.stream);
    assert_eq!(event.image_input_tokens, Some(90));
    assert_eq!(event.image_output_tokens, Some(800));
    assert_eq!(event.text_input_tokens, Some(10));
    assert_eq!(event.text_output_tokens, Some(0));
}

#[tokio::test]
async fn streaming_image_edit_usage_is_extracted() {
    let sse = format!(
        "data: {}\n\ndata: {}\n\n",
        json!({"type": "image_edit.partial_image", "b64_json": "AAAA"}),
        json!({
            "type": "image_edit.completed",
            "b64_json": "BBBB",
            "usage": {
                "input_tokens": 100,
                "input_tokens_details": {"text_tokens": 20, "image_tokens": 80},
                "output_tokens": 400,
                "total_tokens": 500
            }
        })
    )
    .into_bytes();
    let returned = sse.clone();
    let target = serve(Router::new().route(
        "/v1/images/edits",
        post(move || {
            let returned = returned.clone();
            async move {
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "text/event-stream")],
                    returned,
                )
            }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["upstreams"][0]["base_url"] = target.into();
    let (app, events) = observed(apply(&f));
    let response = app
        .oneshot(request(
            "/v1/images/edits",
            "application/json",
            json_body(&json!({
                "model": "gpt-image-1",
                "prompt": "edit",
                "images": [{"file_id": "file-1"}],
                "stream": true
            })),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), 4 << 20).await.unwrap();
    assert_eq!(&bytes[..], &sse[..]);
    let events = events.lock().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].endpoint, "/v1/images/edits");
    assert_eq!(events[0].outcome, "success");
    assert_eq!(events[0].image_input_tokens, Some(80));
    assert_eq!(events[0].image_output_tokens, Some(400));
    assert_eq!(events[0].text_input_tokens, Some(20));
    assert_eq!(events[0].text_output_tokens, Some(0));
}

#[tokio::test]
async fn image_error_event_is_not_recorded_as_success() {
    let sse = format!(
        "data: {}\n\ndata: {}\n\n",
        json!({"type": "image_generation.partial_image", "b64_json": "AAAA"}),
        json!({"type": "image_generation.error", "error": {"message": "failed"}})
    )
    .into_bytes();
    let returned = sse.clone();
    let target = serve(Router::new().route(
        "/v1/images/generations",
        post(move || {
            let returned = returned.clone();
            async move {
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "text/event-stream")],
                    returned,
                )
            }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["upstreams"][0]["base_url"] = target.into();
    let (app, events) = observed(apply(&f));
    let response = app
        .oneshot(request(
            "/v1/images/generations",
            "application/json",
            json_body(&json!({"model": "gpt-image-1", "prompt": "draw", "stream": true})),
        ))
        .await
        .unwrap();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    assert_eq!(&bytes[..], &sse[..]);
    let events = events.lock().unwrap();
    assert_eq!(events.len(), 1);
    assert_ne!(events[0].outcome, "success");
}

/// REQ-IMG-011：首字节超时是计费不确定失败，即使预算大于 1 也不重试。
#[tokio::test]
async fn image_first_byte_timeout_never_retries_even_with_budget() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let target = serve(Router::new().route(
        "/v1/images/generations",
        post(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            async {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "application/json")],
                    "{}",
                )
            }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["features"]["image_attempt_budget"] = json!(true);
    f["upstreams"][0]["base_url"] = target.into();
    f["upstreams"][0]["image_max_attempts"] = json!(3);
    f["limits"]["image_first_byte_timeout_ms"] = 20.into();
    let app = core_router(ServerState::new(apply(&f), "control".into()));
    let response = app
        .oneshot(request(
            "/v1/images/generations",
            "application/json",
            json_body(&json!({"model": "gpt-image-1", "prompt": "draw"})),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body = body_json(response).await;
    assert_eq!(body["error"]["code"], "upstream_unavailable");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

/// REQ-IMG-011：200 携带错误对象是计费不确定失败，即使预算大于 1 也不重试。
#[tokio::test]
async fn image_200_error_body_never_retries_even_with_budget() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let target = serve(Router::new().route(
        "/v1/images/generations",
        post(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            async {
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "application/json")],
                    r#"{"error":{"message":"overloaded","type":"server_error","code":"server_error"}}"#,
                )
            }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["features"]["image_attempt_budget"] = json!(true);
    f["upstreams"][0]["base_url"] = target.into();
    f["upstreams"][0]["image_max_attempts"] = json!(3);
    let app = core_router(ServerState::new(apply(&f), "control".into()));
    let response = app
        .oneshot(request(
            "/v1/images/generations",
            "application/json",
            json_body(&json!({"model": "gpt-image-1", "prompt": "draw"})),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.headers()["x-token-ne-attempts"], "1");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

/// REQ-IMG-011：收到 200 后 body 传输中断属于计费不确定失败，预算大于 1 也不重试。
#[tokio::test]
async fn image_mid_body_transport_error_never_retries_even_with_budget() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let target = serve(Router::new().route(
        "/v1/images/generations",
        post(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            async {
                // 先送一个 chunk，让客户端确实收到 200 响应头与部分 body，再中断连接：
                // 这才是「上游已进入生成边界」的计费不确定失败。
                let stream = futures_util::stream::unfold(0, |step| async move {
                    match step {
                        0 => Some((
                            Ok::<_, std::io::Error>(Bytes::from_static(b"{\"created\":1,")),
                            1,
                        )),
                        1 => {
                            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                            Some((
                                Err(std::io::Error::new(
                                    std::io::ErrorKind::ConnectionReset,
                                    "reset after headers",
                                )),
                                2,
                            ))
                        }
                        _ => None,
                    }
                });
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "application/json")],
                    Body::from_stream(stream),
                )
            }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["features"]["image_attempt_budget"] = json!(true);
    f["upstreams"][0]["base_url"] = target.into();
    f["upstreams"][0]["image_max_attempts"] = json!(3);
    let app = core_router(ServerState::new(apply(&f), "control".into()));
    let response = app
        .oneshot(request(
            "/v1/images/generations",
            "application/json",
            json_body(&json!({"model": "gpt-image-1", "prompt": "draw"})),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.headers()["x-token-ne-attempts"], "1");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn image_idle_timeout_uses_the_image_limit() {
    let target = serve(Router::new().route(
        "/v1/images/generations",
        post(|| async {
            let stream = futures_util::stream::once(async {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                Ok::<_, std::convert::Infallible>(Bytes::from_static(b"{}"))
            });
            (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "application/json")],
                Body::from_stream(stream),
            )
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["upstreams"][0]["base_url"] = target.into();
    f["limits"]["image_idle_timeout_ms"] = 20.into();
    let app = core_router(ServerState::new(apply(&f), "control".into()));
    let response = app
        .oneshot(request(
            "/v1/images/generations",
            "application/json",
            json_body(&json!({"model": "gpt-image-1", "prompt": "draw"})),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body = body_json(response).await;
    assert_eq!(body["error"]["code"], "upstream_unavailable");
}

#[tokio::test]
async fn non_stream_image_usage_survives_a_body_beyond_the_generic_inspection_limit() {
    let b64 = "A".repeat(1500 * 1024);
    let with_usage = serde_json::to_vec(&json!({
        "created": 1,
        "data": [{"b64_json": b64}],
        "usage": {
            "input_tokens": 10,
            "input_tokens_details": {"image_tokens": 10},
            "output_tokens": 1024,
            "total_tokens": 1034
        }
    }))
    .unwrap();
    let without_usage = serde_json::to_vec(&json!({"created": 1, "data": []})).unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let target = serve(Router::new().route(
        "/v1/images/generations",
        post(move || {
            let index = counter.fetch_add(1, Ordering::SeqCst);
            let body = if index == 0 {
                with_usage.clone()
            } else {
                without_usage.clone()
            };
            async move {
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "application/json")],
                    body,
                )
            }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["upstreams"][0]["base_url"] = target.into();
    let (app, events) = observed(apply(&f));
    for _ in 0..2 {
        let response = app
            .clone()
            .oneshot(request(
                "/v1/images/generations",
                "application/json",
                json_body(&json!({"model": "gpt-image-1", "prompt": "draw"})),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let _ = to_bytes(response.into_body(), 4 << 20).await.unwrap();
    }
    let events = events.lock().unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].image_input_tokens, Some(10));
    assert_eq!(events[0].image_output_tokens, Some(1024));
    assert_eq!(events[0].text_output_tokens, Some(0));
    assert_eq!(events[1].image_output_tokens, None);
    assert_eq!(events[1].total_tokens, None);
}

#[tokio::test]
async fn responses_image_tool_usage_is_recorded_separately_from_base_usage() {
    let sse = format!(
        "data: {}\n\n",
        json!({
            "type": "response.completed",
            "response": {
                "usage": {"input_tokens": 100, "output_tokens": 20, "total_tokens": 120},
                "tool_usage": {"image_gen": {
                    "input_tokens": 80,
                    "input_tokens_details": {"image_tokens": 80},
                    "output_tokens": 300,
                    "cached_tokens_details": {"cached_image_tokens": 16}
                }}
            }
        })
    )
    .into_bytes();
    let returned = sse.clone();
    let target = serve(Router::new().route(
        "/v1/responses",
        post(move || {
            let returned = returned.clone();
            async move {
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "text/event-stream")],
                    returned,
                )
            }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["upstreams"][0]["base_url"] = target.into();
    let (app, events) = observed(apply(&f));
    let response = app
        .oneshot(request(
            "/v1/responses",
            "application/json",
            json_body(&json!({"model": "gpt-5", "stream": true})),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let _ = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    let events = events.lock().unwrap();
    assert_eq!(events.len(), 1);
    let event = &events[0];
    // Tool usage is separate from base usage: 100 base + 80 tool input.
    assert_eq!(event.input_tokens, Some(180));
    assert_eq!(event.text_output_tokens, Some(20));
    assert_eq!(event.image_input_tokens, Some(64));
    assert_eq!(event.cached_image_input_tokens, Some(16));
    assert_eq!(event.image_output_tokens, Some(300));
    assert_eq!(event.outcome, "success");
}

#[tokio::test]
async fn image_requests_accept_requested_name_or_resolved_target_permissions() {
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let target = serve(Router::new().route(
        "/v1/images/generations",
        post({
            let seen = seen.clone();
            move |request: Request<Body>| {
                let seen = seen.clone();
                async move {
                    let bytes = to_bytes(request.into_body(), 8 << 20).await.unwrap();
                    let body: Value = serde_json::from_slice(&bytes).unwrap();
                    seen.lock()
                        .unwrap()
                        .push(body["model"].as_str().unwrap().to_owned());
                    (
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, "application/json")],
                        r#"{"created":1,"data":[]}"#,
                    )
                }
            }
        }),
    ))
    .await;
    let mut f = image_config(true);
    f["features"]["model_name_routing"] = json!(true);
    f["models"].as_array_mut().unwrap().push(json!({
        "model_id": "gpt-image-1-1214",
        "enabled": true,
        "shutdown_date": null,
        "created_at": 1764806400,
        "billing": {
            "input_usd_per_mtok": 1.0,
            "cached_input_usd_per_mtok": null,
            "output_usd_per_mtok": 2.0
        }
    }));
    f["upstream_models"].as_array_mut().unwrap().push(json!({
        "upstream_id": UPSTREAM,
        "model_id": "gpt-image-1-1214",
        "upstream_model_id": "gpt-image-1-1214-up",
        "enabled": true
    }));
    f["model_routes"] = json!([{
        "id": "0193f0c2-7b1a-7c3e-9f00-0000000000aa",
        "pattern": "gpt-image-1",
        "match_type": "exact",
        "target_model_id": "gpt-image-1-1214",
        "upstream_id": null,
        "position": 0,
        "enabled": true
    }]);
    f["upstreams"][0]["base_url"] = target.into();
    f["downstream_keys"][0]["allowed_models"] = json!(["gpt-image-1"]);
    let state = apply(&f);
    let app = core_router(ServerState::new(state.clone(), "control".into()));
    let generate = || {
        request(
            "/v1/images/generations",
            "application/json",
            json_body(&json!({"model": "gpt-image-1", "prompt": "draw"})),
        )
    };

    // Key 只允许请求名时，重定向后的生图请求仍放行。
    let response = app.clone().oneshot(generate()).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let _ = to_bytes(response.into_body(), 1 << 20).await.unwrap();

    // 只允许解析目标模型时，别名请求也放行。
    f["revision"] = 44.into();
    f["downstream_keys"][0]["allowed_models"] = json!(["gpt-image-1-1214"]);
    state
        .apply(
            &serde_json::to_vec(&f).unwrap(),
            ConfigSource::ControlPlane,
            None,
        )
        .unwrap();
    let response = app.clone().oneshot(generate()).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let _ = to_bytes(response.into_body(), 1 << 20).await.unwrap();

    // 请求名与解析目标都未授权时返回 403，且不访问上游。
    f["revision"] = 45.into();
    f["downstream_keys"][0]["allowed_models"] = json!(["gpt-5"]);
    state
        .apply(
            &serde_json::to_vec(&f).unwrap(),
            ConfigSource::ControlPlane,
            None,
        )
        .unwrap();
    let response = app.oneshot(generate()).await.unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let body = body_json(response).await;
    assert_eq!(body["error"]["code"], "model_not_allowed");
    assert_eq!(
        seen.lock().unwrap().as_slice(),
        ["gpt-image-1-1214-up", "gpt-image-1-1214-up"]
    );
}
