use axum::{
    Router,
    body::{Body, to_bytes},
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
    compression::{ContentEncoding, encode_bytes},
    config::{Config, RequestCompressionLevel, ValidationOptions},
    server::{ServerState, router as core_router},
    state::{ConfigSource, CoreState, SignatureMode, StateOptions},
};
use tower::ServiceExt;

const INSTANCE: &str = "0193f0c2-7b1a-7c3e-9f00-000000000002";

fn configured_with(
    base_url: String,
    protocol: Option<&str>,
    extra: impl FnOnce(&mut Value),
) -> Arc<CoreState> {
    let validation = ValidationOptions {
        allow_insecure_upstreams: true,
    };
    let mut config: Value =
        serde_json::from_slice(include_bytes!("../../docs/fixtures/config.v1.json")).unwrap();
    config["downstream_keys"][0]["sha256"] = hex::encode(Sha256::digest(b"test-key")).into();
    config["features"]["protocol_conversion"] = true.into();
    config["upstreams"][0]["base_url"] = base_url.into();
    if let Some(protocol) = protocol {
        config["upstreams"][0]["wire_protocol"] = protocol.into();
    }
    extra(&mut config);
    let state = CoreState::new(
        INSTANCE.into(),
        StateOptions {
            validation,
            signature_mode: SignatureMode::Warn,
            ..StateOptions::default()
        },
    );
    let config = Config::parse(
        &serde_json::to_vec(&config).unwrap(),
        INSTANCE,
        &ValidationOptions {
            allow_insecure_upstreams: true,
        },
    )
    .unwrap();
    state
        .apply(
            &serde_json::to_vec(&config).unwrap(),
            ConfigSource::ControlPlane,
            None,
        )
        .unwrap();
    state
}

fn configured(base_url: String, protocol: &str) -> Arc<CoreState> {
    configured_with(base_url, Some(protocol), |_| {})
}

async fn upstream(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{address}")
}

fn downstream(path: &str, body: Value) -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri(path)
        .header("authorization", "Bearer test-key")
        .header("content-type", "application/json")
        .body(Body::from(serde_json::to_vec(&body).unwrap()))
        .unwrap()
}

#[tokio::test]
async fn responses_request_converts_to_chat_and_back() {
    let seen = Arc::new(Mutex::new(None::<Value>));
    let capture = seen.clone();
    let target = upstream(
        Router::new().route(
            "/v1/chat/completions",
            post(move |request: Request<Body>| {
                let capture = capture.clone();
                async move {
                    let bytes = to_bytes(request.into_body(), 1 << 20).await.unwrap();
                    *capture.lock().unwrap() = Some(serde_json::from_slice(&bytes).unwrap());
                    (
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, "application/json")],
                        r#"{"id":"chatcmpl-1","object":"chat.completion","created":1,"model":"gpt-5","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}"#,
                    )
                        .into_response()
                }
            }),
        ),
    )
    .await;
    let body = json!({
        "model": "gpt-5",
        "stream": false,
        "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]},
            {"type": "function_call", "call_id": "call_1", "name": "read", "arguments": "{}"},
            {"type": "function_call_output", "call_id": "call_1", "output": [
                {"type": "input_text", "text": "see image"},
                {"type": "input_image", "image_url": "data:image/png;base64,AAAA"}
            ]}
        ]
    });
    let response = core_router(ServerState::new(
        configured(target, "openai_chat_completions"),
        "control".into(),
    ))
    .oneshot(downstream("/v1/responses", body))
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()["x-token-ne-converter"],
        "openai_responses_to_chat"
    );
    let captured = seen.lock().unwrap().clone().unwrap();
    let messages = captured["messages"].as_array().unwrap();
    let tool = messages
        .iter()
        .find(|message| message["role"] == "tool")
        .unwrap();
    assert_eq!(tool["content"], "see image");
    let hoisted = messages
        .iter()
        .find(|message| {
            message["role"] == "user"
                && message["content"]
                    .as_array()
                    .is_some_and(|parts| parts.iter().any(|part| part["type"] == "image_url"))
        })
        .unwrap();
    assert_eq!(hoisted["content"][1]["type"], "image_url");
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap()).unwrap();
    assert_eq!(body["object"], "response");
    assert_eq!(body["output"][0]["type"], "message");
    assert_eq!(body["output"][0]["content"][0]["text"], "ok");
    assert_eq!(body["usage"]["input_tokens"], 10);
}

#[tokio::test]
async fn protocol_matched_candidate_wins_even_with_lower_uuid() {
    let called = Arc::new(AtomicUsize::new(0));
    let counter = called.clone();
    let native = upstream(
        Router::new().route(
            "/v1/responses",
            post(move || {
                counter.fetch_add(1, Ordering::SeqCst);
                async {
                    (
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, "application/json")],
                        r#"{"id":"resp_native","object":"response","created_at":1,"status":"completed","model":"gpt-5","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"native"}]}],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}"#,
                    )
                }
            }),
        ),
    )
    .await;
    let state = configured_with(native, None, |config| {
        let mut chat = config["upstreams"][0].clone();
        chat["id"] = "0193f0c2-7b1a-7c3e-9f00-000000000001".into();
        chat["name"] = "chat-only".into();
        chat["base_url"] = "http://127.0.0.1:9".into();
        chat["wire_protocol"] = "openai_chat_completions".into();
        config["upstreams"].as_array_mut().unwrap().push(chat);
        let mut binding = config["upstream_models"][0].clone();
        binding["upstream_id"] = "0193f0c2-7b1a-7c3e-9f00-000000000001".into();
        binding["upstream_model_id"] = "gpt-5-chat".into();
        config["upstream_models"]
            .as_array_mut()
            .unwrap()
            .push(binding);
    });
    let response = core_router(ServerState::new(state, "control".into()))
        .oneshot(downstream(
            "/v1/responses",
            json!({"model":"gpt-5","input":"hi"}),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(!response.headers().contains_key("x-token-ne-converter"));
    assert_eq!(called.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn embedding_endpoint_rejects_fixed_chat_upstream() {
    let target = upstream(Router::new()).await;
    let response = core_router(ServerState::new(
        configured(target, "openai_chat_completions"),
        "control".into(),
    ))
    .oneshot(downstream(
        "/v1/embeddings",
        json!({"model":"text-embedding-3-small","input":"x"}),
    ))
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(body["error"]["code"], "no_compatible_upstream");
}

#[test]
fn captured_responses_fixture_hoists_every_tool_image() {
    let body: Value = serde_json::from_slice(include_bytes!(
        "fixtures/conversion/responses-tool-images.json"
    ))
    .unwrap();
    let out = token_ne_core::proxy::conversion::request(
        &body,
        token_ne_core::proxy::conversion::Direction::ResponsesToChat,
    )
    .unwrap();
    let messages = out["messages"].as_array().unwrap();
    let hoisted = messages
        .iter()
        .filter(|message| {
            message["role"] == "user"
                && message["content"]
                    .as_array()
                    .is_some_and(|parts| parts.iter().any(|part| part["type"] == "image_url"))
        })
        .count();
    assert_eq!(hoisted, 5);
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["role"] == "tool")
            .count(),
        5
    );
}

#[tokio::test]
async fn stateful_responses_fields_reject_before_upstream() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            async { StatusCode::OK }
        }),
    ))
    .await;
    let response = core_router(ServerState::new(
        configured(target, "openai_chat_completions"),
        "control".into(),
    ))
    .oneshot(downstream(
        "/v1/responses",
        json!({"model":"gpt-5","input":"hi","previous_response_id":"resp_1"}),
    ))
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(body["error"]["code"], "conversion_unsupported");
    assert_eq!(body["error"]["param"], "previous_response_id");
}

#[tokio::test]
async fn chat_upstream_sse_becomes_responses_events() {
    let sse = concat!(
        "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"gpt-5\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"he\"},\"finish_reason\":null}]}\n\n",
        "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"gpt-5\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"llo\"},\"finish_reason\":null}]}\n\n",
        "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"gpt-5\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":2,\"total_tokens\":12}}\n\n",
        "data: [DONE]\n\n"
    );
    let target = upstream(Router::new().route(
        "/v1/chat/completions",
        post(move || async move {
            (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "text/event-stream")],
                sse,
            )
        }),
    ))
    .await;
    let response = core_router(ServerState::new(
        configured(target, "openai_chat_completions"),
        "control".into(),
    ))
    .oneshot(downstream(
        "/v1/responses",
        json!({"model":"gpt-5","stream":true,"input":"hi"}),
    ))
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["content-type"], "text/event-stream");
    let text = String::from_utf8(
        to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert!(text.contains("response.created"));
    assert!(text.contains("response.output_text.delta"));
    assert!(text.contains("response.completed"));
    assert!(text.contains("\"input_tokens\":10"));
    assert!(text.contains("sequence_number"));
}

#[tokio::test]
async fn responses_upstream_serves_chat_downstream() {
    let target = upstream(
        Router::new().route(
            "/v1/responses",
            post(move || async move {
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "application/json")],
                    r#"{"id":"resp_1","object":"response","created_at":1,"status":"completed","model":"gpt-5","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}],"usage":{"input_tokens":10,"output_tokens":2,"total_tokens":12}}"#,
                )
            }),
        ),
    )
    .await;
    let response = core_router(ServerState::new(
        configured(target, "openai_responses"),
        "control".into(),
    ))
    .oneshot(downstream(
        "/v1/chat/completions",
        json!({"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}),
    ))
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()["x-token-ne-converter"],
        "openai_chat_to_responses"
    );
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1 << 20).await.unwrap()).unwrap();
    assert_eq!(body["object"], "chat.completion");
    assert_eq!(body["choices"][0]["message"]["content"], "ok");
    assert_eq!(body["usage"]["prompt_tokens"], 10);
}

#[tokio::test]
async fn compressed_responses_upstream_is_converted_to_chat_identity() {
    let payload = r#"{"id":"resp_1","object":"response","created_at":1,"status":"completed","model":"gpt-5","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}],"usage":{"input_tokens":10,"output_tokens":2,"total_tokens":12}}"#;
    let encoded = encode_bytes(
        payload.as_bytes(),
        ContentEncoding::Gzip,
        RequestCompressionLevel::Fast,
    )
    .unwrap();
    let target = upstream(Router::new().route(
        "/v1/responses",
        post(move || {
            let encoded = encoded.clone();
            async move {
                (
                    StatusCode::OK,
                    [
                        (header::CONTENT_TYPE, "application/json"),
                        (header::CONTENT_ENCODING, "gzip"),
                    ],
                    encoded,
                )
            }
        }),
    ))
    .await;
    let response = core_router(ServerState::new(
        configured(target, "openai_responses"),
        "control".into(),
    ))
    .oneshot(downstream(
        "/v1/chat/completions",
        json!({"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}),
    ))
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(!response.headers().contains_key(header::CONTENT_ENCODING));
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(body["choices"][0]["message"]["content"], "ok");
}
