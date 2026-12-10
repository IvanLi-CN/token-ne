use std::sync::Arc;
use std::time::Duration;
use token_ne_core::proxy::commit::{ForwardingFacts, Outcome};
use token_ne_core::proxy::usage::AttemptFact;
use token_ne_core::proxy::usage::Rejection;
use token_ne_core::proxy::usage::UsageEvent;
use token_ne_core::proxy::usage::assemble;
use token_ne_core::proxy::usage::{RouteCandidate, RouteSnapshot};
use token_ne_core::spool::Spool;
use token_ne_core::state::{CoreState, StateOptions};
use token_ne_core::usage_client;

fn event() -> UsageEvent {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../docs/fixtures/usage-batch.v1.json")).unwrap();
    let mut event: UsageEvent =
        serde_json::from_value(fixture["payload"]["events"][0].clone()).unwrap();
    event.occurred_at = chrono::Utc::now().to_rfc3339();
    event
}

#[test]
fn fixture_usage_event_is_body_free_and_compatible() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../docs/fixtures/usage-batch.v1.json")).unwrap();
    let event: UsageEvent =
        serde_json::from_value(fixture["payload"]["events"][0].clone()).unwrap();
    assert_eq!(event.input_tokens, Some(1200));
    assert_eq!(event.ttft_ms, Some(420));
    assert_eq!(event.attempt_ttfb_ms, Some(380));
    assert_eq!(event.attempt_duration_ms, Some(5000));
    assert_eq!(event.upstream_ttfb_ms, Some(380));
    assert_eq!(event.upstream_duration_ms, Some(5000));
    let encoded = serde_json::to_string(&event).unwrap();
    assert!(encoded.contains("\"attempt_ttfb_ms\""));
    assert!(encoded.contains("\"attempt_duration_ms\""));
    assert!(encoded.contains("\"upstream_ttfb_ms\""));
    assert!(encoded.contains("\"upstream_duration_ms\""));
    assert!(!encoded.contains("prompt"));
    assert!(!encoded.contains("headers"));
}

#[test]
fn preserves_event_fidelity_and_bounds_safe_error_fields() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../docs/fixtures/usage-batch.v1.json")).unwrap();
    let mut event: UsageEvent =
        serde_json::from_value(fixture["payload"]["events"][0].clone()).unwrap();
    event.error_code = Some("x".repeat(200));
    event.error_message = Some("safe".repeat(400));
    assert_eq!(event.status_rewritten_from, None);
    assert_eq!(event.attempt_count, 1);
    assert_eq!(event.cached_input_tokens, Some(800));
    assert_eq!(event.reasoning_tokens, Some(120));
    assert_eq!(event.upstream_ttfb_ms, Some(380));
    assert_eq!(event.attempt_ttfb_ms, Some(380));
    assert_eq!(event.duration_ms, 5300);
    assert_eq!(event.upstream_duration_ms, Some(5000));
    assert_eq!(event.attempt_duration_ms, Some(5000));
    assert!(event.error_message.as_ref().unwrap().len() > 1024);
}

fn facts() -> ForwardingFacts {
    ForwardingFacts {
        request_id: "req".into(),
        downstream_key_id: "key".into(),
        endpoint: "/v1/chat/completions".into(),
        requested_model: "model".into(),
        resolved_model: None,
        upstream_id: None,
        egress_proxy_id: None,
        upstream_model: None,
        prompt_cache_key: None,
        affinity_epoch: None,
        affinity_generation: None,
        affinity_source: None,
        affinity_upstream_id: None,
        stream: true,
        attempts: 1,
        attempt_log: Vec::new(),
        route_trace: None,
        status: Some(200),
        status_rewritten_from: None,
        rewritten_code: None,
        reasoning_effort: None,
        request_bytes: 0,
        request_bytes_decoded: None,
        request_bytes_upstream: None,
        request_content_encoding_downstream: None,
        request_content_encoding_upstream: None,
        request_compression_algorithm: None,
        request_compression_mode: None,
        request_compression_level: None,
        request_body_rewritten: None,
        response_bytes: 0,
        response_bytes_upstream: None,
        response_bytes_decoded: None,
        response_content_encoding_upstream: None,
        response_content_encoding_downstream: None,
        response_compression_mode: None,
        attempt_ttfb: Some(Duration::from_millis(12)),
        attempt_duration: Some(Duration::from_millis(34)),
        ttft: Some(Duration::from_millis(5)),
        duration: Duration::from_millis(56),
        usage: None,
        usage_expected: false,
        stream_events_seen: false,
        conversion: None,
        outcome: Outcome::Success,
        error_class: None,
        error_code: None,
        error_message: None,
        upstream_error_code: None,
        upstream_error_type: None,
        upstream_error_message: None,
    }
}

#[test]
fn assemble_marks_only_the_last_attempt_terminal() {
    let mut f = facts();
    f.attempts = 2;
    f.attempt_log = vec![
        AttemptFact {
            attempt_index: 1,
            upstream_id: "up-1".into(),
            upstream_model: "m".into(),
            egress_mode: "direct".into(),
            egress_proxy_id: None,
            started_at: "2026-01-01T00:00:00Z".into(),
            ttfb_ms: Some(10),
            duration_ms: Some(20),
            http_status: Some(429),
            error_class: Some("upstream_rate_limited".into()),
            error_code: Some("rate_limited".into()),
            retry: true,
            terminal: false,
        },
        AttemptFact {
            attempt_index: 2,
            upstream_id: "up-2".into(),
            upstream_model: "m".into(),
            egress_mode: "proxy".into(),
            egress_proxy_id: Some("proxy-1".into()),
            started_at: "2026-01-01T00:00:01Z".into(),
            ttfb_ms: Some(12),
            duration_ms: Some(34),
            http_status: Some(200),
            error_class: None,
            error_code: None,
            retry: false,
            terminal: false,
        },
    ];
    let event = assemble(&f, "instance");
    assert_eq!(event.attempt_count, 2);
    assert_eq!(event.attempts.len(), 2);
    assert!(!event.attempts[0].terminal);
    assert!(event.attempts[0].retry);
    assert!(event.attempts[1].terminal);
    assert_eq!(event.attempts[1].upstream_id, "up-2");
}

#[test]
fn assemble_clears_retry_on_the_terminal_attempt() {
    let mut f = facts();
    f.attempts = 1;
    f.attempt_log = vec![AttemptFact {
        attempt_index: 1,
        upstream_id: "up-1".into(),
        upstream_model: "m".into(),
        egress_mode: "direct".into(),
        egress_proxy_id: None,
        started_at: "2026-01-01T00:00:00Z".into(),
        ttfb_ms: None,
        duration_ms: Some(20),
        http_status: Some(503),
        error_class: Some("upstream_http_error".into()),
        error_code: Some("unavailable".into()),
        retry: true,
        terminal: false,
    }];
    let event = assemble(&f, "instance");
    assert!(event.attempts[0].terminal);
    assert!(!event.attempts[0].retry);
}

#[test]
fn assemble_preserves_route_snapshot() {
    let mut f = facts();
    f.route_trace = Some(RouteSnapshot {
        requested_model: "requested".into(),
        resolved_model: "resolved".into(),
        resolution: Some(serde_json::json!({
            "scope": "global",
            "position": 3,
            "match": "glob",
            "decision": {
                "code": "affinity_exact_binding",
                "selected_candidate_order": 1,
                "selected_upstream_id": "up",
                "selected_upstream_model": "m",
                "tier": "primary",
                "binding_source": "automatic",
                "binding_generation": 7,
                "recent_success": true
            }
        })),
        affinity: Some(serde_json::json!({
            "source": "exact",
            "epoch": 4,
            "generation": 7,
            "target_upstream_id": "up",
            "binding_source": "automatic",
            "recent_upstreams": ["up"],
            "hard": false,
            "blocked": false
        })),
        candidates: vec![RouteCandidate {
            upstream_id: "up".into(),
            upstream_model: "m".into(),
            tier: "primary".into(),
            order: 1,
            state: "available".into(),
            selected: true,
            reason: None,
            reason_code: "affinity_exact_binding".into(),
        }],
        excluded: Vec::new(),
        truncated: false,
    });
    let event = assemble(&f, "instance");
    let trace = event.route_trace.as_ref().expect("route trace");
    assert_eq!(trace.resolved_model, "resolved");
    assert!(trace.resolution.is_some());
    assert!(trace.affinity.is_some());
    assert!(trace.candidates[0].selected);
    assert_eq!(trace.candidates[0].order, 1);
    assert_eq!(trace.candidates[0].reason_code, "affinity_exact_binding");
    assert_eq!(
        trace.resolution.as_ref().unwrap()["decision"]["code"],
        "affinity_exact_binding"
    );
    let value = serde_json::to_value(&event).unwrap();
    assert!(value.get("route_trace").is_some());
    assert_eq!(value["route_trace"]["excluded"], serde_json::json!([]));
}

#[test]
fn assemble_fits_attempts_and_route_trace_in_one_budget() {
    let mut f = facts();
    f.attempts = 10;
    f.attempt_log = (1..=10)
        .map(|index| AttemptFact {
            attempt_index: index,
            upstream_id: format!("0193f0c2-7b1a-7c3e-9f00-{index:012}"),
            upstream_model: "m".repeat(128),
            egress_mode: "direct".into(),
            egress_proxy_id: None,
            started_at: "2026-01-01T00:00:00Z".into(),
            ttfb_ms: Some(1),
            duration_ms: Some(2),
            http_status: Some(503),
            error_class: Some("upstream_http_error".into()),
            error_code: Some("e".repeat(128)),
            retry: index < 10,
            terminal: index == 10,
        })
        .collect();
    f.route_trace = Some(RouteSnapshot {
        requested_model: "r".repeat(256),
        resolved_model: "r".repeat(256),
        resolution: None,
        affinity: None,
        candidates: (1..=8)
            .map(|index| RouteCandidate {
                upstream_id: format!("0193f0c2-7b1a-7c3e-9f00-{index:012}"),
                upstream_model: "m".repeat(128),
                tier: "primary".into(),
                order: index,
                state: "available".into(),
                selected: index == 1,
                reason: None,
                reason_code: "stable_order".into(),
            })
            .collect(),
        excluded: (1..=8)
            .map(|index| token_ne_core::proxy::usage::RouteExcluded {
                upstream_id: format!("0193f0c2-7b1a-7c3e-9f00-{index:012}"),
                upstream_model: "m".repeat(128),
                reason: "upstream_disabled".into(),
            })
            .collect(),
        truncated: false,
    });
    let event = assemble(&f, "instance");
    let size = serde_json::to_vec(&serde_json::json!({
        "attempts": event.attempts,
        "route_trace": event.route_trace,
    }))
    .unwrap()
    .len();
    assert!(size <= 8192, "trace size was {size}");
    assert!(event.route_trace.unwrap().truncated);
}

#[test]
fn max_bounded_attempts_and_route_trace_fit_the_server_trace_limit() {
    let attempts: Vec<AttemptFact> = (1..=10)
        .map(|index| AttemptFact {
            attempt_index: index,
            upstream_id: format!("0193f0c2-7b1a-7c3e-9f00-{index:012}"),
            upstream_model: "m".repeat(128),
            egress_mode: "direct".into(),
            egress_proxy_id: None,
            started_at: "2026-01-01T00:00:00.123456789Z".into(),
            ttfb_ms: Some(u64::MAX),
            duration_ms: Some(u64::MAX),
            http_status: Some(599),
            error_class: Some("e".repeat(64)),
            error_code: Some("e".repeat(64)),
            retry: index < 10,
            terminal: index == 10,
        })
        .collect();
    let mut f = facts();
    f.attempts = 10;
    f.attempt_log = attempts;
    f.route_trace = Some(RouteSnapshot {
        requested_model: "r".repeat(256),
        resolved_model: "r".repeat(256),
        resolution: Some(serde_json::json!({
            "scope": "global",
            "position": 1,
            "match": "glob",
            "rule_id": "r".repeat(64),
            "decision": {
                "code": "stable_order",
                "selected_candidate_order": 1,
                "selected_upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000001",
                "selected_upstream_model": "m".repeat(128)
            }
        })),
        affinity: Some(serde_json::json!({
            "source": "exact",
            "target_upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000001",
            "target_upstream_model": "m".repeat(128),
            "binding_source": "automatic",
            "generation": 7,
            "hard": false,
            "blocked": false
        })),
        candidates: (1..=8)
            .map(|index| RouteCandidate {
                upstream_id: format!("0193f0c2-7b1a-7c3e-9f00-{index:012}"),
                upstream_model: "m".repeat(128),
                tier: "primary".into(),
                order: index,
                state: "available".into(),
                selected: index == 1,
                reason: None,
                reason_code: "stable_order".into(),
            })
            .collect(),
        excluded: (1..=8)
            .map(|index| token_ne_core::proxy::usage::RouteExcluded {
                upstream_id: format!("0193f0c2-7b1a-7c3e-9f00-{index:012}"),
                upstream_model: "m".repeat(128),
                reason: "upstream_disabled".into(),
            })
            .collect(),
        truncated: false,
    });
    let event = assemble(&f, "instance");
    assert_eq!(event.attempts.len(), 10);
    let size = serde_json::to_vec(&serde_json::json!({
        "attempts": event.attempts,
        "route_trace": event.route_trace,
    }))
    .unwrap()
    .len();
    assert!(size <= 8192, "full trace size was {size}");
}

#[test]
fn rejection_queue_is_bounded_and_acknowledged() {
    let state = CoreState::new(
        "0193f0c2-7b1a-7c3e-9f00-000000000002".into(),
        StateOptions::default(),
    );
    for i in 0..105 {
        state.record_rejection(Rejection {
            occurred_at: "2026-12-09T00:00:00Z".into(),
            request_id: format!("req-{i}"),
            downstream_key_id: None,
            requested_model: Some("m".into()),
            endpoint: Some("/v1/chat/completions".into()),
            reason: "no_upstream_available".into(),
            detail: None,
            http_status: 503,
            count: 1,
            sampled: false,
        });
    }
    assert_eq!(state.pending_rejections().len(), 100);
    let sent = state.pending_rejections();
    state.acknowledge_rejections(&sent[..40]);
    assert_eq!(state.pending_rejections().len(), 60);
}

#[test]
fn assemble_dual_writes_latency_scopes() {
    let event = assemble(&facts(), "instance");
    assert_eq!(event.attempt_ttfb_ms, Some(12));
    assert_eq!(event.attempt_ttfb_ms, event.upstream_ttfb_ms);
    assert_eq!(event.attempt_duration_ms, Some(34));
    assert_eq!(event.attempt_duration_ms, event.upstream_duration_ms);
    let value = serde_json::to_value(&event).unwrap();
    for key in [
        "attempt_ttfb_ms",
        "attempt_duration_ms",
        "upstream_ttfb_ms",
        "upstream_duration_ms",
    ] {
        assert!(value.get(key).is_some(), "missing {key}");
    }

    let mut nonstream = facts();
    nonstream.stream = false;
    let event = assemble(&nonstream, "instance");
    assert_eq!(event.ttft_ms, None);
    assert_eq!(event.attempt_ttfb_ms, Some(12));

    let mut without_first_byte = facts();
    without_first_byte.attempt_ttfb = None;
    without_first_byte.outcome = Outcome::UpstreamError;
    let event = assemble(&without_first_byte, "instance");
    assert_eq!(event.attempt_ttfb_ms, None);
    assert_eq!(event.upstream_ttfb_ms, None);
    assert_eq!(event.attempt_duration_ms, Some(34));
    assert_eq!(event.upstream_duration_ms, Some(34));
}

#[test]
fn assemble_omits_affinity_when_no_attempt_was_made() {
    let mut facts = facts();
    facts.attempts = 0;
    facts.outcome = Outcome::LocalError;
    facts.affinity_generation = Some(3);
    facts.affinity_source = Some(token_ne_core::affinity::Source::Disabled);
    facts.affinity_upstream_id = Some("00000000-0000-0000-0000-0000000000a1".into());

    let event = assemble(&facts, "instance");
    assert_eq!(event.attempt_count, 0);
    assert_eq!(event.affinity_epoch, None);
    assert_eq!(event.affinity_generation, None);
    assert_eq!(event.affinity_source.as_deref(), Some("disabled"));
    assert_eq!(event.affinity_upstream_id, None);

    facts.affinity_epoch = Some(7);
    facts.affinity_source = Some(token_ne_core::affinity::Source::Exact);
    let event = assemble(&facts, "instance");
    assert_eq!(event.affinity_epoch, None);
    assert_eq!(event.affinity_source.as_deref(), Some("exact"));
    assert_eq!(event.affinity_generation, None);
    assert_eq!(event.affinity_upstream_id, None);
}

#[test]
fn assemble_bounds_and_emits_upstream_error_detail() {
    let mut facts = facts();
    facts.outcome = Outcome::UpstreamError;
    facts.upstream_error_code = Some("c".repeat(200));
    facts.upstream_error_type = Some("t".repeat(200));
    facts.upstream_error_message = Some("m".repeat(1200));

    let event = assemble(&facts, "instance");
    assert_eq!(
        event.upstream_error_code.as_ref().unwrap().chars().count(),
        128
    );
    assert_eq!(
        event.upstream_error_type.as_ref().unwrap().chars().count(),
        128
    );
    assert_eq!(
        event
            .upstream_error_message
            .as_ref()
            .unwrap()
            .chars()
            .count(),
        1024
    );

    let value = serde_json::to_value(&event).unwrap();
    assert_eq!(
        value["upstream_error_code"]
            .as_str()
            .unwrap()
            .chars()
            .count(),
        128
    );
    assert_eq!(
        value["upstream_error_type"]
            .as_str()
            .unwrap()
            .chars()
            .count(),
        128
    );
    assert_eq!(
        value["upstream_error_message"]
            .as_str()
            .unwrap()
            .chars()
            .count(),
        1024
    );
}

#[tokio::test]
async fn mock_control_plane_202_ack_503_retry_and_422_isolation() {
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    };
    use token_ne_core::{spool::Spool, usage_client::UsageClient};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let seen = calls.clone();
    let keys = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let seen_keys = keys.clone();
    let server = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let seen = seen.clone();
            let keys = seen_keys.clone();
            tokio::spawn(async move {
                let mut req = Vec::new();
                let mut buf = [0u8; 4096];
                loop {
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    req.extend_from_slice(&buf[..n]);
                    if req.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                let headers = String::from_utf8_lossy(&req);
                if let Some(line) = headers
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("idempotency-key:"))
                {
                    keys.lock()
                        .unwrap()
                        .push(line.split_once(':').unwrap().1.trim().into());
                }
                let n = seen.fetch_add(1, Ordering::SeqCst);
                let (status, body) = match n {
                    0 => ("503 Service Unavailable", r#"{}"#),
                    1 => (
                        "422 Unprocessable Entity",
                        r#"{"error":{"code":"validation_failed","details":[{"path":"events[0].request_id","reason":"invalid usage event"}],"message":"invalid usage event"}}"#,
                    ),
                    _ => ("202 Accepted", r#"{"accepted":1,"duplicates":0}"#),
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
            });
        }
    });
    let dir = tempfile::tempdir().unwrap();
    let spool = Arc::new(Spool::open(dir.path(), 1024 * 1024, 2048).unwrap());
    let mut first = event();
    first.event_id = uuid::Uuid::now_v7().to_string();
    let mut second = event();
    second.event_id = uuid::Uuid::now_v7().to_string();
    spool.append(first).unwrap();
    spool.append(second).unwrap();
    let client = UsageClient::new(
        &format!("http://{addr}"),
        "token".into(),
        "0193f0c2-7b1a-7c3e-9f00-000000000002".into(),
        spool.clone(),
        Arc::new(Mutex::new(Vec::new())),
    )
    .unwrap();
    assert!(!client.send_pending().await.unwrap());
    assert_eq!(spool.unacked().unwrap(), 2);
    drop(client);
    drop(spool);
    let spool = Arc::new(Spool::open(dir.path(), 1024 * 1024, 2048).unwrap());
    let client = UsageClient::new(
        &format!("http://{addr}"),
        "token".into(),
        "0193f0c2-7b1a-7c3e-9f00-000000000002".into(),
        spool.clone(),
        Arc::new(Mutex::new(Vec::new())),
    )
    .unwrap();
    assert!(client.send_pending().await.unwrap());
    assert_eq!(spool.unacked().unwrap(), 0);
    assert!(!client.send_pending().await.unwrap());
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    let keys = keys.lock().unwrap();
    assert_eq!(keys[0], keys[1]);
    assert_ne!(keys[1], keys[2]);
    server.abort();
}

#[test]
fn usage_event_serializes_prompt_cache_key_only_when_present() {
    let mut event = event();
    event.prompt_cache_key = Some("conv-42".into());
    let value = serde_json::to_value(&event).unwrap();
    assert_eq!(value["prompt_cache_key"], serde_json::json!("conv-42"));

    event.prompt_cache_key = None;
    let value = serde_json::to_value(&event).unwrap();
    assert!(value.get("prompt_cache_key").is_none());
}

#[test]
fn observer_records_usage_before_any_config_is_applied() {
    let dir = tempfile::tempdir().unwrap();
    let spool = Arc::new(Spool::open_default(dir.path()).unwrap());
    let state = CoreState::new(
        "0193f0c2-7b1a-7c3e-9f00-000000000002".into(),
        StateOptions::default(),
    );
    state.attach_spool(spool.clone());
    assert!(state.spool_attached());
    state.count_request("/v1/chat/completions");
    assert_eq!(state.status()["requests_total"].as_u64(), Some(1));
    assert_eq!(state.status()["spool"]["attached"], true);
    assert!(token_ne_core::telemetry::metrics(&state).contains("token_ne_core_spool_attached 1"));

    let observer = usage_client::observer(state.instance_id.clone(), spool.clone());
    observer(&facts());
    assert_eq!(spool.unacked().unwrap(), 1);
}

#[test]
fn spool_append_failure_counts_a_dropped_event() {
    let dir = tempfile::tempdir().unwrap();
    // One byte of budget makes every event exceed the spool.
    let spool = Arc::new(Spool::open_with_limits(dir.path(), 1, 1, 24, 0).unwrap());
    let state = CoreState::new(
        "0193f0c2-7b1a-7c3e-9f00-000000000002".into(),
        StateOptions::default(),
    );
    state.attach_spool(spool.clone());
    let observer = usage_client::observer(state.instance_id.clone(), spool.clone());
    observer(&facts());
    assert_eq!(spool.stats().unwrap().dropped_total, 1);
}

#[test]
fn assemble_records_rewrite_rule_code() {
    let mut facts = facts();
    facts.outcome = Outcome::UpstreamError;
    facts.status = Some(503);
    facts.status_rewritten_from = Some(429);
    facts.rewritten_code = Some("r".repeat(200));

    let event = assemble(&facts, "instance");
    assert_eq!(event.status_rewritten_from, Some(429));
    assert_eq!(event.rewritten_code.as_ref().unwrap().chars().count(), 128);
}

#[test]
fn assemble_omits_rewrite_code_without_a_rewrite() {
    let mut facts = facts();
    facts.status = Some(200);
    let event = assemble(&facts, "instance");
    assert_eq!(event.rewritten_code, None);
}

#[test]
fn assemble_records_reasoning_effort() {
    let mut facts = facts();
    facts.reasoning_effort = Some("h".repeat(120));
    let event = assemble(&facts, "instance");
    assert_eq!(event.reasoning_effort.as_ref().unwrap().chars().count(), 64);
}

#[test]
fn assemble_omits_reasoning_effort_when_absent() {
    let event = assemble(&facts(), "instance");
    assert_eq!(event.reasoning_effort, None);
}

#[test]
fn assemble_bounds_route_trace_models() {
    let mut f = facts();
    f.route_trace = Some(RouteSnapshot {
        requested_model: "r".repeat(300),
        resolved_model: "s".repeat(300),
        resolution: None,
        affinity: None,
        candidates: Vec::new(),
        excluded: Vec::new(),
        truncated: false,
    });
    let event = assemble(&f, "instance");
    let trace = event.route_trace.expect("route trace");
    assert_eq!(trace.requested_model.chars().count(), 256);
    assert_eq!(trace.resolved_model.chars().count(), 256);
    assert!(trace.truncated);
}
