use crate::{
    affinity,
    compression::{ContentEncoding, decode_bytes, parse_content_encoding},
    proxy::{
        body::{BodyError, MultipartBody, ProxyBody, RequestBody, read_raw},
        commit::ForwardingObserver,
        retry::{self, ForwardRequest},
        routing,
    },
    state::{AppliedConfig, ConfigSource, CoreState, SignatureState},
    telemetry,
};
use axum::{
    Json, Router,
    body::Body,
    extract::{Path, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use futures_util::StreamExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    sync::{Arc, atomic::Ordering},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::time::Instant;
use uuid::Uuid;

#[derive(Clone)]
struct Authenticated {
    snapshot: Arc<AppliedConfig>,
    key_index: usize,
    started: Instant,
}
#[derive(Clone)]
pub struct ServerState {
    pub core: Arc<CoreState>,
    control_token: String,
    forwarding_observer: Option<ForwardingObserver>,
    pub(crate) affinity: Option<Arc<affinity::AffinityRuntime>>,
}
impl ServerState {
    pub fn new(core: Arc<CoreState>, control_token: String) -> Self {
        Self {
            core,
            control_token,
            forwarding_observer: None,
            affinity: None,
        }
    }

    pub fn with_forwarding_observer(mut self, observer: ForwardingObserver) -> Self {
        self.forwarding_observer = Some(observer);
        self
    }

    pub fn with_affinity(mut self, affinity: Arc<affinity::AffinityRuntime>) -> Self {
        self.affinity = Some(affinity);
        self
    }
}
pub fn router(state: ServerState) -> Router {
    let downstream = Router::new()
        .route("/v1/chat/completions", post(inference))
        .route("/v1/responses", post(inference))
        .route("/v1/embeddings", post(inference))
        .route("/v1/images/generations", post(image))
        .route("/v1/images/edits", post(image))
        .route("/v1/images/variations", post(image_variations))
        .route("/v1/models", get(models))
        .route("/v1/models/{model}", get(model))
        .route_layer(middleware::from_fn_with_state(state.clone(), authenticate));
    let internal = Router::new()
        .route(
            "/internal/v1/meta",
            get(|| async { Json(telemetry::meta()) }),
        )
        .route("/internal/v1/config", put(apply_config))
        .route("/internal/v1/status", get(status))
        .route("/internal/v1/live", get(live))
        .route("/internal/v1/affinity/invalidate", put(invalidate_affinity))
        .route_layer(middleware::from_fn_with_state(state.clone(), control_auth));
    let public = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/readyz", get(ready))
        // 核心 /metrics 只发布在独立内部端口，不能随数据面端口暴露。
        .merge(downstream)
        .fallback(unknown_endpoint)
        .method_not_allowed_fallback(unknown_endpoint)
        .layer(middleware::from_fn(cors));
    public
        .merge(internal)
        .layer(middleware::from_fn(request_id))
        .with_state(state)
}
pub fn metrics_router(state: ServerState) -> Router {
    Router::new()
        .route("/metrics", get(metrics))
        .with_state(state)
}
async fn request_id(mut req: Request, next: Next) -> Response {
    let id = req
        .headers()
        .get("x-request-id")
        .filter(|h| {
            h.to_str().is_ok_and(|s| {
                !s.is_empty()
                    && s.len() <= 128
                    && s.bytes().all(|b| b.is_ascii_graphic() || b == b' ')
            })
        })
        .cloned()
        .unwrap_or_else(|| Uuid::now_v7().to_string().parse().expect("UUID header"));
    req.headers_mut().insert("x-request-id", id.clone());
    let mut response = next.run(req).await;
    response.headers_mut().insert("x-request-id", id);
    response
}

/// Browser BYOK clients call `/v1/*` from arbitrary origins. Downstream auth is
/// bearer-only, so a wildcard origin cannot expose a cookie session. Preflight
/// runs before `authenticate`; every other response, including 401/429 errors,
/// gets the CORS header so the browser can read the error.
async fn cors(req: Request, next: Next) -> Response {
    let path = req.uri().path();
    if path != "/v1" && !path.starts_with("/v1/") {
        return next.run(req).await;
    }
    if !req.headers().contains_key(header::ORIGIN) {
        return next.run(req).await;
    }
    let requested = req
        .headers()
        .get(header::ACCESS_CONTROL_REQUEST_HEADERS)
        .cloned();
    let preflight = req.method() == Method::OPTIONS
        && req
            .headers()
            .contains_key(header::ACCESS_CONTROL_REQUEST_METHOD);
    if preflight {
        let mut response = StatusCode::NO_CONTENT.into_response();
        apply_cors(response.headers_mut(), requested.as_ref(), true);
        return response;
    }
    let mut response = next.run(req).await;
    apply_cors(response.headers_mut(), requested.as_ref(), false);
    response
}

fn apply_cors(headers: &mut HeaderMap, requested: Option<&HeaderValue>, preflight: bool) {
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(
            "x-request-id, retry-after, x-token-ne-attempts, x-token-ne-upstream, x-token-ne-upstream-status, x-token-ne-retryable, x-token-ne-converter",
        ),
    );
    if !preflight {
        return;
    }
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        requested
            .cloned()
            .unwrap_or_else(|| HeaderValue::from_static("authorization, content-type")),
    );
    headers.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("600"),
    );
    headers.insert(
        header::VARY,
        HeaderValue::from_static("Access-Control-Request-Headers"),
    );
}
fn bearer(req: &Request) -> Option<&str> {
    let mut values = req.headers().get_all(header::AUTHORIZATION).iter();
    let first = values.next()?.to_str().ok()?;
    if values.next().is_some() {
        return None;
    }
    let (scheme, token) = first.split_once(' ')?;
    (scheme.eq_ignore_ascii_case("bearer")
        && !token.is_empty()
        && !token.bytes().any(|b| b.is_ascii_whitespace()))
    .then_some(token)
}
async fn authenticate(State(state): State<ServerState>, mut req: Request, next: Next) -> Response {
    let started = Instant::now();
    let Some(snapshot) = state.core.snapshot() else {
        return api_error(StatusCode::UNAUTHORIZED, "invalid_api_key");
    };
    let Some(key) = bearer(&req).and_then(|token| state.core.authenticate(&snapshot.config, token))
    else {
        return api_error(StatusCode::UNAUTHORIZED, "invalid_api_key");
    };
    if state.core.draining.load(Ordering::Acquire) {
        return api_error(StatusCode::SERVICE_UNAVAILABLE, "upstream_unavailable");
    }
    let key_index = snapshot
        .config
        .downstream_keys
        .iter()
        .position(|k| k.id == key.id)
        .expect("authenticated key exists");
    let Some(guard) = state.core.acquire(
        &key.id,
        snapshot.config.limits.max_inflight,
        key.max_inflight
            .min(snapshot.config.limits.per_key_max_inflight),
    ) else {
        return api_error(StatusCode::TOO_MANY_REQUESTS, "rate_limit_exceeded");
    };
    req.extensions_mut().insert(Authenticated {
        snapshot,
        key_index,
        started,
    });
    state.core.count_request(req.uri().path());
    let response = next.run(req).await;
    let (parts, body) = response.into_parts();
    let stream = body.into_data_stream().map(move |chunk| {
        let _ = &guard;
        chunk
    });
    Response::from_parts(parts, Body::from_stream(stream))
}
async fn control_auth(State(state): State<ServerState>, req: Request, next: Next) -> Response {
    let actual = bearer(&req).map(|s| Sha256::digest(s.as_bytes()));
    let expected = Sha256::digest(state.control_token.as_bytes());
    if state.control_token.is_empty() || !actual.is_some_and(|a| bool::from(a.ct_eq(&expected))) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":{"code":"unauthorized","message":"unauthorized"}})),
        )
            .into_response();
    }
    next.run(req).await
}
async fn ready(State(s): State<ServerState>) -> Response {
    if s.core.ready() {
        (StatusCode::OK, "ok").into_response()
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, "not_ready").into_response()
    }
}
async fn metrics(State(s): State<ServerState>) -> impl IntoResponse {
    let mut body = telemetry::metrics(&s.core);
    if let Some(affinity) = &s.affinity {
        body.push_str(&affinity.metrics());
    }
    ([(header::CONTENT_TYPE, "text/plain; version=0.0.4")], body)
}
async fn status(State(s): State<ServerState>) -> Json<Value> {
    Json(s.core.status())
}
async fn live(State(s): State<ServerState>) -> Json<crate::live::LiveSnapshot> {
    Json(s.core.live_snapshot())
}
const MAX_CONFIG_BODY: usize = 8 << 20;

fn canonical_uuid_v7(value: &str) -> bool {
    match uuid::Uuid::parse_str(value) {
        Ok(parsed) => {
            parsed.get_version_num() == 7
                && parsed.get_variant() == uuid::Variant::RFC4122
                && parsed.to_string() == value
        }
        Err(_) => false,
    }
}

fn control_json_error(
    request_id: &str,
    status: StatusCode,
    code: &str,
    message: &str,
    details: Vec<Value>,
) -> Response {
    (
        status,
      		Json(json!({"protocol_version":1,"error":{"code":code,"message":message,"request_id":request_id,"retryable":false,"details":details}})),
    )
        .into_response()
}

/// Maps the shared configuration error to the protocol envelope. Semantic
/// failures keep the exact field path the publisher used, so both sides point
/// at the same array element and field.
fn config_error_response(error: crate::config::ConfigError, request_id: &str) -> Response {
    match error.0.as_str() {
        "json" => control_json_error(
            request_id,
            StatusCode::BAD_REQUEST,
            "malformed_request",
            "configuration is not a valid object",
            Vec::new(),
        ),
        "instance_id" => control_json_error(
            request_id,
            StatusCode::BAD_REQUEST,
            "malformed_request",
            "configuration instance does not match this core",
            vec![json!({"path":"instance_id","reason":"must match the target core"})],
        ),
        "override_active" => control_json_error(
            request_id,
            StatusCode::CONFLICT,
            "override_active",
            "manual configuration override is active",
            Vec::new(),
        ),
        "stale_revision" => control_json_error(
            request_id,
            StatusCode::CONFLICT,
            "stale_revision",
            "configuration revision is stale",
            Vec::new(),
        ),
        "signature" => control_json_error(
            request_id,
            StatusCode::UNPROCESSABLE_ENTITY,
            "validation_failed",
            "configuration signature is missing or invalid",
            vec![json!({"path":"signature","reason":"signature verification failed"})],
        ),
        path => control_json_error(
            request_id,
            StatusCode::UNPROCESSABLE_ENTITY,
            "validation_failed",
            "configuration validation failed",
            vec![json!({"path":path,"reason":"invalid configuration field"})],
        ),
    }
}

/// Manual repair on the control plane bumps an epoch; older cores drop their
/// cached bindings before serving the next request. `clear_all` is the fast
/// path for a reset; otherwise only the listed keys are dropped.
async fn invalidate_affinity(State(state): State<ServerState>, req: Request) -> Response {
    let request_id = req
        .headers()
        .get("x-token-ne-request-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    if !canonical_uuid_v7(&request_id) {
        return control_json_error(
            &request_id,
            StatusCode::BAD_REQUEST,
            "malformed_request",
            "request ID must be a UUIDv7",
            Vec::new(),
        );
    }
    if req
        .headers()
        .get("x-token-ne-protocol-version")
        .and_then(|v| v.to_str().ok())
        != Some("1")
    {
        return control_json_error(
            &request_id,
            StatusCode::CONFLICT,
            "incompatible_version",
            "protocol version must be 1",
            Vec::new(),
        );
    }
    let body = match axum::body::to_bytes(req.into_body(), 64 << 10).await {
        Ok(body) => body,
        Err(_) => {
            return control_json_error(
                &request_id,
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                "invalidation body exceeds 64 KiB",
                Vec::new(),
            );
        }
    };
    let value: Value = match serde_json::from_slice::<Value>(&body) {
        Ok(value) if value.is_object() => value,
        _ => {
            return control_json_error(
                &request_id,
                StatusCode::BAD_REQUEST,
                "malformed_request",
                "invalidation body must be a JSON object",
                Vec::new(),
            );
        }
    };
    let Some(manual_epoch) = value.get("manual_epoch").and_then(Value::as_u64) else {
        return control_json_error(
            &request_id,
            StatusCode::BAD_REQUEST,
            "malformed_request",
            "manual_epoch must be a non-negative integer",
            Vec::new(),
        );
    };
    let clear_all = value
        .get("clear_all")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut keys = Vec::new();
    if let Some(items) = value.get("keys").and_then(Value::as_array) {
        for item in items {
            let Some(downstream) = item.get("downstream_key_id").and_then(Value::as_str) else {
                return control_json_error(
                    &request_id,
                    StatusCode::BAD_REQUEST,
                    "malformed_request",
                    "keys[].downstream_key_id must be a string",
                    Vec::new(),
                );
            };
            let Some(prompt) = item.get("prompt_cache_key").and_then(Value::as_str) else {
                return control_json_error(
                    &request_id,
                    StatusCode::BAD_REQUEST,
                    "malformed_request",
                    "keys[].prompt_cache_key must be a string",
                    Vec::new(),
                );
            };
            keys.push((downstream.to_owned(), prompt.to_owned()));
        }
    }
    if !clear_all && keys.is_empty() {
        return control_json_error(
            &request_id,
            StatusCode::BAD_REQUEST,
            "malformed_request",
            "clear_all or at least one key is required",
            Vec::new(),
        );
    }
    if let Some(runtime) = &state.affinity {
        runtime.invalidate(manual_epoch, clear_all, &keys);
    }
    StatusCode::NO_CONTENT.into_response()
}
/// `PUT /internal/v1/config` applies a pushed snapshot atomically. The pull
/// path shares the same parser, so a snapshot accepted here and one accepted
/// there have identical semantics.
async fn apply_config(State(state): State<ServerState>, req: Request) -> Response {
    let request_id = req
        .headers()
        .get("x-token-ne-request-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    if !canonical_uuid_v7(&request_id) {
        return control_json_error(
            &request_id,
            StatusCode::BAD_REQUEST,
            "malformed_request",
            "request ID must be a UUIDv7",
            Vec::new(),
        );
    }
    if req
        .headers()
        .get("x-token-ne-protocol-version")
        .and_then(|v| v.to_str().ok())
        != Some("1")
    {
        return control_json_error(
            &request_id,
            StatusCode::CONFLICT,
            "incompatible_version",
            "protocol version must be 1",
            Vec::new(),
        );
    }
    let content_type = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if !content_type
        .split(';')
        .next()
        .is_some_and(|m| m.trim().eq_ignore_ascii_case("application/json"))
    {
        return control_json_error(
            &request_id,
            StatusCode::BAD_REQUEST,
            "malformed_request",
            "Content-Type must be application/json",
            Vec::new(),
        );
    }
    let header_instance = req
        .headers()
        .get("x-token-ne-instance-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let header_revision = req
        .headers()
        .get("x-token-ne-config-revision")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    let signature = req
        .headers()
        .get("x-token-ne-config-signature")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    if req
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        .is_some_and(|length| length > MAX_CONFIG_BODY as u64)
    {
        return control_json_error(
            &request_id,
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "configuration body exceeds 8 MiB",
            Vec::new(),
        );
    }
    let body = match axum::body::to_bytes(req.into_body(), MAX_CONFIG_BODY).await {
        Ok(body) => body,
        Err(_) => {
            return control_json_error(
                &request_id,
                StatusCode::BAD_REQUEST,
                "malformed_request",
                "configuration body could not be read",
                Vec::new(),
            );
        }
    };
    let value = match serde_json::from_slice::<Value>(&body) {
        Ok(value) if value.is_object() => value,
        _ => {
            return control_json_error(
                &request_id,
                StatusCode::BAD_REQUEST,
                "malformed_request",
                "configuration must be a JSON object",
                Vec::new(),
            );
        }
    };
    let body_instance = value.get("instance_id").and_then(Value::as_str);
    let body_revision = value.get("revision").and_then(Value::as_u64);
    let (Some(body_instance), Some(body_revision)) = (body_instance, body_revision) else {
        return control_json_error(
            &request_id,
            StatusCode::BAD_REQUEST,
            "malformed_request",
            "configuration envelope is incomplete",
            Vec::new(),
        );
    };
    if header_instance.as_deref() != Some(body_instance) {
        return control_json_error(
            &request_id,
            StatusCode::BAD_REQUEST,
            "malformed_request",
            "configuration envelope headers do not match the body",
            vec![json!({"path":"instance_id","reason":"header and body must match"})],
        );
    }
    if header_revision != Some(body_revision) {
        return control_json_error(
            &request_id,
            StatusCode::BAD_REQUEST,
            "malformed_request",
            "configuration envelope headers do not match the body",
            vec![
                json!({"path":"x-token-ne-config-revision","reason":"header and body must match"}),
            ],
        );
    }
    if value.get("protocol_version").and_then(Value::as_u64) != Some(1)
        || !matches!(
            value.get("config_schema_version").and_then(Value::as_u64),
            Some(2..=4)
        )
    {
        return control_json_error(
            &request_id,
            StatusCode::CONFLICT,
            "incompatible_version",
            "configuration protocol or schema is incompatible",
            Vec::new(),
        );
    }
    match state
        .core
        .apply(&body, ConfigSource::ControlPlane, signature.as_deref())
    {
        Ok(applied) => {
            // apply() verifies this body before the idempotent-return branch, so
            // the stored state already describes the bytes in this ack.
            let signature_state = match applied.signature_state {
                SignatureState::Valid => "valid",
                SignatureState::Invalid => "invalid",
                SignatureState::Missing => "missing",
                SignatureState::Off => "off",
            };
            Json(json!({
                "protocol_version": 1,
                "instance_id": applied.config.instance_id,
                "applied_revision": applied.config.revision,
                "config_schema_version": applied.config.config_schema_version,
                "signature_state": signature_state,
            }))
            .into_response()
        }
        Err(error) => config_error_response(error, &request_id),
    }
}
fn catalog(m: &crate::config::Model) -> Value {
    json!({"id":m.model_id,"object":"model","created":m.created_at.unwrap_or(0),"owned_by":"token-ne","shutdown_date":m.shutdown_date})
}
async fn models(req: Request) -> Response {
    let auth = req
        .extensions()
        .get::<Authenticated>()
        .expect("auth middleware");
    Json(json!({"object":"list","data":routing::visible_models(&auth.snapshot.config,&auth.snapshot.config.downstream_keys[auth.key_index]).into_iter().map(catalog).collect::<Vec<_>>()})).into_response()
}
async fn model(Path(id): Path<String>, req: Request) -> Response {
    let auth = req
        .extensions()
        .get::<Authenticated>()
        .expect("auth middleware");
    routing::visible_models(
        &auth.snapshot.config,
        &auth.snapshot.config.downstream_keys[auth.key_index],
    )
    .into_iter()
    .find(|m| m.model_id == id)
    .map(|m| Json(catalog(m)).into_response())
    .unwrap_or_else(|| api_error(StatusCode::NOT_FOUND, "model_not_found"))
}

fn decode_request_body(
    raw: &axum::body::Bytes,
    headers: &axum::http::HeaderMap,
    limit: usize,
) -> Result<(axum::body::Bytes, ContentEncoding), BodyError> {
    if raw.is_empty() {
        return Ok((raw.clone(), ContentEncoding::Identity));
    }
    if headers
        .get_all(header::CONTENT_ENCODING)
        .iter()
        .any(|value| value.to_str().is_err())
    {
        return Err(BodyError::UnsupportedEncoding);
    }
    let encoding = parse_content_encoding(headers).map_err(|_| BodyError::UnsupportedEncoding)?;
    if encoding.is_identity() {
        return Ok((raw.clone(), encoding));
    }
    let decoded = decode_bytes(raw, encoding, limit).map_err(|error| match error {
        crate::compression::EncodingError::Unsupported => BodyError::UnsupportedEncoding,
        crate::compression::EncodingError::TooLarge => BodyError::TooLarge,
        crate::compression::EncodingError::Invalid => BodyError::Invalid,
    })?;
    Ok((decoded, encoding))
}

/// 读取、解压并解析推理请求体；拒绝在这里记录并直接返回下游响应。
// Rejection responses are cold: this helper runs once per inference request and
// only builds a `Response` on the rejection path, so boxing the error is not worth it.
#[allow(clippy::result_large_err)]
async fn prepare_inference_body(
    state: &ServerState,
    auth: &Authenticated,
    parts: &axum::http::request::Parts,
    body: Body,
    deadline: Instant,
) -> Result<ProxyBody, Response> {
    let config = &auth.snapshot.config;
    let enabled = match parts.uri.path() {
        "/v1/chat/completions" => config.features.chat_completions,
        "/v1/responses" => config.features.responses,
        "/v1/embeddings" => config.features.embeddings,
        _ => false,
    };
    if !enabled {
        record_rejection(
            state,
            auth,
            parts,
            "",
            "feature_disabled",
            StatusCode::BAD_REQUEST,
        );
        return Err(api_error(StatusCode::BAD_REQUEST, "invalid_request"));
    }
    if !parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| {
            s.split(';')
                .next()
                .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"))
        })
    {
        record_rejection(
            state,
            auth,
            parts,
            "",
            "invalid_request",
            StatusCode::BAD_REQUEST,
        );
        return Err(api_error(StatusCode::BAD_REQUEST, "invalid_request"));
    }
    let limit = config.limits.max_request_body_bytes as usize;
    let raw = match tokio::time::timeout_at(deadline, read_raw(body, limit)).await {
        Ok(Ok(raw)) => raw,
        Ok(Err(BodyError::TooLarge)) => {
            record_rejection(
                state,
                auth,
                parts,
                "",
                "payload_too_large",
                StatusCode::PAYLOAD_TOO_LARGE,
            );
            return Err(api_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
            ));
        }
        Ok(Err(_)) => {
            record_rejection(
                state,
                auth,
                parts,
                "",
                "invalid_request",
                StatusCode::BAD_REQUEST,
            );
            return Err(api_error(StatusCode::BAD_REQUEST, "invalid_request"));
        }
        Err(_) => {
            record_rejection(
                state,
                auth,
                parts,
                "",
                "request_timeout",
                StatusCode::SERVICE_UNAVAILABLE,
            );
            return Err(api_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "upstream_unavailable",
            ));
        }
    };
    let (decoded, encoding) = match decode_request_body(&raw, &parts.headers, limit) {
        Ok(value) => value,
        Err(BodyError::TooLarge) => {
            record_rejection(
                state,
                auth,
                parts,
                "",
                "payload_too_large",
                StatusCode::PAYLOAD_TOO_LARGE,
            );
            return Err(api_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
            ));
        }
        Err(_) => {
            record_rejection(
                state,
                auth,
                parts,
                "",
                "invalid_request",
                StatusCode::BAD_REQUEST,
            );
            return Err(api_error(StatusCode::BAD_REQUEST, "invalid_request"));
        }
    };
    let body = match RequestBody::parse(decoded) {
        Ok(body) => body,
        Err(_) => {
            record_rejection(
                state,
                auth,
                parts,
                "",
                "invalid_request",
                StatusCode::BAD_REQUEST,
            );
            return Err(api_error(StatusCode::BAD_REQUEST, "invalid_request"));
        }
    };
    Ok(ProxyBody::json(body, raw, encoding))
}

async fn inference(State(state): State<ServerState>, req: Request) -> Response {
    let auth = req
        .extensions()
        .get::<Authenticated>()
        .expect("auth middleware")
        .clone();
    let config = &auth.snapshot.config;
    let (parts, body) = req.into_parts();
    let affinity_eligible = matches!(parts.uri.path(), "/v1/chat/completions" | "/v1/responses");
    let deadline = auth.started + Duration::from_millis(config.limits.request_max_duration_ms);
    let body = match prepare_inference_body(&state, &auth, &parts, body, deadline).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    let Some(resolution) = routing::resolve(config, body.model()) else {
        record_rejection(
            &state,
            &auth,
            &parts,
            body.model(),
            "model_not_found",
            StatusCode::NOT_FOUND,
        );
        return model_not_found(&state, config);
    };
    // 权限检查接受请求名本身或解析后的全局 Model ID；只允许目标模型时别名仍按目标判断。
    if !routing::request_allowed(
        &config.downstream_keys[auth.key_index],
        body.model(),
        &resolution.model.model_id,
    ) {
        record_rejection(
            &state,
            &auth,
            &parts,
            body.model(),
            "model_not_allowed",
            StatusCode::FORBIDDEN,
        );
        return api_error(StatusCode::FORBIDDEN, "model_not_allowed");
    }
    let endpoint = routing::Endpoint::of(parts.uri.path());
    let candidates = routing::candidates_for(
        config,
        &resolution.model.model_id,
        resolution.upstream_id,
        endpoint,
    );
    if candidates.is_empty()
        && !routing::candidates(config, &resolution.model.model_id, resolution.upstream_id)
            .is_empty()
    {
        record_rejection(
            &state,
            &auth,
            &parts,
            body.model(),
            "no_compatible_upstream",
            StatusCode::SERVICE_UNAVAILABLE,
        );
        return api_error(StatusCode::SERVICE_UNAVAILABLE, "no_compatible_upstream");
    }
    let resolution_model = resolution.model.model_id.clone();
    let prompt_cache_key = body.affinity_key(&parts.headers);
    let reasoning_effort = body.reasoning_effort();
    let requested_model = body.model().to_owned();
    let affinity_resolution = match (&state.affinity, prompt_cache_key.as_deref()) {
        (Some(runtime), Some(prompt_cache_key))
            if affinity_eligible && config.features.conversation_affinity =>
        {
            runtime.set_epoch(config.affinity_manual_epoch);
            runtime.ensure_prewarm();
            let key = crate::affinity::AffinityKey {
                downstream_key_id: config.downstream_keys[auth.key_index].id.clone(),
                prompt_cache_key: prompt_cache_key.to_owned(),
                resolved_model_id: resolution_model.clone(),
            };
            let resolution =
                tokio::time::timeout_at(deadline, runtime.resolve(&key, &requested_model))
                    .await
                    .unwrap_or_default();
            if let Some(target) = resolution.manual_target()
                && let Some(upstream_model) =
                    binding_upstream_model(config, target, &resolution_model)
                && state.core.ratelimit.cooling(target, upstream_model)
            {
                record_rejection(
                    &state,
                    &auth,
                    &parts,
                    body.model(),
                    "rate_limited",
                    StatusCode::TOO_MANY_REQUESTS,
                );
                return rate_limited(state.core.ratelimit.earliest_for(target, upstream_model));
            }
            Some((resolution, key))
        }
        _ => None,
    };
    // An empty pool keeps the existing local_error usage event, but still
    // records a rejection fact so the refusal is visible beside the trace.
    let had_candidates = !candidates.is_empty();
    if !had_candidates {
        record_rejection(
            &state,
            &auth,
            &parts,
            body.model(),
            "no_upstream_available",
            StatusCode::SERVICE_UNAVAILABLE,
        );
    }
    let (cooled, candidates) = split_cooled_candidates(&state, candidates);
    if candidates.is_empty() && had_candidates {
        record_rejection(
            &state,
            &auth,
            &parts,
            body.model(),
            "rate_limited",
            StatusCode::TOO_MANY_REQUESTS,
        );
        return rate_limited(earliest_cooldown(&state, &cooled));
    }
    let (proxy_cooled, mut candidates) =
        split_egress_exhausted(config, &state.core.egress, candidates);
    if candidates.is_empty() && !proxy_cooled.is_empty() {
        record_egress_refusal(&state, &auth, &parts, body.model());
    }
    let affinity = affinity_resolution.map(|(resolution, key)| {
        let faulted = |upstream_id: &str| {
            state
                .affinity
                .as_ref()
                .is_some_and(|runtime| runtime.faulted(&key, upstream_id))
        };
        let selection = affinity::rank_with_preferences(
            &mut candidates,
            &resolution,
            &config.downstream_keys[auth.key_index].id,
            &key.prompt_cache_key,
            &resolution_model,
            config.affinity_preferences.as_ref(),
            &faulted,
        );
        (selection, key)
    });
    if affinity
        .as_ref()
        .is_some_and(|(selection, _)| selection.blocked)
    {
        return no_upstream_available(&state, &auth, &parts, body.model(), had_candidates);
    }
    let (affinity, affinity_key) = match affinity {
        Some((selection, key)) => (Some(selection), Some(key)),
        None => (None, None),
    };
    // Registration happens once auth and routing have selected a key and model,
    // so a rejected request never appears as in flight. The guard removes the
    // record on every terminal path.
    let request_id = parts
        .headers
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let live = state.core.live.register(crate::live::ActiveRequest {
        request_id,
        downstream_key_id: Some(config.downstream_keys[auth.key_index].id.clone()),
        prompt_cache_key: prompt_cache_key.clone(),
        requested_model: Some(body.model().to_owned()),
        resolved_model: Some(resolution.model.model_id.clone()),
        request_bytes: body.len() as u64,
        started_at: chrono::Utc::now(),
    });
    retry::forward(ForwardRequest {
        parts,
        body,
        config,
        options: &auth.snapshot.validation,
        model: resolution.model,
        key_id: &config.downstream_keys[auth.key_index].id,
        ratelimit: &state.core.ratelimit,
        candidates,
        cooled,
        started: auth.started,
        observer: state.forwarding_observer,
        reasoning_effort,
        prompt_cache_key,
        affinity,
        affinity_key,
        affinity_runtime: state.affinity.as_deref(),
        affinity_eligible,
        live,
        scope: resolution.upstream_id,
        rule: resolution.rule,
        egress: &state.core.egress,
        proxy_cooled,
        image: false,
    })
    .await
}

/// 名称未命中模型目录/路由规则的 404。
/// 关闭名称路由能力时同时计 `route_table_absent_total`：滚动升级中控制面为旧核心
/// 渲染无规则快照，突发 404 是实例落后，而不是调用方拼错模型名。
fn no_upstream_available(
    state: &ServerState,
    auth: &Authenticated,
    parts: &axum::http::request::Parts,
    model: &str,
    had_candidates: bool,
) -> Response {
    if had_candidates {
        record_rejection(
            state,
            auth,
            parts,
            model,
            "no_upstream_available",
            StatusCode::SERVICE_UNAVAILABLE,
        );
    }
    api_error(StatusCode::SERVICE_UNAVAILABLE, "no_upstream_available")
}

fn record_rejection(
    state: &ServerState,
    auth: &Authenticated,
    parts: &axum::http::request::Parts,
    model: &str,
    reason: &str,
    status: StatusCode,
) {
    let bounded = |value: &str, limit: usize| {
        let mut out = String::new();
        for c in value.chars().filter(|c| *c != '\0') {
            if out.len() + c.len_utf8() > limit {
                break;
            }
            out.push(c);
        }
        out
    };
    let request_id = parts
        .headers
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let request_id = bounded(&request_id, 128);
    let request_id = if request_id.is_empty() {
        Uuid::now_v7().to_string()
    } else {
        request_id
    };
    let key = auth
        .snapshot
        .config
        .downstream_keys
        .get(auth.key_index)
        .map(|key| key.id.clone());
    let requested_model = bounded(model, 256);
    let endpoint = bounded(parts.uri.path(), 256);
    state.core.record_rejection(crate::proxy::usage::Rejection {
        occurred_at: chrono::Utc::now().to_rfc3339(),
        request_id,
        downstream_key_id: key,
        requested_model: (!requested_model.is_empty()).then_some(requested_model),
        endpoint: (!endpoint.is_empty()).then_some(endpoint),
        reason: reason.to_owned(),
        detail: None,
        http_status: status.as_u16(),
        count: 1,
        sampled: false,
    });
}

fn split_cooled_candidates<'a>(
    state: &ServerState,
    candidates: Vec<routing::Candidate<'a>>,
) -> (Vec<routing::Candidate<'a>>, Vec<routing::Candidate<'a>>) {
    let mut cooled = Vec::new();
    let mut retained = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        if state.core.ratelimit.cooling(
            &candidate.upstream.id,
            &candidate.capability.upstream_model_id,
        ) {
            cooled.push(candidate);
        } else {
            retained.push(candidate);
        }
    }
    (cooled, retained)
}

/// 池内没有可用成员（全部禁用或全部冷却）的上游不再参与本次请求。
///
/// 与 429 冷却不同，这里没有可等待的恢复时间：候选整条移出，快照按
/// `proxy_cooling` 说明原因，而不是让请求按直连发出去。
fn split_egress_exhausted<'a>(
    config: &crate::config::Config,
    egress: &crate::proxy::egress::EgressSelector,
    candidates: Vec<routing::Candidate<'a>>,
) -> (Vec<routing::Candidate<'a>>, Vec<routing::Candidate<'a>>) {
    let mut excluded = Vec::new();
    let mut retained = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        let upstream = candidate.upstream;
        // 空池即直连；单值形状是一成员池，必须与数组形状走同一门控。
        if !config.features.egress_proxy || !upstream.has_egress_pool() {
            retained.push(candidate);
            continue;
        }
        let members = crate::proxy::egress::members(config, upstream);
        if members.is_empty() || !egress.exhausted(&members) {
            retained.push(candidate);
        } else {
            excluded.push(candidate);
        }
    }
    (excluded, retained)
}

/// 池内成员全部在冷却：记录拒绝事实后继续转发。转发自身会返回 503，同时把
/// `proxy_cooled` 写进路由快照，让这次拒绝在 trace 里可解释。
fn record_egress_refusal(
    state: &ServerState,
    auth: &Authenticated,
    parts: &axum::http::request::Parts,
    model: &str,
) {
    record_rejection(
        state,
        auth,
        parts,
        model,
        "no_upstream_available",
        StatusCode::SERVICE_UNAVAILABLE,
    );
}

/// The provider-facing model name for one binding. A manual affinity target is
/// an upstream ID; its cooldown key needs the upstream model that binding
/// sends.
fn binding_upstream_model<'a>(
    config: &'a crate::config::Config,
    upstream_id: &str,
    model_id: &str,
) -> Option<&'a str> {
    config
        .upstream_models
        .iter()
        .find(|binding| binding.upstream_id == upstream_id && binding.model_id == model_id)
        .map(|binding| binding.upstream_model_id.as_str())
}

/// Shortest remaining cooldown across a cooling candidate set. The rate limiter
/// is keyed by upstream model, so two system models sharing one upstream model
/// report the same remaining time.
fn earliest_cooldown(
    state: &ServerState,
    candidates: &[routing::Candidate<'_>],
) -> Option<Duration> {
    candidates
        .iter()
        .filter_map(|candidate| {
            state.core.ratelimit.earliest_for(
                &candidate.upstream.id,
                &candidate.capability.upstream_model_id,
            )
        })
        .min()
}

fn model_not_found(state: &ServerState, config: &crate::config::Config) -> Response {
    state
        .core
        .model_not_found_total
        .fetch_add(1, Ordering::Relaxed);
    if !config.features.model_name_routing {
        state
            .core
            .route_table_absent_total
            .fetch_add(1, Ordering::Relaxed);
    }
    api_error(StatusCode::NOT_FOUND, "model_not_found")
}

/// 生图端点：generations 只接受 JSON，edits 接受 JSON 或 multipart。
/// 与 chat 共用模型解析、Key 白名单、候选顺序与绑定改写，但只执行一次上游尝试。
async fn image(State(state): State<ServerState>, req: Request) -> Response {
    let auth = req
        .extensions()
        .get::<Authenticated>()
        .expect("auth middleware")
        .clone();
    let config = &auth.snapshot.config;
    let (parts, body) = req.into_parts();
    let reject = |model: &str, reason: &str, status: StatusCode| {
        record_rejection(&state, &auth, &parts, model, reason, status);
    };
    // 能力关闭时必须在读取/解析请求体前拒绝，也不能进入上游选择。
    if !config.features.images {
        reject("", "feature_disabled", StatusCode::FORBIDDEN);
        return feature_disabled("images.generate");
    }
    let generations = parts.uri.path() == "/v1/images/generations";
    let content_type = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let media = content_type
        .split(';')
        .next()
        .map(str::trim)
        .unwrap_or_default();
    let json = media.eq_ignore_ascii_case("application/json");
    let multipart = media.eq_ignore_ascii_case("multipart/form-data");
    if (generations && !json) || (!generations && !json && !multipart) {
        reject("", "invalid_request", StatusCode::BAD_REQUEST);
        return api_error(StatusCode::BAD_REQUEST, "invalid_request");
    }
    let deadline = auth.started + Duration::from_millis(config.limits.request_max_duration_ms);
    let limit = config.limits.image_max_request_body_bytes as usize;
    let raw = match tokio::time::timeout_at(deadline, read_raw(body, limit)).await {
        Ok(Ok(raw)) => raw,
        Ok(Err(BodyError::TooLarge)) => {
            reject("", "payload_too_large", StatusCode::PAYLOAD_TOO_LARGE);
            return api_error(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large");
        }
        Ok(Err(_)) => {
            reject("", "invalid_request", StatusCode::BAD_REQUEST);
            return api_error(StatusCode::BAD_REQUEST, "invalid_request");
        }
        Err(_) => {
            reject("", "request_timeout", StatusCode::SERVICE_UNAVAILABLE);
            return api_error(StatusCode::SERVICE_UNAVAILABLE, "upstream_unavailable");
        }
    };
    let (bytes, encoding) = match decode_request_body(&raw, &parts.headers, limit) {
        Ok(value) => value,
        Err(BodyError::TooLarge) => {
            reject("", "payload_too_large", StatusCode::PAYLOAD_TOO_LARGE);
            return api_error(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large");
        }
        Err(_) => {
            reject("", "invalid_request", StatusCode::BAD_REQUEST);
            return api_error(StatusCode::BAD_REQUEST, "invalid_request");
        }
    };
    let body = if multipart {
        let Ok(body) = MultipartBody::parse(&content_type, bytes) else {
            reject("", "invalid_request", StatusCode::BAD_REQUEST);
            return api_error(StatusCode::BAD_REQUEST, "invalid_request");
        };
        ProxyBody::multipart(body, raw, encoding)
    } else {
        let Ok(body) = RequestBody::parse(bytes) else {
            reject("", "invalid_request", StatusCode::BAD_REQUEST);
            return api_error(StatusCode::BAD_REQUEST, "invalid_request");
        };
        if !body.value.get("prompt").is_some_and(Value::is_string) {
            reject(&body.model, "invalid_request", StatusCode::BAD_REQUEST);
            return api_error(StatusCode::BAD_REQUEST, "invalid_request");
        }
        if !generations
            && !body
                .value
                .get("images")
                .and_then(Value::as_array)
                .is_some_and(|images| !images.is_empty())
        {
            reject(&body.model, "invalid_request", StatusCode::BAD_REQUEST);
            return api_error(StatusCode::BAD_REQUEST, "invalid_request");
        }
        ProxyBody::json(body, raw, encoding)
    };
    let Some(resolution) = routing::resolve(config, body.model()) else {
        reject(body.model(), "model_not_found", StatusCode::NOT_FOUND);
        return model_not_found(&state, config);
    };
    if !routing::request_allowed(
        &config.downstream_keys[auth.key_index],
        body.model(),
        &resolution.model.model_id,
    ) {
        reject(body.model(), "model_not_allowed", StatusCode::FORBIDDEN);
        return api_error(StatusCode::FORBIDDEN, "model_not_allowed");
    }
    let endpoint = routing::Endpoint::of(parts.uri.path());
    let candidates = routing::candidates_for(
        config,
        &resolution.model.model_id,
        resolution.upstream_id,
        endpoint,
    );
    if candidates.is_empty()
        && !routing::candidates(config, &resolution.model.model_id, resolution.upstream_id)
            .is_empty()
    {
        reject(
            body.model(),
            "no_compatible_upstream",
            StatusCode::SERVICE_UNAVAILABLE,
        );
        return api_error(StatusCode::SERVICE_UNAVAILABLE, "no_compatible_upstream");
    }
    // An empty pool keeps the existing local_error usage event, but still
    // records a rejection fact so the refusal is visible beside the trace.
    let had_candidates = !candidates.is_empty();
    if !had_candidates {
        reject(
            body.model(),
            "no_upstream_available",
            StatusCode::SERVICE_UNAVAILABLE,
        );
    }
    let (cooled, candidates) = split_cooled_candidates(&state, candidates);
    if candidates.is_empty() && had_candidates {
        reject(body.model(), "rate_limited", StatusCode::TOO_MANY_REQUESTS);
        return rate_limited(earliest_cooldown(&state, &cooled));
    }
    let (proxy_cooled, candidates) = split_egress_exhausted(config, &state.core.egress, candidates);
    if candidates.is_empty() && !proxy_cooled.is_empty() {
        reject(
            body.model(),
            "no_upstream_available",
            StatusCode::SERVICE_UNAVAILABLE,
        );
        return api_error(StatusCode::SERVICE_UNAVAILABLE, "no_upstream_available");
    }
    let prompt_cache_key = body.affinity_key(&parts.headers);
    let reasoning_effort = body.reasoning_effort();
    let request_id = parts
        .headers
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let live = state.core.live.register(crate::live::ActiveRequest {
        request_id,
        downstream_key_id: Some(config.downstream_keys[auth.key_index].id.clone()),
        prompt_cache_key: prompt_cache_key.clone(),
        requested_model: Some(body.model().to_owned()),
        resolved_model: Some(resolution.model.model_id.clone()),
        request_bytes: body.len() as u64,
        started_at: chrono::Utc::now(),
    });
    retry::forward(ForwardRequest {
        parts,
        body,
        config,
        options: &auth.snapshot.validation,
        model: resolution.model,
        key_id: &config.downstream_keys[auth.key_index].id,
        ratelimit: &state.core.ratelimit,
        candidates,
        cooled,
        started: auth.started,
        observer: state.forwarding_observer,
        reasoning_effort,
        prompt_cache_key,
        affinity: None,
        affinity_key: None,
        affinity_runtime: None,
        affinity_eligible: false,
        live,
        scope: resolution.upstream_id,
        rule: resolution.rule,
        egress: &state.core.egress,
        proxy_cooled,
        image: true,
    })
    .await
}

// OpenAI 已把 variations 标记为退役；该路径永远不转发到上游。
async fn image_variations() -> Response {
    api_error_with_type(
        StatusCode::GONE,
        "invalid_request_error",
        "endpoint_retired",
    )
}
// 未实现的 /v1 端点与错误方法必须显式拒绝，不能落入 SPA 静态路由或静默透传。
async fn unknown_endpoint() -> Response {
    api_error_with_type(
        StatusCode::NOT_FOUND,
        "invalid_request_error",
        "unknown_endpoint",
    )
}
/// Local admission or upstream-rate-limit refusal. `Retry-After` is only sent
/// when a cooldown is known; the body keeps the stable OpenAI error shape.
fn rate_limited(retry_after: Option<Duration>) -> Response {
    let mut response = api_error(StatusCode::TOO_MANY_REQUESTS, "rate_limit_exceeded");
    if let Some(delay) = retry_after {
        let seconds = delay.as_secs().max(1).to_string();
        if let Ok(value) = HeaderValue::from_str(&seconds) {
            response.headers_mut().insert(header::RETRY_AFTER, value);
        }
    }
    response
}

pub fn api_error(status: StatusCode, code: &str) -> Response {
    let kind = match status.as_u16() {
        400 | 406 | 413 => "invalid_request_error",
        401 => "authentication_error",
        403 => "permission_error",
        404 => "not_found_error",
        429 => "rate_limit_error",
        _ => "server_error",
    };
    api_error_with_type(status, kind, code)
}

pub fn api_error_with_type(status: StatusCode, kind: &str, code: &str) -> Response {
    (
        status,
        Json(
            json!({"error":{"message":code.replace('_'," "),"type":kind,"param":null,"code":code}}),
        ),
    )
        .into_response()
}

/// Stable product-gate refusal. The capability key lets clients distinguish a
/// disabled feature from an invalid request without parsing prose.
pub fn feature_disabled(feature: &str) -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(json!({"error":{"message":"feature disabled","type":"permission_error","param":null,"code":"feature_disabled","feature":feature}})),
    )
        .into_response()
}
