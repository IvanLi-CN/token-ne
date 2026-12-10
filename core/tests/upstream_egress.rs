//! 上游出站策略：快照字段覆盖部署默认值，能力标记与地址类别仍在 core 内复核。

use serde_json::{Value, json};
use token_ne_core::config::{Config, ConfigError, ValidationOptions, blocked_insecure_ip};

const INSTANCE: &str = "0193f0c2-7b1a-7c3e-9f00-0000000000b1";
const POSITIVE: &str = include_str!("../../tests/e2e/fixtures/config.snapshot.phase2.json");

fn snapshot(url: &str, policy: Option<bool>, feature: bool) -> Vec<u8> {
    let mut value: Value = serde_json::from_str(POSITIVE).expect("fixture is JSON");
    value["upstreams"][0]["base_url"] = json!(url);
    value["features"]["upstream_insecure_egress"] = json!(feature);
    match policy {
        Some(allow) => value["upstream_egress"] = json!({"allow_insecure": allow}),
        None => {
            value.as_object_mut().unwrap().remove("upstream_egress");
        }
    }
    serde_json::to_vec(&value).expect("snapshot serializes")
}

fn parse(bytes: &[u8], deployment: bool) -> Result<Config, ConfigError> {
    Config::parse(
        bytes,
        INSTANCE,
        &ValidationOptions {
            allow_insecure_upstreams: deployment,
        },
    )
}

#[test]
fn snapshot_policy_overrides_the_deployment_default() {
    let config = parse(
        &snapshot("http://192.168.1.10:8080", Some(true), true),
        false,
    )
    .expect("relaxed snapshot must parse");
    assert!(
        config
            .validation_options(ValidationOptions::default())
            .allow_insecure_upstreams
    );

    let config = parse(
        &snapshot("https://api.example.com", Some(false), true),
        true,
    )
    .expect("strict snapshot must parse");
    assert!(
        !config
            .validation_options(ValidationOptions {
                allow_insecure_upstreams: true,
            })
            .allow_insecure_upstreams
    );
}

#[test]
fn absent_policy_keeps_the_deployment_default() {
    let strict = match parse(&snapshot("http://192.168.1.10:8080", None, false), false) {
        Ok(_) => panic!("deployment default must still reject http"),
        Err(error) => error,
    };
    assert_eq!(strict.0, "upstreams.base_url");

    let relaxed = parse(&snapshot("http://192.168.1.10:8080", None, false), true)
        .expect("deployment default must still allow http");
    assert_eq!(relaxed.upstreams[0].base_url, "http://192.168.1.10:8080");
}

#[test]
fn policy_requires_the_capability_flag() {
    let error = match parse(
        &snapshot("https://api.example.com", Some(true), false),
        false,
    ) {
        Ok(_) => panic!("policy without capability must be rejected"),
        Err(error) => error,
    };
    assert_eq!(error.0, "features.upstream_insecure_egress");
}

#[test]
fn relaxed_policy_allows_lan_targets() {
    for url in [
        "http://127.0.0.1:11434",
        "http://[fd00::1]:8080",
        "http://host.docker.internal:8080",
        "http://gateway.local:8080",
        "https://192.168.1.10",
    ] {
        parse(&snapshot(url, Some(true), true), false)
            .unwrap_or_else(|error| panic!("{url} rejected at {}", error.0));
    }
}

#[test]
fn relaxed_policy_keeps_metadata_and_link_local_blocked() {
    for url in [
        "http://169.254.169.254",
        "http://[fe80::1]",
        "http://100.100.100.200",
        "http://metadata.google.internal",
        "http://0.0.0.0",
        "http://255.255.255.255",
    ] {
        if parse(&snapshot(url, Some(true), true), false).is_ok() {
            panic!("{url} accepted under the relaxed policy");
        }
    }
}

#[test]
fn deployment_relaxed_still_rejects_metadata_targets() {
    for url in [
        "http://169.254.169.254",
        "http://100.100.100.200",
        "http://metadata.google.internal",
    ] {
        let error = match parse(&snapshot(url, None, false), true) {
            Ok(_) => panic!("{url} accepted by the legacy environment default"),
            Err(error) => error,
        };
        assert_eq!(error.0, "upstreams.base_url", "{url}");
    }
}

#[test]
fn null_policy_is_rejected() {
    let mut value: Value = serde_json::from_str(POSITIVE).expect("fixture is JSON");
    value["features"]["upstream_insecure_egress"] = json!(true);
    value["upstream_egress"] = Value::Null;
    let bytes = serde_json::to_vec(&value).expect("snapshot serializes");
    let error = match parse(&bytes, false) {
        Ok(_) => panic!("null policy accepted"),
        Err(error) => error,
    };
    assert_eq!(error.0, "upstream_egress");
}

#[test]
fn blocked_insecure_ip_matches_the_relaxed_policy() {
    for ip in [
        "169.254.169.254",
        "100.64.0.0",
        "100.127.255.255",
        "100.100.100.200",
        "::ffff:169.254.169.254",
        "fe80::1",
        "224.0.0.1",
    ] {
        assert!(blocked_insecure_ip(ip.parse().unwrap()), "{ip}");
    }
    for ip in [
        "10.0.0.1",
        "127.0.0.1",
        "192.168.1.1",
        "fd00::1",
        "8.8.8.8",
        "100.63.255.255",
        "100.128.0.0",
        "::1",
        "::ffff:127.0.0.1",
        "::ffff:192.168.1.1",
    ] {
        assert!(!blocked_insecure_ip(ip.parse().unwrap()), "{ip}");
    }
}
