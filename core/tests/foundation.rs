use axum::{
    Json, Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
    routing::get,
};
use base64::{Engine, engine::general_purpose::STANDARD};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::{Arc, atomic::Ordering};
use token_ne_core::{
    affinity::AffinityRuntime,
    config::{Config, ConfigCache, ValidationOptions},
    proxy::{body::RequestBody, routing, upstream},
    server::{ServerState, metrics_router, router},
    state::{ConfigSource, CoreState, SignatureMode, StateOptions},
    telemetry::{ControlPlane, PullResult, StartupConfig, acquire_initial_config},
};
use tower::ServiceExt;
const INSTANCE: &str = "0193f0c2-7b1a-7c3e-9f00-000000000002";
fn fixture() -> Value {
    serde_json::from_str(include_str!("../../docs/fixtures/config.v1.json")).unwrap()
}
use uuid::Uuid;
fn bytes(v: &Value) -> Vec<u8> {
    serde_json::to_vec(v).unwrap()
}
fn parse(v: &Value) -> Result<Config, token_ne_core::config::ConfigError> {
    Config::parse(&bytes(v), INSTANCE, &ValidationOptions::default())
}
fn state() -> Arc<CoreState> {
    CoreState::new(INSTANCE.into(), StateOptions::default())
}
fn configured() -> Arc<CoreState> {
    let s = state();
    let mut f = fixture();
    f["downstream_keys"][0]["sha256"] = hex::encode(Sha256::digest(b"test-key")).into();
    s.apply(&bytes(&f), ConfigSource::ControlPlane, None)
        .unwrap();
    s
}

// The heartbeat's config block reports the schema the core actually applies. It
// used to be a literal 1, so raising the accepted schema left the control plane
// rejecting every heartbeat as incompatible without naming the field.
#[test]
fn heartbeat_reports_the_applied_schema_version() {
    let status = configured().status();
    assert_eq!(status["config"]["schema_version"], 2);
    // The engine's own contract must accept what it publishes.
    assert_eq!(
        status["config"]["schema_version"],
        fixture()["config_schema_version"]
    );
}
#[test]
fn valid_fixture_and_unknown_fields() {
    assert!(parse(&fixture()).is_ok());
    let mut f = fixture();
    f["future"] = json!({"anything":true});
    f["upstreams"][0]["future"] = json!("ignored");
    assert!(parse(&f).is_ok());
}

#[test]
fn upstream_bindings_allow_repeated_upstream_models() {
    let mut f = fixture();
    let upstream_id = f["upstreams"][0]["id"].as_str().unwrap().to_string();
    f["upstream_models"] = json!([
        {"upstream_id": upstream_id, "model_id": "gpt-5", "upstream_model_id": "shared", "enabled": true},
        {"upstream_id": upstream_id, "model_id": "text-embedding-3-small", "upstream_model_id": "shared", "enabled": true}
    ]);
    f["features"]["upstream_multi_binding"] = json!(true);
    let parsed = parse(&f).unwrap();
    assert!(parsed.features.upstream_multi_binding);
    assert_eq!(parsed.upstream_models.len(), 2);
}

#[test]
fn upstream_bindings_reject_repeated_system_models() {
    let mut f = fixture();
    let upstream_id = f["upstreams"][0]["id"].as_str().unwrap().to_string();
    f["upstream_models"] = json!([
        {"upstream_id": upstream_id, "model_id": "gpt-5", "upstream_model_id": "a", "enabled": true},
        {"upstream_id": upstream_id, "model_id": "gpt-5", "upstream_model_id": "b", "enabled": true}
    ]);
    match parse(&f) {
        Ok(_) => panic!("accepted a duplicate system model"),
        Err(error) => assert_eq!(error.0, "upstream_models.model_duplicate"),
    }
}

#[test]
fn image_attempt_budget_requires_the_declared_capability() {
    // 预算大于 1 必须由 features.image_attempt_budget 守护，路径指向该上游。
    let mut f = fixture();
    f["upstreams"][0]["image_max_attempts"] = json!(5);
    match parse(&f) {
        Ok(_) => panic!("accepted a budget above 1 without the capability"),
        Err(error) => assert_eq!(error.0, "upstreams[0].image_max_attempts"),
    }
    f["features"]["image_attempt_budget"] = json!(true);
    let parsed = parse(&f).unwrap();
    assert_eq!(parsed.upstreams[0].image_max_attempts, 5);
    assert!(parsed.features.image_attempt_budget);

    // 范围 1–10 独立于能力标记。
    for value in [0, 11] {
        let mut f = fixture();
        f["features"]["image_attempt_budget"] = json!(true);
        f["upstreams"][0]["image_max_attempts"] = json!(value);
        match parse(&f) {
            Ok(_) => panic!("accepted an out-of-range image_max_attempts of {value}"),
            Err(error) => assert_eq!(error.0, "upstreams[0].image_max_attempts"),
        }
    }

    // 缺失按 1，且不需要能力标记。
    let parsed = parse(&fixture()).unwrap();
    assert_eq!(parsed.upstreams[0].image_max_attempts, 1);
    assert!(!parsed.features.image_attempt_budget);
}
#[test]
fn compatibility_validation_requires_capabilities_and_valid_fields() {
    // Every non-empty field needs its declared capability; the error points at
    // the missing feature so the control plane can explain the 409.
    for (field, value, feature) in [
        (
            "endpoint_paths",
            json!({"chat_completions": "/chat/completions"}),
            "upstream_endpoint_paths",
        ),
        (
            "request_headers",
            json!({"X-Title": "token-ne"}),
            "upstream_request_headers",
        ),
        (
            "body_defaults",
            json!({"temperature": 0.2}),
            "upstream_body_defaults",
        ),
        (
            "rewrite_ops",
            json!([{"op": "set", "path": "/thinking/type", "value": "enabled"}]),
            "upstream_rewrite_ops",
        ),
        (
            "transform_options",
            json!({"request_id_fallback": true}),
            "upstream_rewrite_ops",
        ),
        (
            "session_header",
            json!({"name": "x-opencode-session", "source": "affinity", "hash": true}),
            "upstream_session_header",
        ),
    ] {
        let mut f = fixture();
        let mut compatibility = serde_json::Map::new();
        compatibility.insert(field.to_owned(), value);
        f["upstreams"][0]["compatibility"] = Value::Object(compatibility);
        match parse(&f) {
            Ok(_) => panic!("accepted {field} without {feature}"),
            Err(error) => assert_eq!(error.0, format!("features.{feature}")),
        }
    }

    // Invalid shapes are rejected even when the capability is declared.
    let invalid = [
        json!({"endpoint_paths": {"chat_completions": "/v1/../admin"}}),
        json!({"endpoint_paths": {"unknown": "/x"}}),
        json!({"request_headers": {"Authorization": "Bearer attacker"}}),
        json!({"request_headers": {"Bad Header": "x"}}),
        json!({"request_headers": {"X-Title": "a\r\nb"}}),
        json!({"body_defaults": {"messages": []}}),
        json!({"rewrite_ops": [{"op": "delete", "path": "/model"}]}),
        json!({"rewrite_ops": [{"op": "explode", "path": "/x"}]}),
        json!({"transform_options": {"max_tokens_field": "tokens"}}),
        json!({"session_header": {"name": "authorization", "source": "affinity", "hash": false}}),
        json!({"session_header": {"name": "x-session", "source": "bogus", "hash": false}}),
        json!({"request_headers": {"x-session": "1"}, "session_header": {"name": "x-session", "source": "affinity", "hash": false}}),
        json!({"unknown_field": true}),
    ];
    for compatibility in invalid {
        let mut f = fixture();
        for feature in [
            "upstream_endpoint_paths",
            "upstream_request_headers",
            "upstream_body_defaults",
            "upstream_rewrite_ops",
            "upstream_session_header",
        ] {
            f["features"][feature] = json!(true);
        }
        f["upstreams"][0]["compatibility"] = compatibility;
        assert!(
            parse(&f).is_err(),
            "accepted an invalid compatibility object"
        );
    }

    // A complete object parses and keeps its concrete values.
    let mut f = fixture();
    for feature in [
        "upstream_endpoint_paths",
        "upstream_request_headers",
        "upstream_body_defaults",
        "upstream_rewrite_ops",
        "upstream_session_header",
    ] {
        f["features"][feature] = json!(true);
    }
    f["upstreams"][0]["compatibility"] = json!({
        "endpoint_paths": {"chat_completions": "/chat/completions"},
        "request_headers": {"X-Title": "token-ne"},
        "body_defaults": {"temperature": 0.2},
        "rewrite_ops": [{"op": "set", "path": "/thinking/type", "value": "enabled"}],
        "transform_options": {"request_id_fallback": true},
        "session_header": {"name": "x-opencode-session", "source": "affinity", "hash": true}
    });
    let parsed = parse(&f).unwrap();
    let compatibility = parsed.upstreams[0].compatibility.as_ref().unwrap();
    assert_eq!(
        compatibility.endpoint_paths["chat_completions"],
        "/chat/completions"
    );
    assert_eq!(compatibility.request_headers["X-Title"], "token-ne");
    assert_eq!(compatibility.body_defaults["temperature"], json!(0.2));
    assert_eq!(compatibility.rewrite_ops[0].op, "set");
    assert!(
        compatibility
            .transform_options
            .as_ref()
            .unwrap()
            .request_id_fallback
    );
    assert_eq!(
        compatibility.session_header.as_ref().unwrap().name,
        "x-opencode-session"
    );

    // An upstream without compatibility keeps parsing (old snapshots).
    let parsed = parse(&fixture()).unwrap();
    assert!(parsed.upstreams[0].compatibility.is_none());
}

#[test]
fn invalid_fixtures() {
    let cases = [
        ("/protocol_version", json!(2)),
        ("/config_schema_version", json!(3)),
        ("/instance_id", json!("key_bad")),
        ("/revision", json!(0)),
        ("/issued_at", json!("2099-01-01T00:00:00Z")),
        ("/issued_at", json!("bad")),
        ("/upstreams/0/auth_style", json!("oauth")),
        ("/upstreams/0/base_url", json!("http://api.openai.com")),
        ("/upstreams/0/base_url", json!("https://127.0.0.1")),
        (
            "/upstreams/0/base_url",
            json!("https://[::ffff:192.168.1.1]"),
        ),
        ("/upstreams/0/base_url", json!("https://169.254.169.254")),
        (
            "/upstreams/0/base_url",
            json!("https://secret@api.openai.com"),
        ),
        (
            "/upstreams/0/base_url",
            json!("https://api.openai.com?key=secret"),
        ),
        ("/upstreams/0/connect_timeout_ms", json!(99)),
        ("/upstreams/0/idle_timeout_ms", json!(86_400_001)),
        ("/upstream_models/0/upstream_model_id", json!("")),
        ("/upstream_models/0/model_id", json!("missing")),
        // One system model is served by one upstream model inside an upstream.
        ("/upstream_models/1/model_id", json!("gpt-5")),
        ("/downstream_keys/0/sha256", json!("bad")),
        ("/downstream_keys/0/allowed_models", json!(["missing"])),
        ("/downstream_keys/0/allowed_models", json!(["*", "gpt-5"])),
        ("/models/0/billing/input_usd_per_mtok", json!(-1)),
        ("/models/0/shutdown_date", json!("2026-02-30")),
        ("/models/0/created_at", json!(253_402_300_800_i64)),
        ("/retry/max_attempts", json!(11)),
        ("/retry/retry_statuses", json!([599])),
        ("/retry/retry_statuses", json!([503, 503])),
        ("/retry/backoff_ms", json!([60001])),
        ("/status_rewrite/policy_source", json!("script")),
        ("/status_rewrite/schema_version", json!(2)),
        ("/status_rewrite/never_rewrite/after_commit", json!(false)),
        ("/status_rewrite/never_rewrite/statuses", json!([400])),
        ("/status_rewrite/rules/0/match/committed", json!(true)),
        (
            "/status_rewrite/rules/0/match/error_class",
            json!(["new_unsafe_enum"]),
        ),
        (
            "/status_rewrite/rules/0/match/upstream_status",
            json!([401]),
        ),
        ("/status_rewrite/rules/0/response/status", json!(429)),
        ("/features/status_rewrite", json!(false)),
        ("/usage/spool/segment_bytes", json!(8589934593_u64)),
        ("/usage/spool/max_age_hours", json!(169)),
        ("/limits/max_inflight", json!(0)),
        ("/limits/shutdown_grace_ms", json!(86_400_001)),
    ];
    for (path, value) in cases {
        let mut f = fixture();
        let (parent, field) = path.rsplit_once('/').unwrap();
        f.pointer_mut(parent).unwrap()[field] = value;
        assert!(parse(&f).is_err(), "accepted {path}");
    }
    for field in [
        "protocol_version",
        "features",
        "downstream_keys",
        "models",
        "upstreams",
        "upstream_models",
        "retry",
        "status_rewrite",
        "usage",
        "limits",
    ] {
        let mut f = fixture();
        f.as_object_mut().unwrap().remove(field);
        assert!(parse(&f).is_err(), "missing {field}");
    }
    let mut f = fixture();
    f["models"][0]["billing"]
        .as_object_mut()
        .unwrap()
        .remove("input_usd_per_mtok");
    assert!(parse(&f).is_err());
    for array in ["downstream_keys", "models", "upstreams", "upstream_models"] {
        let mut f = fixture();
        let item = f[array][0].clone();
        f[array].as_array_mut().unwrap().push(item);
        assert!(parse(&f).is_err(), "duplicate {array}");
    }
}

#[test]
fn compatibility_validation_keeps_the_old_shape() {
    // The compatibility block is optional, so the unchanged fixture and every
    // previously published snapshot still parse without the new capabilities.
    let parsed = parse(&fixture()).unwrap();
    assert!(parsed.upstreams.iter().all(|u| u.compatibility.is_none()));

    // The control plane decodes null into a nil map, slice or pointer; the core
    // accepts the same shapes so a published snapshot never fails here.
    let mut f = fixture();
    f["upstreams"][0]["compatibility"] = json!({
        "endpoint_paths": null,
        "request_headers": null,
        "body_defaults": null,
        "rewrite_ops": null,
        "transform_options": null,
        "session_header": null
    });
    let parsed = parse(&f).unwrap();
    let compatibility = parsed.upstreams[0].compatibility.as_ref().unwrap();
    assert!(compatibility.endpoint_paths.is_empty());
    assert!(compatibility.request_headers.is_empty());
    assert!(compatibility.body_defaults.is_empty());
    assert!(compatibility.rewrite_ops.is_empty());
    assert!(compatibility.transform_options.is_none());
    assert!(compatibility.session_header.is_none());
}

#[test]
fn key_auth_and_allowed_models() {
    let s = configured();
    let snapshot = s.snapshot().unwrap();
    let c = &snapshot.config;
    assert!(s.authenticate(c, "wrong").is_none());
    assert!(s.authenticate(c, "test-key").is_some());
    let mut c = c.clone();
    c.downstream_keys[0].enabled = false;
    assert!(s.authenticate(&c, "test-key").is_none());
    let k = &mut c.downstream_keys[0];
    k.allowed_models.clear();
    assert!(!routing::allowed(k, "gpt-5"));
    k.allowed_models = vec!["gpt-5".into()];
    assert!(routing::allowed(k, "gpt-5"));
    assert!(!routing::allowed(k, "GPT-5"));
    k.allowed_models = vec!["*".into()];
    assert!(routing::allowed(k, "anything"));
}
#[test]
fn model_mapping_and_candidates() {
    let mut c = parse(&fixture()).unwrap();
    let model = c.models[0].clone();
    let mut cap = c.upstream_models[0].clone();
    assert_eq!(routing::effective_model_name(&model, &cap), "gpt-5");
    // The binding owns the outgoing name: it must not fall back to model_id.
    cap.upstream_model_id = "gpt-5-2026-xx".into();
    assert_eq!(routing::effective_model_name(&model, &cap), "gpt-5-2026-xx");
    assert_eq!(routing::candidates(&c, "gpt-5", None).len(), 1);
    c.upstream_models[0].enabled = false;
    assert!(routing::candidates(&c, "gpt-5", None).is_empty());
    assert_eq!(routing::visible_models(&c, &c.downstream_keys[0]).len(), 1);
    c.upstream_models[0].enabled = true;
    c.upstreams[0].enabled = false;
    assert!(routing::candidates(&c, "gpt-5", None).is_empty());
    c.upstreams[0].enabled = true;
    let mut upstream = c.upstreams[0].clone();
    upstream.id = "0193f0c2-7b1a-7c3e-9f00-000000000005".into();
    c.upstreams.push(upstream);
    let mut relation = c.upstream_models[0].clone();
    relation.upstream_id = c.upstreams[1].id.clone();
    c.upstream_models.push(relation);
    let ordered = routing::candidates(&c, "gpt-5", None);
    assert_eq!(ordered.len(), 2);
    assert_eq!(ordered[0].upstream.id, c.upstreams[0].id);
    assert_eq!(ordered[1].upstream.id, c.upstreams[1].id);
    c.models[0].enabled = false;
    assert!(routing::candidates(&c, "gpt-5", None).is_empty());
}
#[test]
fn atomic_revision_and_inflight() {
    let s = configured();
    let old = s.snapshot().unwrap();
    let b = old.bytes.clone();
    assert!(s.apply(&b, ConfigSource::ControlPlane, None).is_ok());
    let mut changed = fixture();
    changed["revision"] = 41.into();
    assert!(
        s.apply(&bytes(&changed), ConfigSource::ControlPlane, None)
            .is_err()
    );
    let mut changed: Value = serde_json::from_slice(&b).unwrap();
    changed["future"] = true.into();
    assert!(
        s.apply(&bytes(&changed), ConfigSource::ControlPlane, None)
            .is_err()
    );
    changed["revision"] = 43.into();
    s.apply(&bytes(&changed), ConfigSource::ControlPlane, None)
        .unwrap();
    assert_eq!(old.config.revision, 42);
    assert_eq!(s.snapshot().unwrap().config.revision, 43);
    let g = s.acquire("key", 2, 1).unwrap();
    assert!(s.acquire("key", 2, 1).is_none());
    let h = s.acquire("second", 2, 1).unwrap();
    assert!(s.acquire("third", 2, 1).is_none());
    drop(g);
    drop(h);
    assert_eq!(s.inflight.load(Ordering::Acquire), 0);
    s.draining.store(true, Ordering::Release);
    assert!(!s.ready());
    assert!(s.acquire("key", 2, 1).is_none());
}
#[test]
fn encrypted_cache_round_trip_and_failure() {
    let dir = tempfile::tempdir().unwrap();
    let key = STANDARD.encode([5u8; 32]);
    let cache = ConfigCache::new(dir.path(), &key).unwrap();
    assert!(cache.read().is_err());
    assert!(ConfigCache::new(dir.path(), "bad").is_err());
    let payload = bytes(&fixture());
    cache.write(&payload).unwrap();
    assert_eq!(cache.read().unwrap(), payload);
    let encrypted = std::fs::read(&cache.path).unwrap();
    assert!(!encrypted.windows(10).any(|w| w == b"sk-example"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&cache.path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    assert!(
        ConfigCache::new(dir.path(), &STANDARD.encode([6u8; 32]))
            .unwrap()
            .read()
            .is_err()
    );
    let mut damaged = encrypted;
    damaged[20] ^= 1;
    std::fs::write(&cache.path, damaged).unwrap();
    assert!(cache.read().is_err());
}
#[test]
fn cache_source_not_control_ack_and_override() {
    let dir = tempfile::tempdir().unwrap();
    let cache = ConfigCache::new(dir.path(), &STANDARD.encode([5u8; 32])).unwrap();
    let options = StateOptions {
        cache: Some(cache),
        ..Default::default()
    };
    let first = CoreState::new(INSTANCE.into(), options.clone());
    first
        .apply(&bytes(&fixture()), ConfigSource::ControlPlane, None)
        .unwrap();
    let restarted = CoreState::new(INSTANCE.into(), options);
    restarted.load_cache().unwrap();
    assert!(restarted.ready());
    let snap = restarted.snapshot().unwrap();
    assert!(snap.source == ConfigSource::Cache);
    assert!(snap.last_controlled_at.is_none());
    let path = dir.path().join("override.json");
    std::fs::write(&path, bytes(&fixture())).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    let s = CoreState::new(
        INSTANCE.into(),
        StateOptions {
            override_path: Some(path),
            ..Default::default()
        },
    );
    assert!(s.load_override().unwrap());
    assert!(s.ready());
    assert!(s.snapshot().unwrap().source == ConfigSource::ManualOverride);
    assert!(s.snapshot().unwrap().last_controlled_at.is_none());
    assert!(
        s.apply(&bytes(&fixture()), ConfigSource::ControlPlane, None)
            .is_err()
    );
}
#[test]
fn signatures_and_enforce_override() {
    use hmac::{Hmac, Mac};
    let s = CoreState::new(
        INSTANCE.into(),
        StateOptions {
            signature_mode: SignatureMode::Enforce,
            signing_key: Some(b"sign-key".to_vec()),
            ..Default::default()
        },
    );
    let data = bytes(&fixture());
    assert!(s.apply(&data, ConfigSource::ControlPlane, None).is_err());
    assert!(!s.ready());
    let mut mac = Hmac::<Sha256>::new_from_slice(b"sign-key").unwrap();
    mac.update(&data);
    let sig = format!("sha256={}", hex::encode(mac.finalize().into_bytes()));
    s.apply(&data, ConfigSource::ControlPlane, Some(&sig))
        .unwrap();
    let mut f = fixture();
    f["allow_unsigned"] = true.into();
    assert!(
        s.apply(&bytes(&f), ConfigSource::ManualOverride, None)
            .is_ok()
    );
}
#[tokio::test]
async fn readiness_auth_catalog_and_error_priority() {
    let s = state();
    let app = router(ServerState::new(s.clone(), "control".into()));
    for path in ["/readyz", "/healthz"] {
        let response = app
            .clone()
            .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            if path == "/readyz" {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::OK
            }
        );
        assert!(response.headers().contains_key("x-request-id"));
    }
    assert!(!s.load_cache().unwrap());
    assert!(!s.load_override().unwrap());
    assert!(!s.ready());
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/metrics")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let metrics = metrics_router(ServerState::new(s.clone(), "control".into()));
    let response = metrics
        .oneshot(
            Request::builder()
                .uri("/metrics")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let s = configured();
    let app = router(ServerState::new(s.clone(), "control".into()));
    let missing = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/models")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(missing.status(), 401);
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/models")
                .header("authorization", "Bearer test-key")
                .header("x-request-id", "client-id")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["x-request-id"], "client-id");
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 10000).await.unwrap()).unwrap();
    assert_eq!(body["data"].as_array().unwrap().len(), 2);
    assert_eq!(
        body["data"][0],
        json!({"id":"gpt-5","object":"model","created":1764806400,"owned_by":"token-ne","shutdown_date":null})
    );
    assert_eq!(s.inflight.load(Ordering::Acquire), 0);
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/internal/v1/status")
                .header("authorization", "Bearer control")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let mut f = fixture();
    f["revision"] = 43.into();
    f["downstream_keys"][0]["sha256"] = hex::encode(Sha256::digest(b"test-key")).into();
    f["downstream_keys"][0]["allowed_models"] = json!([]);
    s.apply(&bytes(&f), ConfigSource::ControlPlane, None)
        .unwrap();
    for (model, status) in [("missing", 404), ("gpt-5", 403)] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/embeddings")
                    .header("authorization", "Bearer test-key")
                    .header("content-type", "application/json")
                    .body(Body::from(format!("{{\"model\":\"{model}\"}}")))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), status);
    }
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/models/gpt-5")
                .header("authorization", "Bearer test-key")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), 404);
    let response = app
        .oneshot(
            Request::builder()
                .uri("/v1/unsupported")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), 404);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 10000).await.unwrap()).unwrap();
    assert_eq!(body["error"]["code"], "unknown_endpoint");
    assert_eq!(body["error"]["type"], "invalid_request_error");
}

#[tokio::test]
async fn affinity_invalidate_validates_protocol_and_accepts_repairs() {
    let runtime = Arc::new(AffinityRuntime::new(
        ControlPlane::new("http://127.0.0.1:1", "token".into()).unwrap(),
        INSTANCE.into(),
    ));
    let app = router(ServerState::new(state(), "control".into()).with_affinity(runtime));
    let send = |body: &str, request_id: Option<&str>| {
        let mut request = Request::builder()
            .method("PUT")
            .uri("/internal/v1/affinity/invalidate")
            .header("Authorization", "Bearer control")
            .header("x-token-ne-protocol-version", "1");
        if let Some(id) = request_id {
            request = request.header("x-token-ne-request-id", id);
        }
        app.clone()
            .oneshot(request.body(Body::from(body.to_owned())).unwrap())
    };

    let missing_id = send(r#"{"manual_epoch":1,"clear_all":true}"#, None)
        .await
        .unwrap();
    assert_eq!(missing_id.status(), StatusCode::BAD_REQUEST);
    let missing_id_body = to_bytes(missing_id.into_body(), usize::MAX).await.unwrap();
    assert!(String::from_utf8_lossy(&missing_id_body).contains("\"protocol_version\""));

    let request_id = Uuid::now_v7().to_string();
    let malformed = send("{}", Some(&request_id)).await.unwrap();
    assert_eq!(malformed.status(), StatusCode::BAD_REQUEST);

    let wrong_version = app
        .clone()
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri("/internal/v1/affinity/invalidate")
                .header("Authorization", "Bearer control")
                .header("x-token-ne-protocol-version", "2")
                .header("x-token-ne-request-id", Uuid::now_v7().to_string())
                .body(Body::from(r#"{"manual_epoch":7,"clear_all":true}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(wrong_version.status(), StatusCode::CONFLICT);
    let wrong_version_body = to_bytes(wrong_version.into_body(), usize::MAX)
        .await
        .unwrap();
    assert!(String::from_utf8_lossy(&wrong_version_body).contains("incompatible_version"));

    let targeted = send(
        r#"{"manual_epoch":8,"clear_all":false,"keys":[{"downstream_key_id":"00000000-0000-0000-0000-000000000001","prompt_cache_key":"conv"}]}"#,
        Some(&Uuid::now_v7().to_string()),
    )
    .await
    .unwrap();
    assert_eq!(targeted.status(), StatusCode::NO_CONTENT);

    let valid = send(
        r#"{"manual_epoch":7,"clear_all":true}"#,
        Some(&Uuid::now_v7().to_string()),
    )
    .await
    .unwrap();
    assert_eq!(valid.status(), StatusCode::NO_CONTENT);
}
#[tokio::test]
async fn model_catalog_defaults_missing_created_at() {
    let s = state();
    let mut f = fixture();
    f["models"][0]["created_at"] = Value::Null;
    f["downstream_keys"][0]["sha256"] = hex::encode(Sha256::digest(b"test-key")).into();
    s.apply(&bytes(&f), ConfigSource::ControlPlane, None)
        .unwrap();
    let response = router(ServerState::new(s, "control".into()))
        .oneshot(
            Request::builder()
                .uri("/v1/models")
                .header("authorization", "Bearer test-key")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 10000).await.unwrap()).unwrap();
    let model = body["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|model| model["id"] == "gpt-5")
        .unwrap();
    assert_eq!(model["created"], 0);
}
#[test]
fn body_rewrite_and_header_safety() {
    let b = RequestBody::parse(
        bytes(&json!({"model":"public","stream":true,"messages":[{"content":"hello"}],"extra":1}))
            .into(),
    )
    .unwrap();
    let v: Value = serde_json::from_slice(&b.rewrite("mapped", true).unwrap()).unwrap();
    assert_eq!(v["model"], "mapped");
    assert_eq!(v["stream_options"]["include_usage"], true);
    assert_eq!(v["extra"], 1);
    assert_eq!(v["messages"][0]["content"], "hello");
    let b = RequestBody::parse(
        bytes(&json!({"model":"public","stream":true,"stream_options":{"include_usage":false}}))
            .into(),
    )
    .unwrap();
    let v: Value = serde_json::from_slice(&b.rewrite("mapped", true).unwrap()).unwrap();
    assert_eq!(v["stream_options"]["include_usage"], false);
    let b =
        RequestBody::parse(bytes(&json!({"model":"public","stream":true,"messages":[]})).into())
            .unwrap();
    let v: Value = serde_json::from_slice(&b.rewrite("mapped", false).unwrap()).unwrap();
    assert!(v.get("stream_options").is_none());
    let c = parse(&fixture()).unwrap();
    let mut incoming = axum::http::HeaderMap::new();
    for (n, v) in [
        ("authorization", "Bearer downstream"),
        ("cookie", "secret"),
        ("connection", "x-secret"),
        ("x-secret", "private"),
        ("x-token-ne-probe", "1"),
        ("openai-beta", "responses=v1"),
    ] {
        incoming.insert(n, v.parse().unwrap());
    }
    let headers = upstream::request_headers(&incoming, &c.upstreams[0], "request", None).unwrap();
    assert_eq!(headers["authorization"], "Bearer sk-example");
    assert!(!headers.contains_key("cookie"));
    assert!(!headers.contains_key("x-secret"));
    assert!(!headers.contains_key("x-token-ne-probe"));
    assert_eq!(headers["openai-beta"], "responses=v1");
    let mut u = c.upstreams[0].clone();
    u.base_url = "https://gateway.example.com/openai/".into();
    assert_eq!(
        upstream::target_url(
            &u,
            "/v1/embeddings",
            Some("a=1"),
            &ValidationOptions::default()
        )
        .unwrap()
        .as_str(),
        "https://gateway.example.com/openai/v1/embeddings?a=1"
    );
    for (base, expected) in [
        (
            "https://gateway.example.com/v1",
            "https://gateway.example.com/v1/chat/completions",
        ),
        (
            "https://gateway.example.com/step_plan/v1/",
            "https://gateway.example.com/step_plan/v1/chat/completions",
        ),
    ] {
        u.base_url = base.into();
        assert_eq!(
            upstream::target_url(
                &u,
                "/v1/chat/completions",
                None,
                &ValidationOptions::default()
            )
            .unwrap()
            .as_str(),
            expected
        );
    }
}
#[tokio::test]
async fn bounded_body() {
    assert!(matches!(
        RequestBody::read(Body::from("123456"), 5).await,
        Err(token_ne_core::proxy::body::BodyError::TooLarge)
    ));
}
#[tokio::test]
async fn config_pull_etag_and_heartbeat() {
    use axum::{extract::State, http::HeaderMap};
    #[derive(Clone)]
    struct Mock {
        seen: Arc<std::sync::Mutex<Vec<String>>>,
    }
    async fn config(State(m): State<Mock>, headers: HeaderMap) -> axum::response::Response {
        use axum::response::IntoResponse;
        assert_eq!(headers["authorization"], "Bearer control");
        m.seen.lock().unwrap().push(
            headers
                .get("if-none-match")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .into(),
        );
        if headers.contains_key("if-none-match") {
            (StatusCode::NOT_MODIFIED, "").into_response()
        } else {
            ([(axum::http::header::ETAG, "\"42\"")], Json(fixture())).into_response()
        }
    }
    let mock = Mock {
        seen: Arc::new(std::sync::Mutex::new(Vec::new())),
    };
    let app = Router::new()
        .route("/internal/v1/config", get(config))
        .route(
            "/internal/v1/cores/{id}/heartbeat",
            axum::routing::put(|Json(v): Json<Value>| async move {
                assert_eq!(v["type"], "heartbeat");
                assert_eq!(v["payload"]["instance_id"], INSTANCE);
                assert!(v["message_id"].as_str().unwrap().contains("-"));
                StatusCode::NO_CONTENT
            }),
        )
        .with_state(mock.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = ControlPlane::new(&format!("http://{addr}"), "control".into()).unwrap();
    let s = state();
    assert_eq!(client.pull(&s).await.unwrap(), PullResult::Applied);
    assert_eq!(client.pull(&s).await.unwrap(), PullResult::Unchanged);
    client.heartbeat(&s).await.unwrap();
    assert_eq!(*mock.seen.lock().unwrap(), vec!["", "\"42\""]);
    task.abort();
}

#[tokio::test]
async fn body_read_failure_is_not_size_failure() {
    let stream = futures_util::stream::once(async {
        Err::<axum::body::Bytes, _>(std::io::Error::other("closed"))
    });
    assert!(matches!(
        RequestBody::read(Body::from_stream(stream), 100).await,
        Err(token_ne_core::proxy::body::BodyError::Read)
    ));
}
#[test]
fn invalid_cache_does_not_enable_readiness() {
    let dir = tempfile::tempdir().unwrap();
    let cache = ConfigCache::new(dir.path(), &STANDARD.encode([8u8; 32])).unwrap();
    let s = CoreState::new(
        INSTANCE.into(),
        StateOptions {
            cache: Some(cache.clone()),
            ..Default::default()
        },
    );
    assert!(s.load_cache().is_err());
    assert!(!s.ready());
    cache.write(b"corrupt envelope").unwrap();
    assert!(s.load_cache().is_err());
    assert!(!s.ready());
    let mut wrong = fixture();
    wrong["instance_id"] = "0193f0c2-7b1a-7c3e-9f00-000000000009".into();
    cache
        .write(&bytes(
            &json!({"bytes":STANDARD.encode(bytes(&wrong)),"signature":null}),
        ))
        .unwrap();
    assert!(s.load_cache().is_err());
    assert!(!s.ready());
}
#[test]
fn identical_revision_keeps_snapshot_identity() {
    let s = configured();
    let first = s.snapshot().unwrap();
    let second = s
        .apply(&first.bytes, ConfigSource::ControlPlane, None)
        .unwrap();
    assert!(Arc::ptr_eq(&first, &second));
}

// During a rolling upgrade the control plane hands a core that predates
// `position` a snapshot with the routing capability switched off and no rule
// list. Requests that depend on a rule then 404, and without a separate counter
// that is indistinguishable from a caller misspelling a model name. The two
// counters are the only way an operator can tell a mid-rollout fleet from a
// genuine client error, so they must be exported and must move independently.
#[test]
fn model_not_found_and_route_table_absent_are_separate_signals() {
    let s = state();
    let before = token_ne_core::telemetry::metrics(&s);
    assert!(before.contains("token_ne_core_model_not_found_total 0"));
    assert!(before.contains("token_ne_core_route_table_absent_total 0"));

    s.model_not_found_total.fetch_add(1, Ordering::Relaxed);
    let middle = token_ne_core::telemetry::metrics(&s);
    assert!(middle.contains("token_ne_core_model_not_found_total 1"));
    // A misspelled name must not look like a routeless instance.
    assert!(middle.contains("token_ne_core_route_table_absent_total 0"));

    s.route_table_absent_total.fetch_add(1, Ordering::Relaxed);
    let after = token_ne_core::telemetry::metrics(&s);
    assert!(after.contains("token_ne_core_model_not_found_total 1"));
    assert!(after.contains("token_ne_core_route_table_absent_total 1"));
}

// The counter test above proves the series is exported; this one proves the 404
// path actually moves it. Both halves matter: a counter wired to nothing looks
// healthy on a dashboard while the fleet is mid-rollout.
#[tokio::test]
async fn an_unknown_model_name_moves_the_not_found_counter() {
    let s = configured();
    let app = router(ServerState::new(s.clone(), "control".into()));
    assert_eq!(s.model_not_found_total.load(Ordering::Relaxed), 0);

    let response = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/chat/completions")
                .header("authorization", "Bearer test-key")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"model":"no-such-model","messages":[]}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(s.model_not_found_total.load(Ordering::Relaxed), 1);
    // The fixture does not enable model_name_routing, which is exactly the shape
    // a core gets mid-rollout: the 404 lands in both buckets so an operator can
    // see "this instance cannot resolve names at all" separate from a mistyped
    // model.
    assert_eq!(s.route_table_absent_total.load(Ordering::Relaxed), 1);
}

// The other half: with routing enabled a miss must not be blamed on the rollout.
#[tokio::test]
async fn a_miss_under_routing_is_not_counted_as_a_routeless_instance() {
    let s = configured();
    let mut f = fixture();
    f["features"]["model_name_routing"] = true.into();
    // `configured()` swapped the key hash; a fresh fixture resets it to the
    // placeholder, so re-apply the digest or the request stops at 401.
    f["downstream_keys"][0]["sha256"] = hex::encode(Sha256::digest(b"test-key")).into();
    let next = s.snapshot().unwrap().config.revision + 1;
    f["revision"] = next.into();
    s.apply(&bytes(&f), ConfigSource::ControlPlane, None)
        .unwrap();
    let app = router(ServerState::new(s.clone(), "control".into()));
    let response = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/chat/completions")
                .header("authorization", "Bearer test-key")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"model":"no-such-model","messages":[]}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(s.model_not_found_total.load(Ordering::Relaxed), 1);
    assert_eq!(s.route_table_absent_total.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn startup_pull_failures_fall_back_to_the_cache() {
    let app = Router::new().route(
        "/internal/v1/config",
        get(|| async { StatusCode::NOT_FOUND }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = ControlPlane::new(&format!("http://{addr}"), "control".into()).unwrap();

    // A rejected pull with a signed cache must start from the cache instead of
    // silently losing readiness.
    let dir = tempfile::tempdir().unwrap();
    let cache = ConfigCache::new(dir.path(), &STANDARD.encode([7u8; 32])).unwrap();
    cache
        .write(
            &serde_json::to_vec(&json!({
                "bytes": STANDARD.encode(bytes(&fixture())),
                "signature": null,
            }))
            .unwrap(),
        )
        .unwrap();
    let cached = CoreState::new(
        INSTANCE.into(),
        StateOptions {
            cache: Some(cache),
            ..Default::default()
        },
    );
    assert_eq!(
        acquire_initial_config(&cached, Some(&client)).await,
        StartupConfig::Cached
    );
    assert!(cached.ready());
    assert!(matches!(
        cached.snapshot().unwrap().source,
        ConfigSource::Cache
    ));

    // Without a cache the instance stays not ready and never serves.
    let cold = CoreState::new(INSTANCE.into(), StateOptions::default());
    assert_eq!(
        acquire_initial_config(&cold, Some(&client)).await,
        StartupConfig::None
    );
    assert!(!cold.ready());
    assert_eq!(
        acquire_initial_config(&cold, None).await,
        StartupConfig::None
    );
    task.abort();
}

#[tokio::test]
async fn image_models_are_hidden_until_the_image_feature_is_enabled() {
    for (enabled, want) in [(false, 1usize), (true, 2usize)] {
        let s = state();
        let mut f = fixture();
        f["features"]["images"] = json!(enabled);
        f["models"][1]["kind"] = json!("image");
        f["downstream_keys"][0]["sha256"] = hex::encode(Sha256::digest(b"test-key")).into();
        s.apply(&bytes(&f), ConfigSource::ControlPlane, None)
            .unwrap();
        let response = router(ServerState::new(s, "control".into()))
            .oneshot(
                Request::builder()
                    .uri("/v1/models")
                    .header("authorization", "Bearer test-key")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 10000).await.unwrap()).unwrap();
        assert_eq!(body["data"].as_array().unwrap().len(), want);
        let ids: Vec<_> = body["data"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids.contains(&"text-embedding-3-small"), enabled);
    }
}

// Browser BYOK clients cannot send Authorization on a preflight. The data plane
// must answer OPTIONS before authentication and attach the CORS header to both
// success and error responses, while leaving management and internal routes
// same-origin.
#[tokio::test]
async fn browser_cors_covers_the_downstream_entry_only() {
    let app = router(ServerState::new(configured(), "control".into()));
    let preflight = app
        .clone()
        .oneshot(
            Request::builder()
                .method("OPTIONS")
                .uri("/v1/chat/completions")
                .header("origin", "https://web.example")
                .header("access-control-request-method", "POST")
                .header(
                    "access-control-request-headers",
                    "authorization, content-type, x-stainless-lang",
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(preflight.status(), StatusCode::NO_CONTENT);
    assert_eq!(preflight.headers()["access-control-allow-origin"], "*");
    assert_eq!(
        preflight.headers()["access-control-allow-methods"],
        "GET, POST, OPTIONS"
    );
    assert_eq!(
        preflight.headers()["access-control-allow-headers"],
        "authorization, content-type, x-stainless-lang"
    );
    assert_eq!(preflight.headers()["access-control-max-age"], "600");
    // A diagnostic header that is emitted but not listed here is invisible to a
    // browser client, so the exact expose list is part of the contract.
    assert_eq!(
        preflight.headers()["access-control-expose-headers"],
        "x-request-id, retry-after, x-token-ne-attempts, x-token-ne-upstream, x-token-ne-upstream-status, x-token-ne-retryable, x-token-ne-converter"
    );

    let unauthorized = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/chat/completions")
                .header("origin", "https://web.example")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"model":"gpt-5","messages":[]}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(unauthorized.headers()["access-control-allow-origin"], "*");
    assert!(
        unauthorized
            .headers()
            .contains_key("access-control-expose-headers")
    );

    let catalog = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/models")
                .header("origin", "https://web.example")
                .header("authorization", "Bearer test-key")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(catalog.status(), StatusCode::OK);
    assert_eq!(catalog.headers()["access-control-allow-origin"], "*");

    let internal = app
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri("/internal/v1/config")
                .header("origin", "https://web.example")
                .header("authorization", "Bearer control")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(
        !internal
            .headers()
            .contains_key("access-control-allow-origin")
    );
}
