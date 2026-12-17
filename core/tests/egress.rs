//! FR-25 核心出站代理：配置负例、候选门槛、SOCKS5h 远端 DNS 与用量归因。
//!
//! 代理路径一律使用进程内假 SOCKS5 监听器，不依赖外部网络。
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::Request,
    http::{StatusCode, header},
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
    config::{Config, ConfigError, EgressSelection, ValidationOptions},
    proxy::{egress, routing, upstream, usage},
    server::{ServerState, router as core_router},
    state::{ConfigSource, CoreState, StateOptions},
    telemetry::ControlPlane,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};
use tower::ServiceExt;

const INSTANCE: &str = "0193f0c2-7b1a-7c3e-9f00-000000000002";
const PROXY: &str = "0193f0c2-7b1a-7c3e-9f00-000000000008";
const SECOND_PROXY: &str = "0193f0c2-7b1a-7c3e-9f00-000000000009";

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../docs/fixtures/config.v1.json")).unwrap()
}
fn base() -> Value {
    let mut f = fixture();
    f["downstream_keys"][0]["sha256"] = hex::encode(Sha256::digest(b"test-key")).into();
    f["features"]["egress_proxy"] = true.into();
    f["egress_proxies"] = json!([]);
    f
}
fn proxy(id: &str, endpoint: &str, enabled: bool) -> Value {
    json!({"id": id, "endpoint": endpoint, "enabled": enabled})
}
fn parse(value: &Value) -> Result<Config, ConfigError> {
    Config::parse(
        &serde_json::to_vec(value).unwrap(),
        INSTANCE,
        &ValidationOptions {
            allow_insecure_upstreams: true,
        },
    )
}
fn rejected(value: &Value, path: &str) {
    match parse(value) {
        Ok(_) => panic!("accepted invalid configuration; expected {path}"),
        Err(error) => assert_eq!(error.0, path),
    }
}
fn state(config: &Value) -> Arc<CoreState> {
    let state = CoreState::new(
        INSTANCE.into(),
        StateOptions {
            validation: ValidationOptions {
                allow_insecure_upstreams: true,
            },
            ..StateOptions::default()
        },
    );
    state
        .apply(
            &serde_json::to_vec(config).unwrap(),
            ConfigSource::ControlPlane,
            None,
        )
        .unwrap();
    state
}

/// 假 SOCKS5 入站：完成无认证握手，记录客户端交来的主机名，再在隧道内回一个
/// 200 JSON 响应。主机名以域名形式到达即证明 core 没有本地解析上游。
async fn fake_socks5() -> (String, Arc<Mutex<Vec<String>>>) {
    fake_socks5_with("200 OK").await
}

/// 同上，但由隧道内的上游回指定状态码：用来证明上游 4xx/5xx 不会被算成
/// 代理侧失败。
async fn fake_socks5_with(status: &'static str) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let observed = Arc::new(Mutex::new(Vec::new()));
    let seen = observed.clone();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let seen = seen.clone();
            tokio::spawn(async move {
                let mut greeting = [0u8; 2];
                if socket.read_exact(&mut greeting).await.is_err() {
                    return;
                }
                let mut methods = vec![0u8; greeting[1] as usize];
                if socket.read_exact(&mut methods).await.is_err() {
                    return;
                }
                if socket.write_all(&[0x05, 0x00]).await.is_err() {
                    return;
                }
                let mut request = [0u8; 4];
                if socket.read_exact(&mut request).await.is_err() {
                    return;
                }
                let host = match request[3] {
                    0x03 => {
                        let mut length = [0u8; 1];
                        if socket.read_exact(&mut length).await.is_err() {
                            return;
                        }
                        let mut name = vec![0u8; length[0] as usize];
                        if socket.read_exact(&mut name).await.is_err() {
                            return;
                        }
                        String::from_utf8(name).unwrap_or_default()
                    }
                    0x01 => {
                        let mut ip = [0u8; 4];
                        if socket.read_exact(&mut ip).await.is_err() {
                            return;
                        }
                        format!("{}.{}.{}.{}", ip[0], ip[1], ip[2], ip[3])
                    }
                    _ => return,
                };
                let mut port = [0u8; 2];
                if socket.read_exact(&mut port).await.is_err() {
                    return;
                }
                seen.lock().unwrap().push(host);
                // BND.ADDR 0.0.0.0 + port 0：客户端不依赖具体绑定地址。
                if socket
                    .write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .await
                    .is_err()
                {
                    return;
                }
                let mut request = Vec::new();
                let mut chunk = [0u8; 1024];
                loop {
                    let n = socket.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    request.extend_from_slice(&chunk[..n]);
                    if request.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                let body = r#"{"choices":[{"index":0,"message":{"role":"assistant","content":"ok"}}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}"#;
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
            });
        }
    });
    (format!("socks5h://127.0.0.1:{port}"), observed)
}

/// 直连上游，记录命中次数；用于证明禁用代理没有回退直连。
async fn direct_upstream(hits: Arc<AtomicUsize>) -> String {
    let app = Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let hits = hits.clone();
            async move {
                hits.fetch_add(1, Ordering::SeqCst);
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "application/json")],
                    r#"{"choices":[{"index":0,"message":{"role":"assistant","content":"direct"}}]}"#,
                )
                    .into_response()
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{address}")
}

fn downstream() -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri("/v1/chat/completions")
        .header("authorization", "Bearer test-key")
        .header("content-type", "application/json")
        .header("x-token-ne-no-status-rewrite", "1")
        .body(Body::from(
            json!({"model": "gpt-5", "messages": [{"role": "user", "content": "hi"}]}).to_string(),
        ))
        .unwrap()
}

#[test]
fn rejects_egress_configuration_with_contract_paths() {
    // 重复代理 ID。
    let mut f = base();
    f["egress_proxies"] = json!([
        proxy(PROXY, "socks5h://xray:15001", true),
        proxy(PROXY, "socks5h://xray:15002", true)
    ]);
    rejected(&f, "egress_proxies");

    // 规范小写 UUID。
    let mut f = base();
    f["egress_proxies"] = json!([proxy(
        "0193F0C2-7B1A-7C3E-9F00-000000000008",
        "socks5h://xray:15001",
        true
    )]);
    rejected(&f, "egress_proxies[0].id");

    for endpoint in [
        "socks5://xray:15001",
        "SOCKS5H://xray:15001",
        "socks5h://user:pass@xray:15001",
        "socks5h://xray:15001/path",
        "socks5h://xray:15001?q=1",
        "socks5h://xray:15001#frag",
        "socks5h://xray:0",
        "socks5h://xray:1023",
        "socks5h://xray:80",
        "socks5h://xray:65536",
        "socks5h://:15001",
        "socks5h://::1:15001",
        "socks5h://[::1]15001",
        "socks5h://xray",
    ] {
        let mut f = base();
        f["egress_proxies"] = json!([proxy(PROXY, endpoint, true)]);
        rejected(&f, "egress_proxies[0].endpoint");
    }

    // 合法端点：DNS 名、IPv4、带方括号的 IPv6。
    for endpoint in [
        "socks5h://xray:15001",
        "socks5h://127.0.0.1:15001",
        "socks5h://[2001:db8::1]:15001",
    ] {
        let mut f = base();
        f["egress_proxies"] = json!([proxy(PROXY, endpoint, true)]);
        assert!(parse(&f).is_ok(), "rejected valid endpoint {endpoint}");
    }

    // 悬空绑定。
    let mut f = base();
    f["upstreams"][0]["egress_proxy_id"] = json!("0193f0c2-7b1a-7c3e-9f00-0000000000ff");
    rejected(&f, "upstreams[0].egress_proxy_id");

    // 代理对象封闭字段集：拼错的安全字段不能被静默忽略。
    let mut f = base();
    let mut misspelled = proxy(PROXY, "socks5h://xray:15001", true);
    misspelled["protcol"] = json!("vmess");
    f["egress_proxies"] = json!([misspelled]);
    rejected(&f, "egress_proxies[0].protcol");

    // 能力关闭时数组必须为空。
    let mut f = base();
    f["features"]["egress_proxy"] = false.into();
    f["egress_proxies"] = json!([proxy(PROXY, "socks5h://xray:15001", true)]);
    rejected(&f, "egress_proxies");

    // 能力关闭时绑定必须缺失或为 null。
    let mut f = base();
    f["features"]["egress_proxy"] = false.into();
    f["upstreams"][0]["egress_proxy_id"] = json!(PROXY);
    rejected(&f, "upstreams[0].egress_proxy_id");

    // 能力关闭但绑定为 null：合法直连。
    let mut f = base();
    f["features"]["egress_proxy"] = false.into();
    f["upstreams"][0]["egress_proxy_id"] = Value::Null;
    assert!(parse(&f).is_ok());

    // 两种形状互斥：不能既写单值又写池。
    let mut f = base();
    f["features"]["egress_proxy_pool"] = true.into();
    f["egress_proxies"] = json!([proxy(PROXY, "socks5h://xray:15001", true)]);
    f["upstreams"][0]["egress_proxy_id"] = json!(PROXY);
    f["upstreams"][0]["egress_proxy_ids"] = json!([PROXY]);
    rejected(&f, "upstreams[0]");

    // 池形状受池能力守护：没有该能力的核心只收单值形状。
    let mut f = base();
    f["egress_proxies"] = json!([proxy(PROXY, "socks5h://xray:15001", true)]);
    f["upstreams"][0]["egress_proxy_ids"] = json!([PROXY]);
    rejected(&f, "upstreams[0].egress_proxy_ids");

    // 选择策略同属池形状：未声明池能力时连显式 sticky 也拒绝。
    let mut f = base();
    f["upstreams"][0]["egress_selection"] = json!("sticky");
    rejected(&f, "upstreams[0].egress_selection");

    // 策略只对非空池有意义：空池或单值形状携带策略同样拒绝。
    let mut f = base();
    f["features"]["egress_proxy_pool"] = true.into();
    f["upstreams"][0]["egress_selection"] = json!("lru");
    rejected(&f, "upstreams[0].egress_selection");
    let mut f = base();
    f["features"]["egress_proxy_pool"] = true.into();
    f["egress_proxies"] = json!([proxy(PROXY, "socks5h://xray:15001", true)]);
    f["upstreams"][0]["egress_proxy_id"] = json!(PROXY);
    f["upstreams"][0]["egress_selection"] = json!("lru");
    rejected(&f, "upstreams[0].egress_selection");

    // 成员必须是规范小写 UUID。
    let mut f = base();
    f["features"]["egress_proxy_pool"] = true.into();
    f["egress_proxies"] = json!([proxy(PROXY, "socks5h://xray:15001", true)]);
    f["upstreams"][0]["egress_proxy_ids"] = json!([PROXY.to_uppercase()]);
    rejected(&f, "upstreams[0].egress_proxy_ids[0]");

    // 同一成员不能在池里出现两次。
    let mut f = base();
    f["features"]["egress_proxy_pool"] = true.into();
    f["egress_proxies"] = json!([proxy(PROXY, "socks5h://xray:15001", true)]);
    f["upstreams"][0]["egress_proxy_ids"] = json!([PROXY, PROXY]);
    rejected(&f, "upstreams[0].egress_proxy_ids");

    // 成员不能悬空。
    let mut f = base();
    f["features"]["egress_proxy_pool"] = true.into();
    f["egress_proxies"] = json!([proxy(PROXY, "socks5h://xray:15001", true)]);
    f["upstreams"][0]["egress_proxy_ids"] = json!(["0193f0c2-7b1a-7c3e-9f00-0000000000ff"]);
    rejected(&f, "upstreams[0].egress_proxy_ids[0]");
}

#[test]
fn parses_schema_shaped_egress_snapshot() {
    let mut f = base();
    f["egress_proxies"] = json!([proxy(PROXY, "socks5h://xray:15001", true)]);
    f["upstreams"][0]["egress_proxy_id"] = json!(PROXY);
    let config = parse(&f).expect("shaped like config.schema.json");
    assert!(config.features.egress_proxy);
    assert_eq!(config.egress_proxies.len(), 1);
    assert_eq!(config.egress_proxies[0].endpoint, "socks5h://xray:15001");
    assert_eq!(config.upstreams[0].egress_proxy_id.as_deref(), Some(PROXY));
    assert!(egress::routable(&config, &config.upstreams[0]));
}

#[test]
fn parses_pool_shape_and_gates_it_on_member_availability() {
    let mut f = base();
    f["features"]["egress_proxy_pool"] = true.into();
    f["egress_proxies"] = json!([
        proxy(PROXY, "socks5h://xray:15001", true),
        proxy(SECOND_PROXY, "socks5h://xray:15002", true)
    ]);
    f["upstreams"][0]["egress_proxy_ids"] = json!([PROXY, SECOND_PROXY]);
    f["upstreams"][0]["egress_selection"] = json!("load_balance");
    let config = parse(&f).expect("pool shape parses");
    assert_eq!(
        config.upstreams[0].egress_pool().collect::<Vec<_>>(),
        vec![PROXY, SECOND_PROXY]
    );
    assert_eq!(
        config.upstreams[0].egress_selection(),
        EgressSelection::LoadBalance
    );

    assert_eq!(egress::members(&config, &config.upstreams[0]).len(), 2);
    assert!(egress::routable(&config, &config.upstreams[0]));

    // 全部成员禁用：绑定仍然合法，但不再是候选，也不会回退直连。
    let mut f = f.clone();
    f["egress_proxies"] = json!([
        proxy(PROXY, "socks5h://xray:15001", false),
        proxy(SECOND_PROXY, "socks5h://xray:15002", false)
    ]);
    let config = parse(&f).expect("disabled members stay a legal binding");
    assert!(!egress::routable(&config, &config.upstreams[0]));
}

#[tokio::test]
async fn disabled_profile_yields_no_candidate_and_never_falls_back_to_direct() {
    let hits = Arc::new(AtomicUsize::new(0));
    let target = direct_upstream(hits.clone()).await;
    let mut f = base();
    f["upstreams"][0]["base_url"] = target.clone().into();
    f["egress_proxies"] = json!([proxy(PROXY, "socks5h://127.0.0.1:15009", false)]);
    f["upstreams"][0]["egress_proxy_id"] = json!(PROXY);
    let config = parse(&f).unwrap();
    assert!(
        !egress::routable(&config, &config.upstreams[0]),
        "disabled profile must not be routable"
    );
    assert!(
        routing::candidates(&config, "gpt-5", None).is_empty(),
        "disabled profile must produce no candidate"
    );

    let app = core_router(ServerState::new(state(&f), "control".into()));
    let response = app.oneshot(downstream()).await.unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(body["error"]["code"], "no_upstream_available");
    assert_eq!(
        hits.load(Ordering::SeqCst),
        0,
        "disabled proxy must not fall back to direct egress"
    );
}

#[tokio::test]
async fn proxied_attempt_uses_socks5h_remote_dns_and_records_proxy_egress() {
    let (endpoint, observed) = fake_socks5().await;
    let mut f = base();
    // 不可解析的域名：只有远端 DNS 才能成功。
    f["upstreams"][0]["base_url"] = json!("http://upstream.invalid");
    f["egress_proxies"] = json!([proxy(PROXY, &endpoint, true)]);
    f["upstreams"][0]["egress_proxy_id"] = json!(PROXY);

    let events = Arc::new(Mutex::new(Vec::new()));
    let recorded = events.clone();
    let app = core_router(
        ServerState::new(state(&f), "control".into()).with_forwarding_observer(Arc::new(
            move |facts| {
                recorded
                    .lock()
                    .unwrap()
                    .push(usage::assemble(facts, INSTANCE));
            },
        )),
    );
    let response = app.oneshot(downstream()).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let _ = to_bytes(response.into_body(), 65_536).await.unwrap();
    assert_eq!(
        *observed.lock().unwrap(),
        vec!["upstream.invalid"],
        "hostname must reach the SOCKS5 endpoint unresolved"
    );
    let events = events.lock().unwrap();
    assert_eq!(events.len(), 1);
    let event = &events[0];
    assert_eq!(event.attempt_count, 1);
    assert_eq!(event.egress_mode.as_deref(), Some("proxy"));
    assert_eq!(event.egress_proxy_id.as_deref(), Some(PROXY));
    let encoded = serde_json::to_value(event).unwrap();
    assert_eq!(encoded["egress_mode"], "proxy");
    assert_eq!(encoded["egress_proxy_id"], PROXY);
}

#[tokio::test]
async fn direct_attempt_pins_addresses_and_records_direct_egress() {
    let hits = Arc::new(AtomicUsize::new(0));
    let target = direct_upstream(hits.clone()).await;
    let mut f = base();
    f["upstreams"][0]["base_url"] = target.clone().into();

    // 直连必须在本地解析：不可解析域名在构造客户端时就失败；显式绑定代理时不解析。
    let config = parse(&f).unwrap();
    let mut unbound = config.upstreams[0].clone();
    unbound.base_url = "http://upstream.invalid".into();
    let options = ValidationOptions {
        allow_insecure_upstreams: true,
    };
    let error = upstream::client_for(&unbound, None, &options)
        .await
        .expect_err("direct client must resolve locally");
    assert_eq!(error.0, "upstreams.dns");

    let mut proxied = base();
    proxied["egress_proxies"] = json!([proxy(PROXY, "socks5h://127.0.0.1:15001", true)]);
    proxied["upstreams"][0]["egress_proxy_id"] = json!(PROXY);
    let config = parse(&proxied).unwrap();
    let mut bound = config.upstreams[0].clone();
    bound.base_url = "http://upstream.invalid".into();
    let members = egress::members(&config, &bound);
    let binding = *members.first().expect("enabled profile binds");
    upstream::client_for(&bound, Some(binding), &options)
        .await
        .expect("proxied client must not resolve the upstream host");

    let events = Arc::new(Mutex::new(Vec::new()));
    let recorded = events.clone();
    let app = core_router(
        ServerState::new(state(&f), "control".into()).with_forwarding_observer(Arc::new(
            move |facts| {
                recorded
                    .lock()
                    .unwrap()
                    .push(usage::assemble(facts, INSTANCE));
            },
        )),
    );
    let response = app.oneshot(downstream()).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let _ = to_bytes(response.into_body(), 65_536).await.unwrap();
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    let events = events.lock().unwrap();
    let event = &events[0];
    assert_eq!(event.attempt_count, 1);
    assert_eq!(event.egress_mode.as_deref(), Some("direct"));
    assert_eq!(event.egress_proxy_id, None);
    let encoded = serde_json::to_value(event).unwrap();
    assert_eq!(encoded["egress_mode"], "direct");
    assert!(
        encoded.get("egress_proxy_id").is_none(),
        "direct egress must omit egress_proxy_id"
    );
}

#[tokio::test]
async fn retry_across_egress_modes_records_only_the_terminal_attempt() {
    // 代理端点不可连接：提交前连接失败，可重试；直连候选随后成功。
    let hits = Arc::new(AtomicUsize::new(0));
    let target = direct_upstream(hits.clone()).await;
    let mut f = base();
    f["upstreams"][0]["base_url"] = target.into();
    f["egress_proxies"] = json!([proxy(PROXY, "socks5h://127.0.0.1:15009", true)]);
    f["upstreams"][0]["egress_proxy_id"] = json!(PROXY);
    // 第二个直连候选，priority 更低。
    let mut unbound = f["upstreams"][0].clone();
    unbound["id"] = "0193f0c2-7b1a-7c3e-9f00-000000000005".into();
    unbound["name"] = "direct-fallback".into();
    unbound["egress_proxy_id"] = Value::Null;
    f["upstreams"].as_array_mut().unwrap().push(unbound);
    let mut capability = f["upstream_models"][0].clone();
    capability["upstream_id"] = "0193f0c2-7b1a-7c3e-9f00-000000000005".into();
    capability["priority"] = 101.into();
    f["upstream_models"]
        .as_array_mut()
        .unwrap()
        .push(capability);

    let events = Arc::new(Mutex::new(Vec::new()));
    let recorded = events.clone();
    let app = core_router(
        ServerState::new(state(&f), "control".into()).with_forwarding_observer(Arc::new(
            move |facts| {
                recorded
                    .lock()
                    .unwrap()
                    .push(usage::assemble(facts, INSTANCE));
            },
        )),
    );
    let response = app.oneshot(downstream()).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["x-token-ne-attempts"], "2");
    let _ = to_bytes(response.into_body(), 65_536).await.unwrap();
    let events = events.lock().unwrap();
    let event = &events[0];
    assert_eq!(event.attempt_count, 2);
    assert_eq!(
        event.egress_mode.as_deref(),
        Some("direct"),
        "only the terminal attempt's egress is recorded"
    );
    assert_eq!(event.egress_proxy_id, None);
}

#[tokio::test]
async fn local_error_without_attempts_omits_egress_attribution() {
    // 有模型但没有候选：本地错误，attempt_count 0。
    let mut f = base();
    f["upstream_models"] = json!([]);
    let events = Arc::new(Mutex::new(Vec::new()));
    let recorded = events.clone();
    let app = core_router(
        ServerState::new(state(&f), "control".into()).with_forwarding_observer(Arc::new(
            move |facts| {
                recorded
                    .lock()
                    .unwrap()
                    .push(usage::assemble(facts, INSTANCE));
            },
        )),
    );
    let response = app.oneshot(downstream()).await.unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let _ = to_bytes(response.into_body(), 4096).await.unwrap();
    let events = events.lock().unwrap();
    let event = &events[0];
    assert_eq!(event.attempt_count, 0);
    assert_eq!(event.outcome, "local_error");
    assert_eq!(event.egress_mode, None);
    assert_eq!(event.egress_proxy_id, None);
    let encoded = serde_json::to_value(event).unwrap();
    assert!(encoded.get("egress_mode").is_none());
    assert!(encoded.get("egress_proxy_id").is_none());
}

#[tokio::test]
async fn proxy_connect_failure_is_retryable_connect_error() {
    // 只绑定不可连接的代理：终态必须是 connect_error，不是直连，也不静默成功。
    let mut f = base();
    f["upstreams"][0]["base_url"] = json!("http://upstream.invalid");
    f["egress_proxies"] = json!([proxy(PROXY, "socks5h://127.0.0.1:15009", true)]);
    f["upstreams"][0]["egress_proxy_id"] = json!(PROXY);
    let events = Arc::new(Mutex::new(Vec::new()));
    let recorded = events.clone();
    let app = core_router(
        ServerState::new(state(&f), "control".into()).with_forwarding_observer(Arc::new(
            move |facts| {
                recorded
                    .lock()
                    .unwrap()
                    .push(usage::assemble(facts, INSTANCE));
            },
        )),
    );
    let response = app.oneshot(downstream()).await.unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let _ = to_bytes(response.into_body(), 4096).await.unwrap();
    let events = events.lock().unwrap();
    let event = &events[0];
    assert_eq!(event.error_class.as_deref(), Some("connect_error"));
    assert_eq!(event.egress_mode.as_deref(), Some("proxy"));
    assert_eq!(event.egress_proxy_id.as_deref(), Some(PROXY));
}

#[tokio::test]
async fn sticky_member_cools_after_two_proxy_failures_and_the_pool_takes_over() {
    // 首个成员不可连接：sticky 作用域连续两次失败后它退出选择窗口，
    // 第三条请求必须落到第二个成员上，而不是回退直连或永久 503。
    let (endpoint, observed) = fake_socks5().await;
    let mut f = base();
    f["features"]["egress_proxy_pool"] = true.into();
    f["upstreams"][0]["base_url"] = json!("http://upstream.invalid");
    f["egress_proxies"] = json!([
        proxy(PROXY, "socks5h://127.0.0.1:15009", true),
        proxy(SECOND_PROXY, &endpoint, true)
    ]);
    f["upstreams"][0]["egress_proxy_ids"] = json!([PROXY, SECOND_PROXY]);
    let events = Arc::new(Mutex::new(Vec::new()));
    let recorded = events.clone();
    let app = core_router(
        ServerState::new(state(&f), "control".into()).with_forwarding_observer(Arc::new(
            move |facts| {
                recorded
                    .lock()
                    .unwrap()
                    .push(usage::assemble(facts, INSTANCE));
            },
        )),
    );
    for _ in 0..2 {
        let response = app.clone().oneshot(downstream()).await.unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let _ = to_bytes(response.into_body(), 4096).await.unwrap();
    }
    let response = app.clone().oneshot(downstream()).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let _ = to_bytes(response.into_body(), 65_536).await.unwrap();
    assert_eq!(*observed.lock().unwrap(), vec!["upstream.invalid"]);
    let events = events.lock().unwrap();
    let used: Vec<_> = events
        .iter()
        .map(|event| event.egress_proxy_id.clone())
        .collect();
    assert_eq!(
        used,
        vec![
            Some(PROXY.to_owned()),
            Some(PROXY.to_owned()),
            Some(SECOND_PROXY.to_owned())
        ]
    );
    assert!(
        events
            .iter()
            .all(|event| event.egress_mode.as_deref() == Some("proxy"))
    );
}

#[tokio::test]
async fn upstream_server_errors_do_not_cool_the_member() {
    // 成员健康，隧道内的上游持续返回 500：这是上游失败而不是代理侧失败，
    // 成员不得进入冷却，第二次请求必须仍然经它发出。
    let (endpoint, observed) = fake_socks5_with("500 Internal Server Error").await;
    let mut f = base();
    f["features"]["egress_proxy_pool"] = true.into();
    f["upstreams"][0]["base_url"] = json!("http://upstream.invalid");
    f["egress_proxies"] = json!([proxy(PROXY, &endpoint, true)]);
    f["upstreams"][0]["egress_proxy_ids"] = json!([PROXY]);
    let events = Arc::new(Mutex::new(Vec::new()));
    let recorded = events.clone();
    let app = core_router(
        ServerState::new(state(&f), "control".into()).with_forwarding_observer(Arc::new(
            move |facts| {
                recorded
                    .lock()
                    .unwrap()
                    .push(usage::assemble(facts, INSTANCE));
            },
        )),
    );
    for _ in 0..2 {
        let response = app.clone().oneshot(downstream()).await.unwrap();
        assert!(response.status().is_server_error());
        let _ = to_bytes(response.into_body(), 4096).await.unwrap();
    }
    assert_eq!(
        *observed.lock().unwrap(),
        vec!["upstream.invalid", "upstream.invalid"],
        "a 500 from the upstream must not take the member out of the pool"
    );
    let events = events.lock().unwrap();
    assert_eq!(events.len(), 2);
    assert!(
        events
            .iter()
            .all(|event| event.egress_proxy_id.as_deref() == Some(PROXY))
    );
}

/// `lru` 按请求轮换：一次请求内的原地重试必须沿用同一出口，只有下一条请求
/// 才轮到另一个成员。否则上游已在旧出口看到请求字节后又被换了出口地址。
#[tokio::test]
async fn lru_keeps_one_member_for_every_attempt_of_a_request() {
    let (first, first_seen) = fake_socks5_with("500 Internal Server Error").await;
    let (second, second_seen) = fake_socks5_with("500 Internal Server Error").await;
    let control = Router::new()
        .route(
            "/internal/v1/affinity/resolve",
            post(|| async {
                axum::Json(json!({
                    "epoch": 1,
                    "fallback": null,
                    "exact": {
                        "upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000004",
                        "generation": 1,
                        "source": "exact",
                        "last_input_tokens": 10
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
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, control).await.unwrap() });
    let runtime = Arc::new(AffinityRuntime::new(
        ControlPlane::new(&format!("http://{address}"), "token".into()).unwrap(),
        INSTANCE.into(),
    ));
    runtime.start();
    let mut f = base();
    f["config_schema_version"] = 3.into();
    f["upstreams"][0]["tier"] = "standard".into();
    f["features"]["conversation_affinity"] = true.into();
    f["features"]["egress_proxy_pool"] = true.into();
    f["upstreams"][0]["base_url"] = json!("http://upstream.invalid");
    f["egress_proxies"] = json!([
        proxy(PROXY, &first, true),
        proxy(SECOND_PROXY, &second, true)
    ]);
    f["upstreams"][0]["egress_proxy_ids"] = json!([PROXY, SECOND_PROXY]);
    f["upstreams"][0]["egress_selection"] = json!("lru");
    let app = core_router(ServerState::new(state(&f), "control".into()).with_affinity(runtime));
    let pinned = |cache_key: &str| {
        Request::builder()
            .method("POST")
            .uri("/v1/chat/completions")
            .header("authorization", "Bearer test-key")
            .header("content-type", "application/json")
            .header("x-token-ne-no-status-rewrite", "1")
            .body(Body::from(
                json!({
                    "model": "gpt-5",
                    "prompt_cache_key": cache_key,
                    "messages": [{"role": "user", "content": "hi"}]
                })
                .to_string(),
            ))
            .unwrap()
    };
    // 每条请求用新的亲和键：故障标记只作用于原会话，不会把第二条请求变成
    // 非亲和目标，从而能观察 LRU 在请求之间轮换。
    for (request, key, expected_first, expected_second) in
        [(1, "lru-pin-1", 3, 0), (2, "lru-pin-2", 3, 3)]
    {
        let response = app.clone().oneshot(pinned(key)).await.unwrap();
        assert!(response.status().is_server_error());
        let _ = to_bytes(response.into_body(), 4096).await.unwrap();
        let on_first = first_seen.lock().unwrap().len();
        let on_second = second_seen.lock().unwrap().len();
        assert_eq!(
            (on_first, on_second),
            (expected_first, expected_second),
            "request {request} must keep one exit per request"
        );
    }
}

#[tokio::test]
async fn legacy_single_member_pool_is_gated_before_forwarding() {
    // 单值形状是一成员池：成员连续两次失败冷却后，第三次请求在转发前就被
    // 移出候选并返回 503，不产生新的尝试，也不回退直连。
    let hits = Arc::new(AtomicUsize::new(0));
    let target = direct_upstream(hits.clone()).await;
    let mut f = base();
    f["upstreams"][0]["base_url"] = target.clone().into();
    f["features"]["route_trace"] = true.into();
    f["egress_proxies"] = json!([proxy(PROXY, "socks5h://127.0.0.1:15009", true)]);
    f["upstreams"][0]["egress_proxy_id"] = json!(PROXY);
    let events = Arc::new(Mutex::new(Vec::new()));
    let recorded = events.clone();
    let app = core_router(
        ServerState::new(state(&f), "control".into()).with_forwarding_observer(Arc::new(
            move |facts| {
                recorded
                    .lock()
                    .unwrap()
                    .push(usage::assemble(facts, INSTANCE));
            },
        )),
    );
    for _ in 0..3 {
        let response = app.clone().oneshot(downstream()).await.unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let _ = to_bytes(response.into_body(), 4096).await.unwrap();
    }
    // 第三次请求在转发前被排除：没有尝试，但仍留下一条 attempt_count 0 的
    // 本地错误用量事件，与空候选池的其他拒绝保持一致。
    let events = events.lock().unwrap();
    assert_eq!(events.len(), 3);
    assert_eq!(events[2].attempt_count, 0);
    assert!(events[2].egress_mode.is_none() && events[2].egress_proxy_id.is_none());
    // 拒绝也必须可解释：路由快照保留被移出的候选及其原因。
    let trace = events[2].route_trace.as_ref().expect("route trace");
    assert!(
        trace
            .excluded
            .iter()
            .any(|entry| entry.reason == "proxy_cooling"),
        "excluded = {:?}",
        trace.excluded
    );
    assert_eq!(hits.load(Ordering::SeqCst), 0);
}

#[test]
fn second_proxy_id_is_independent_of_binding_identity() {
    let mut f = base();
    f["egress_proxies"] = json!([
        proxy(PROXY, "socks5h://xray:15001", true),
        proxy(SECOND_PROXY, "socks5h://xray:15002", false)
    ]);
    f["upstreams"][0]["egress_proxy_id"] = json!(SECOND_PROXY);
    let config = parse(&f).unwrap();
    assert!(!egress::routable(&config, &config.upstreams[0]));
    // 已禁用的档案仍然是合法绑定，不自动清空。
    assert_eq!(
        config.upstreams[0].egress_proxy_id.as_deref(),
        Some(SECOND_PROXY)
    );
}
