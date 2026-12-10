use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
    routing::post,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU64, Ordering},
};
use token_ne_core::{
    config::ValidationOptions,
    live::{ActiveRequest, MAX_ACTIVE, Phase},
    proxy::commit::ForwardingFacts,
    server::{ServerState, router},
    state::{ConfigSource, CoreState, StateOptions},
};
use tower::ServiceExt;

const INSTANCE: &str = "0193f0c2-7b1a-7c3e-9f00-000000000002";
const KEY: &str = "0193f0c2-7b1a-7c3e-9f00-000000000003";
const UPSTREAM: &str = "0193f0c2-7b1a-7c3e-9f00-000000000004";

fn state() -> Arc<CoreState> {
    CoreState::new(INSTANCE.into(), StateOptions::default())
}

fn request(id: &str) -> ActiveRequest {
    ActiveRequest {
        request_id: id.into(),
        downstream_key_id: Some(KEY.into()),
        prompt_cache_key: None,
        requested_model: Some("gpt-5".into()),
        resolved_model: Some("gpt-5".into()),
        request_bytes: 12,
        started_at: chrono::Utc::now(),
    }
}

/// Registers through the real core state so the bounded queue, overflow gauge
/// and guard-based removal are all exercised.
#[test]
fn registry_keeps_newest_and_removes_on_terminal() {
    let core = state();
    assert_eq!(core.live_snapshot().overflow, 0);
    let mut guards = Vec::new();
    for index in 0..MAX_ACTIVE + 1 {
        guards.push(core.live.register(request(&format!("req-{index}"))));
    }
    let snapshot = core.live_snapshot();
    assert_eq!(snapshot.active.len(), MAX_ACTIVE);
    assert_eq!(snapshot.overflow, 1);
    assert!(
        !snapshot
            .active
            .iter()
            .any(|record| record.request_id == "req-0")
    );
    assert!(
        snapshot
            .active
            .iter()
            .any(|record| record.request_id == format!("req-{MAX_ACTIVE}"))
    );

    // Dropping the displaced request clears the overflow gauge: it was active
    // but never returned, and now it is no longer active.
    let displaced = guards.remove(0);
    drop(displaced);
    let snapshot = core.live_snapshot();
    assert_eq!(snapshot.overflow, 0);
    assert_eq!(snapshot.active.len(), MAX_ACTIVE);

    // A tracked request leaves the snapshot on its terminal path.
    let tracked = guards.remove(0);
    drop(tracked);
    let snapshot = core.live_snapshot();
    assert_eq!(snapshot.active.len(), MAX_ACTIVE - 1);
    assert!(
        !snapshot
            .active
            .iter()
            .any(|record| record.request_id == "req-1")
    );
}

#[test]
fn registry_updates_only_the_registered_record() {
    let core = state();
    let guard = core.live.register(request("req-live"));
    guard.update(|record| {
        record.phase = Phase::Requesting;
        record.attempt_count = 2;
        record.upstream_id = Some(UPSTREAM.into());
        record.upstream_model = Some("gpt-5-2026-xx".into());
        record.egress_mode = Some("direct".into());
        record.request_bytes = 99;
        record.response_bytes = 7;
        record.error_class = Some("upstream_http_error".into());
    });
    let snapshot = core.live_snapshot();
    let record = &snapshot.active[0];
    assert_eq!(record.phase, Phase::Requesting);
    assert_eq!(record.attempt_count, 2);
    assert_eq!(record.upstream_id.as_deref(), Some(UPSTREAM));
    assert_eq!(record.upstream_model.as_deref(), Some("gpt-5-2026-xx"));
    assert_eq!(record.egress_mode.as_deref(), Some("direct"));
    assert_eq!(record.request_bytes, 99);
    assert_eq!(record.response_bytes, 7);
    assert_eq!(record.error_class.as_deref(), Some("upstream_http_error"));
}

#[tokio::test]
async fn live_endpoint_requires_control_token_and_matches_contract() {
    let core = state();
    let guard = core.live.register(ActiveRequest {
        request_id: "req-live".into(),
        downstream_key_id: Some(KEY.into()),
        prompt_cache_key: Some("conv-1".into()),
        requested_model: Some("gpt-5".into()),
        resolved_model: Some("gpt-5".into()),
        request_bytes: 42,
        started_at: chrono::Utc::now(),
    });
    guard.update(|record| {
        record.phase = Phase::Requesting;
        record.attempt_count = 1;
        record.upstream_id = Some(UPSTREAM.into());
        record.upstream_model = Some("gpt-5-2026-xx".into());
        record.egress_mode = Some("direct".into());
    });
    let app = router(ServerState::new(core.clone(), "control".into()));

    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/internal/v1/live")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    let response = app
        .oneshot(
            Request::builder()
                .uri("/internal/v1/live")
                .header("authorization", "Bearer control")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap()).unwrap();
    assert_eq!(body["instance_id"], INSTANCE);
    assert_eq!(body["overflow"], 0);
    chrono::DateTime::parse_from_rfc3339(body["captured_at"].as_str().unwrap()).unwrap();
    let active = body["active"].as_array().unwrap();
    assert_eq!(active.len(), 1);
    let record = active[0].as_object().unwrap();
    let mut keys = record.keys().map(String::as_str).collect::<Vec<_>>();
    keys.sort_unstable();
    assert_eq!(
        keys,
        [
            "attempt_count",
            "downstream_key_id",
            "egress_mode",
            "egress_proxy_id",
            "error_class",
            "instance_id",
            "phase",
            "prompt_cache_key",
            "request_body_rewritten",
            "request_bytes",
            "request_bytes_decoded",
            "request_bytes_downstream",
            "request_bytes_upstream",
            "request_compression_algorithm",
            "request_compression_level",
            "request_compression_mode",
            "request_content_encoding_downstream",
            "request_content_encoding_upstream",
            "request_id",
            "requested_model",
            "resolved_model",
            "response_bytes",
            "response_bytes_decoded",
            "response_bytes_downstream",
            "response_bytes_upstream",
            "response_compression_mode",
            "response_content_encoding_downstream",
            "response_content_encoding_upstream",
            "started_at",
            "ttft_ms",
            "upstream_id",
            "upstream_model",
        ]
    );
    assert_eq!(record["request_id"], "req-live");
    assert_eq!(record["instance_id"], INSTANCE);
    assert_eq!(record["downstream_key_id"], KEY);
    assert_eq!(record["prompt_cache_key"], "conv-1");
    assert_eq!(record["phase"], "requesting");
    assert_eq!(record["attempt_count"], 1);
    assert_eq!(record["request_bytes"], 42);
    assert_eq!(record["response_bytes"], 0);
    assert_eq!(record["egress_mode"], "direct");
    assert_eq!(record["ttft_ms"], Value::Null);
    chrono::DateTime::parse_from_rfc3339(record["started_at"].as_str().unwrap()).unwrap();

    // The capability is advertised in meta and in the heartbeat payload.
    let features = token_ne_core::telemetry::FEATURES;
    assert!(features.contains(&"live_snapshot"));
    assert!(
        core.status()["features"]
            .as_array()
            .unwrap()
            .iter()
            .any(|feature| feature == "live_snapshot")
    );
}

#[tokio::test]
async fn live_endpoint_rejects_wrong_token() {
    let app = router(ServerState::new(state(), "control".into()));
    let response = app
        .oneshot(
            Request::builder()
                .uri("/internal/v1/live")
                .header("authorization", "Bearer not-control")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

fn configured(base_url: &str) -> Arc<CoreState> {
    let validation = ValidationOptions {
        allow_insecure_upstreams: true,
    };
    let mut config: Value =
        serde_json::from_slice(include_bytes!("../../docs/fixtures/config.v1.json")).unwrap();
    config["downstream_keys"][0]["sha256"] = hex::encode(Sha256::digest(b"test-key")).into();
    config["upstreams"][0]["base_url"] = base_url.into();
    let core = CoreState::new(
        INSTANCE.into(),
        StateOptions {
            validation,
            ..StateOptions::default()
        },
    );
    core.apply(
        &serde_json::to_vec(&config).unwrap(),
        ConfigSource::ControlPlane,
        None,
    )
    .unwrap();
    core
}

async fn upstream(response: &'static str) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = Router::new().route(
        "/v1/chat/completions",
        post(move || async move {
            (
                [(axum::http::header::CONTENT_TYPE, "application/json")],
                response,
            )
        }),
    );
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{address}")
}

#[tokio::test]
async fn request_registers_with_prompt_key_and_clears_on_success() {
    let base = upstream(r#"{"id":"raw","usage":{"total_tokens":9}}"#).await;
    let core = configured(&base);
    let seen = Arc::new(Mutex::new(None::<(Option<String>, u64)>));
    let captured = seen.clone();
    let state = ServerState::new(core.clone(), "control".into()).with_forwarding_observer(
        Arc::new(move |facts: &ForwardingFacts| {
            *captured.lock().unwrap() =
                Some((facts.prompt_cache_key.clone(), facts.response_bytes));
        }),
    );
    let app = router(state);
    let response = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/chat/completions")
                .header("authorization", "Bearer test-key")
                .header("content-type", "application/json")
                .body(Body::from(
                    r#"{"model":"gpt-5","stream":false,"prompt_cache_key":"conv-42"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    assert_eq!(&bytes[..], br#"{"id":"raw","usage":{"total_tokens":9}}"#);
    let captured = seen.lock().unwrap().clone().unwrap();
    assert_eq!(captured.0.as_deref(), Some("conv-42"));
    assert!(captured.1 > 0);
    // Terminal path removed the record; no overflow was needed.
    let snapshot = core.live_snapshot();
    assert!(snapshot.active.is_empty());
    assert_eq!(snapshot.overflow, 0);
}

#[tokio::test]
async fn request_registers_with_omp_session_header() {
    let base = upstream(r#"{"id":"raw","usage":{"total_tokens":9}}"#).await;
    let core = configured(&base);
    let seen = Arc::new(Mutex::new(None::<Option<String>>));
    let captured = seen.clone();
    let state = ServerState::new(core.clone(), "control".into()).with_forwarding_observer(
        Arc::new(move |facts: &ForwardingFacts| {
            *captured.lock().unwrap() = Some(facts.prompt_cache_key.clone());
        }),
    );
    let app = router(state);
    let response = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/chat/completions")
                .header("authorization", "Bearer test-key")
                .header("content-type", "application/json")
                .header("x-session-id", "omp-session-1")
                .body(Body::from(r#"{"model":"gpt-5","stream":false}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    assert_eq!(&bytes[..], br#"{"id":"raw","usage":{"total_tokens":9}}"#);
    let captured = seen.lock().unwrap().clone().unwrap();
    assert_eq!(captured.as_deref(), Some("omp-session-1"));
    let snapshot = core.live_snapshot();
    assert!(snapshot.active.is_empty());
    assert_eq!(snapshot.overflow, 0);
}

#[tokio::test]
async fn upstream_failure_clears_the_registered_request() {
    // Port 9 is closed, so every attempt fails to connect and the request ends
    // with a synthetic error response. The registry must still drop it.
    let core = configured("http://127.0.0.1:9");
    let app = router(ServerState::new(core.clone(), "control".into()));
    let response = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/chat/completions")
                .header("authorization", "Bearer test-key")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"model":"gpt-5","stream":false}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(!response.status().is_success());
    let _ = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    assert!(core.live_snapshot().active.is_empty());
}

#[tokio::test]
async fn concurrent_requests_are_counted_without_blocking() {
    let base = upstream(r#"{"id":"raw"}"#).await;
    let core = configured(&base);
    let app = router(ServerState::new(core.clone(), "control".into()));
    let calls = Arc::new(AtomicU64::new(0));
    let mut tasks = Vec::new();
    for _ in 0..16 {
        let app = app.clone();
        let calls = calls.clone();
        tasks.push(tokio::spawn(async move {
            let response = app
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/v1/chat/completions")
                        .header("authorization", "Bearer test-key")
                        .header("content-type", "application/json")
                        .body(Body::from(r#"{"model":"gpt-5","stream":false}"#))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let _ = to_bytes(response.into_body(), 1 << 20).await.unwrap();
            calls.fetch_add(1, Ordering::SeqCst);
        }));
    }
    for task in tasks {
        task.await.unwrap();
    }
    assert_eq!(calls.load(Ordering::SeqCst), 16);
    assert!(core.live_snapshot().active.is_empty());
}
