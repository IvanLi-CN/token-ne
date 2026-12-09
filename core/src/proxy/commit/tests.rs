use super::body::observed_body;
use super::usage::response_usage;
use super::{
    ForwardingFacts, ForwardingObserver, Kind, Observation, Outcome, UpstreamErrorDetail,
    UsageTokens,
};
use crate::config::ErrorClass;
use crate::proxy::sse::{Mode, Scanner};
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, StatusCode};
use futures_util::{StreamExt, stream};
use serde_json::json;
use std::sync::{Arc, Mutex, atomic::AtomicU64};
use std::time::Duration;
use tokio::time::Instant;

#[test]
fn anthropic_counters_become_inclusive_input() {
    let tokens = UsageTokens::from_json(&json!({
        "input_tokens": 1000,
        "cache_creation_input_tokens": 200,
        "cache_read_input_tokens": 300,
        "output_tokens": 50
    }))
    .unwrap();
    assert_eq!(tokens.input, Some(1500));
    assert_eq!(tokens.cached_input, Some(300));
    assert_eq!(tokens.cache_write, Some(200));
    assert_eq!(tokens.output, Some(50));
    assert_eq!(tokens.total, Some(1550));
    // 1500 input - 300 cached - 200 write; 50 output - 0 reasoning.
    assert_eq!(tokens.text_input, Some(1000));
    assert_eq!(tokens.text_output, Some(50));
}

#[test]
fn openai_details_stay_inclusive() {
    let tokens = UsageTokens::from_json(&json!({
        "prompt_tokens": 1000,
        "prompt_tokens_details": {"cached_tokens": 200},
        "completion_tokens": 50,
        "total_tokens": 1050
    }))
    .unwrap();
    assert_eq!(tokens.input, Some(1000));
    assert_eq!(tokens.cached_input, Some(200));
    assert_eq!(tokens.total, Some(1050));
    assert_eq!(tokens.text_input, Some(800));
    assert_eq!(tokens.text_output, Some(50));
}

#[test]
fn details_above_the_total_leave_the_text_dimension_unknown() {
    // Anthropic-shaped counters reported outside the total are the shape
    // that used to make the subtraction go negative.
    let tokens = UsageTokens::from_json(&json!({
        "prompt_tokens": 100,
        "prompt_tokens_details": {"cached_tokens": 900},
        "completion_tokens": 10,
        "total_tokens": 110
    }))
    .unwrap();
    assert_eq!(tokens.input, Some(100));
    assert_eq!(tokens.text_input, None);
    assert_eq!(tokens.text_output, Some(10));
}

#[test]
fn streaming_images_usage_maps_top_level_output_to_image_output() {
    // 流式 ImagesUsage 没有 output_tokens_details：顶层 output_tokens 是图像输出。
    let tokens = UsageTokens::from_image_usage(&json!({
        "input_tokens": 100,
        "input_tokens_details": {"text_tokens": 40, "image_tokens": 60},
        "output_tokens": 500,
        "total_tokens": 600
    }))
    .unwrap();
    assert_eq!(tokens.text_input, Some(40));
    assert_eq!(tokens.image_input, Some(60));
    assert_eq!(tokens.image_output, Some(500));
    assert_eq!(tokens.text_output, Some(0));
}

#[test]
fn non_stream_image_usage_prefers_explicit_output_partition() {
    let tokens = UsageTokens::from_image_usage(&json!({
        "input_tokens": 100,
        "input_tokens_details": {"text_tokens": 40, "image_tokens": 60},
        "output_tokens": 500,
        "output_tokens_details": {"text_tokens": 0, "image_tokens": 500},
        "total_tokens": 600
    }))
    .unwrap();
    assert_eq!(tokens.image_output, Some(500));
    assert_eq!(tokens.text_output, Some(0));
    assert_eq!(tokens.image_input, Some(60));
}

#[test]
fn cached_image_input_is_stored_separately_and_excluded_from_image_input() {
    let tokens = UsageTokens::from_json(&json!({
        "input_tokens": 100,
        "input_tokens_details": {
            "image_tokens": 60,
            "cached_tokens": 20,
            "cached_tokens_details": {"cached_image_tokens": 10}
        },
        "output_tokens": 5,
        "total_tokens": 105
    }))
    .unwrap();
    assert_eq!(tokens.cached_image_input, Some(10));
    assert_eq!(tokens.image_input, Some(50));
    // 100 - 缓存 20 - 非缓存图像 50；文本输入不含任何图像 token。
    assert_eq!(tokens.text_input, Some(30));
    assert_eq!(tokens.text_output, Some(5));
}

#[test]
fn responses_tool_usage_is_merged_without_reusing_base_counts() {
    let tokens = response_usage(&json!({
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
    }))
    .unwrap();
    // Tool usage is separate from base usage: 100 base + 80 tool input.
    assert_eq!(tokens.input, Some(180));
    assert_eq!(tokens.text_output, Some(20));
    assert_eq!(tokens.image_input, Some(64));
    assert_eq!(tokens.cached_image_input, Some(16));
    assert_eq!(tokens.image_output, Some(300));
}

#[test]
fn responses_tool_image_dimensions_accumulate_with_base_usage() {
    let tokens = response_usage(&json!({
        "type": "response.completed",
        "response": {
            "usage": {
                "input_tokens": 100,
                "input_tokens_details": {
                    "text_tokens": 40,
                    "image_tokens": 60,
                    "cached_tokens": 20,
                    "cached_tokens_details": {"cached_image_tokens": 10}
                },
                "output_tokens": 50,
                "output_tokens_details": {"text_tokens": 5, "image_tokens": 45},
                "total_tokens": 150
            },
            "tool_usage": {"image_gen": {
                "input_tokens": 80,
                "input_tokens_details": {"image_tokens": 80},
                "output_tokens": 300,
                "cached_tokens_details": {"cached_image_tokens": 16}
            }}
        }
    }))
    .unwrap();
    assert_eq!(tokens.image_input, Some(114));
    assert_eq!(tokens.cached_image_input, Some(26));
    assert_eq!(tokens.image_output, Some(345));
    assert_eq!(tokens.text_input, Some(30));
    assert_eq!(tokens.text_output, Some(5));
    assert_eq!(tokens.input, Some(180));
    assert_eq!(tokens.output, Some(350));
}

#[test]
fn cached_image_without_a_cached_total_is_excluded_from_text_input() {
    let tokens = UsageTokens::from_json(&json!({
        "input_tokens": 100,
        "input_tokens_details": {"image_tokens": 60},
        "cached_tokens_details": {"cached_image_tokens": 10},
        "output_tokens": 5,
        "total_tokens": 105
    }))
    .unwrap();
    assert_eq!(tokens.cached_image_input, Some(10));
    assert_eq!(tokens.image_input, Some(50));
    assert_eq!(tokens.text_input, Some(40));
    assert_eq!(tokens.text_output, Some(5));
}

#[test]
fn omitted_tool_usage_leaves_image_dimensions_null() {
    let tokens = response_usage(&json!({
        "type": "response.completed",
        "response": {"usage": {"input_tokens": 100, "output_tokens": 20}}
    }))
    .unwrap();
    assert_eq!(tokens.image_input, None);
    assert_eq!(tokens.image_output, None);
    assert_eq!(tokens.cached_image_input, None);
    assert_eq!(tokens.text_output, Some(20));
}

fn test_facts() -> ForwardingFacts {
    ForwardingFacts {
        request_id: "req".into(),
        downstream_key_id: "key".into(),
        prompt_cache_key: None,
        endpoint: "/v1/chat/completions".into(),
        requested_model: "gpt-5".into(),
        resolved_model: Some("gpt-5".into()),
        upstream_id: Some("upstream".into()),
        egress_proxy_id: None,
        upstream_model: Some("gpt-5".into()),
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
        affinity_epoch: None,
        affinity_generation: None,
        affinity_source: None,
        affinity_upstream_id: None,
        response_bytes_upstream: None,
        response_bytes_decoded: None,
        response_content_encoding_upstream: None,
        response_content_encoding_downstream: None,
        response_compression_mode: None,
        attempt_ttfb: None,
        attempt_duration: None,
        ttft: None,
        duration: Duration::ZERO,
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

type Seen = Arc<Mutex<Option<(Outcome, Option<u64>)>>>;

#[test]
fn missing_expected_usage_marks_upstream_soft_error() {
    let seen: Arc<Mutex<Option<(Outcome, Option<ErrorClass>, Option<String>)>>> =
        Arc::new(Mutex::new(None));
    let captured = seen.clone();
    let mut observation = observation(&Arc::new(Mutex::new(None)));
    observation.observer = Some(Arc::new(move |facts: &ForwardingFacts| {
        *captured.lock().expect("observer lock") = Some((
            facts.outcome,
            facts.error_class.clone(),
            facts.error_code.clone(),
        ));
    }));
    observation.facts.usage_expected = true;
    observation.facts.stream_events_seen = true;
    drop(observation);

    let (outcome, class, code) = seen.lock().expect("observer lock").clone().expect("facts");
    assert_eq!(outcome, Outcome::UpstreamError);
    assert_eq!(class, Some(ErrorClass::UpstreamSoftError));
    assert_eq!(code.as_deref(), Some("usage_missing"));
}

#[test]
fn missing_usage_without_expectation_stays_success() {
    for (usage_expected, stream_events_seen, usage) in [
        (false, true, None),
        (true, false, None),
        (true, true, Some(UsageTokens::default())),
    ] {
        let seen = Arc::new(Mutex::new(None));
        let captured = seen.clone();
        let mut observation = observation(&Arc::new(Mutex::new(None)));
        observation.observer = Some(Arc::new(move |facts: &ForwardingFacts| {
            *captured.lock().expect("observer lock") =
                Some((facts.outcome, facts.error_class.clone()));
        }));
        observation.facts.usage_expected = usage_expected;
        observation.facts.stream_events_seen = stream_events_seen;
        observation.facts.usage = usage;
        drop(observation);

        let (outcome, class) = seen.lock().expect("observer lock").clone().expect("facts");
        assert_eq!(outcome, Outcome::Success);
        assert_eq!(class, None);
    }
}

fn capture(seen: &Seen) -> ForwardingObserver {
    let seen = seen.clone();
    Arc::new(move |facts: &ForwardingFacts| {
        *seen.lock().expect("observer lock") =
            Some((facts.outcome, facts.usage.and_then(|usage| usage.total)));
    })
}

fn observation(seen: &Seen) -> Observation {
    Observation {
        facts: test_facts(),
        started: Instant::now(),
        attempt_started: None,
        observer: Some(capture(seen)),
        live: None,
    }
}

#[test]
fn fail_with_upstream_keeps_detail_separate_from_gateway_class() {
    let seen: Seen = Arc::new(Mutex::new(None));
    let mut observation = observation(&seen);
    observation.fail_with_upstream(
        ErrorClass::UpstreamStreamError,
        Some(UpstreamErrorDetail {
            code: Some("gateway_concurrency_limit".into()),
            kind: Some("rate_limit_error".into()),
            message: Some("Concurrency limit exceeded for user, please retry later".into()),
        }),
    );
    assert_eq!(
        observation.facts.error_class,
        Some(ErrorClass::UpstreamStreamError)
    );
    assert_eq!(
        observation.facts.error_message.as_deref(),
        Some("upstream stream failed")
    );
    assert_eq!(
        observation.facts.upstream_error_code.as_deref(),
        Some("gateway_concurrency_limit")
    );
    assert_eq!(
        observation.facts.upstream_error_type.as_deref(),
        Some("rate_limit_error")
    );
}

#[test]
fn transient_200_json_error_stays_retryable_without_failing_the_request() {
    let seen: Seen = Arc::new(Mutex::new(None));
    let mut observation = observation(&seen);
    let mut prefix = Vec::new();
    let mut headers = HeaderMap::new();
    let value = json!({
        "error": {"code": "server_error", "message": "try again", "type": "server_error"}
    });
    let failure = super::gate::apply_inspection(
        &mut prefix,
        &mut headers,
        Some(&value),
        &mut observation,
        Kind::Chat,
        StatusCode::OK,
        false,
    )
    .expect_err("transient 200 error must retry");
    assert!(failure.retry);
    assert_eq!(observation.facts.outcome, Outcome::Success);
    assert_eq!(observation.facts.error_class, None);
    assert_eq!(
        observation.facts.upstream_error_code.as_deref(),
        Some("server_error")
    );
    observation.set_upstream_error(None);
    assert_eq!(observation.facts.upstream_error_code, None);
    assert_eq!(observation.facts.upstream_error_type, None);
    assert_eq!(observation.facts.upstream_error_message, None);
}

/// Reads every chunk the mock upstream sends (the body itself never ends)
/// and then drops the response, like a client closing after that last chunk.
async fn close_after_chunks_with(
    mode: Mode,
    chunks: &'static [&'static [u8]],
) -> (Outcome, Option<u64>) {
    let seen: Seen = Arc::new(Mutex::new(None));
    let upstream = Body::from_stream(
        stream::iter(
            chunks
                .iter()
                .map(|chunk| Ok::<Bytes, std::io::Error>(Bytes::from_static(chunk))),
        )
        .chain(stream::pending()),
    );
    let mut data = observed_body(
        upstream,
        observation(&seen),
        Some(Scanner::new(mode)),
        false,
        None,
        Arc::new(AtomicU64::new(0)),
        0,
        true,
        None,
    )
    .into_data_stream();
    for _ in 0..chunks.len() {
        let frame = data.next().await.expect("chunk").expect("body item");
        assert!(!frame.is_empty());
    }
    drop(data);
    seen.lock().expect("observer lock").expect("observer ran")
}

async fn close_after_chunks(chunks: &'static [&'static [u8]]) -> (Outcome, Option<u64>) {
    close_after_chunks_with(Mode::Chat, chunks).await
}

#[tokio::test]
async fn client_close_after_terminal_event_is_a_completed_request() {
    // Real OpenAI stream shape: the final choice delta, then a separate
    // usage chunk with an empty `choices` array, then `[DONE]`.
    let (outcome, total) = close_after_chunks(&[
            b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"},\"finish_reason\":\"stop\"}],\"usage\":null}\n\n",
            b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":2,\"completion_tokens\":1,\"total_tokens\":3}}\n\n",
            b"data: [DONE]\n\n",
        ])
        .await;
    assert_eq!(outcome, Outcome::Success);
    assert_eq!(total, Some(3));
}

#[tokio::test]
async fn client_close_after_done_without_usage_is_a_completed_request() {
    // Upstreams that do not report usage still end the stream with `[DONE]`.
    let (outcome, total) = close_after_chunks(&[
        b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"},\"finish_reason\":\"stop\"}]}\n\n",
        b"data: [DONE]\n\n",
    ])
    .await;
    assert_eq!(outcome, Outcome::Success);
    assert_eq!(total, None);
}

#[tokio::test]
async fn completed_stream_without_expected_usage_is_soft_error() {
    let seen: Arc<Mutex<Option<(Outcome, Option<ErrorClass>, Option<String>)>>> =
        Arc::new(Mutex::new(None));
    let captured = seen.clone();
    let mut observation = observation(&Arc::new(Mutex::new(None)));
    observation.observer = Some(Arc::new(move |facts: &ForwardingFacts| {
        *captured.lock().expect("observer lock") = Some((
            facts.outcome,
            facts.error_class.clone(),
            facts.error_code.clone(),
        ));
    }));
    observation.facts.usage_expected = true;
    let upstream = Body::from_stream(stream::iter([
        Ok::<Bytes, std::io::Error>(Bytes::from_static(
            b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"},\"finish_reason\":\"stop\"}]}\n\n",
        )),
        Ok(Bytes::from_static(b"data: [DONE]\n\n")),
    ]));
    let mut data = observed_body(
        upstream,
        observation,
        Some(Scanner::new(Mode::Chat)),
        false,
        None,
        Arc::new(AtomicU64::new(0)),
        0,
        true,
        None,
    )
    .into_data_stream();
    while data.next().await.is_some() {}

    let (outcome, class, code) = seen.lock().expect("observer lock").clone().expect("facts");
    assert_eq!(outcome, Outcome::UpstreamError);
    assert_eq!(class, Some(ErrorClass::UpstreamSoftError));
    assert_eq!(code.as_deref(), Some("usage_missing"));
}

#[tokio::test]
async fn client_close_before_terminal_event_stays_a_disconnect() {
    let (outcome, total) =
        close_after_chunks(&[b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n"]).await;
    assert_eq!(outcome, Outcome::ClientDisconnected);
    assert_eq!(total, None);
}

#[tokio::test]
async fn one_finished_choice_does_not_end_a_multi_choice_stream() {
    // `n > 1`: choice 0 finished while choice 1 is still streaming and no
    // final usage chunk has arrived, so a close here is partial delivery.
    let (outcome, _) = close_after_chunks(&[
            b"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"a\"},\"finish_reason\":null},{\"index\":1,\"delta\":{\"content\":\"b\"},\"finish_reason\":null}]}\n\n",
            b"data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"},{\"index\":1,\"delta\":{\"content\":\"c\"},\"finish_reason\":null}]}\n\n",
        ])
        .await;
    assert_eq!(outcome, Outcome::ClientDisconnected);
}

#[tokio::test]
async fn client_close_after_responses_completed_is_a_completed_request() {
    let (outcome, total) = close_after_chunks_with(
            Mode::Responses,
            &[
                b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\n",
                b"data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":2,\"output_tokens\":1,\"total_tokens\":3}}}\n\n",
            ],
        )
        .await;
    assert_eq!(outcome, Outcome::Success);
    assert_eq!(total, Some(3));
}

#[tokio::test]
async fn terminal_scanned_before_commit_survives_into_the_body_reader() {
    let seen: Seen = Arc::new(Mutex::new(None));
    let mut scanner = Scanner::new(Mode::Chat);
    scanner.scan(
            b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":2,\"completion_tokens\":1,\"total_tokens\":3}}\n\n",
            true,
        );
    assert!(scanner.terminal);
    let body = Body::from_stream(stream::pending::<Result<Bytes, std::io::Error>>());
    drop(observed_body(
        body,
        observation(&seen),
        Some(scanner),
        true,
        None,
        Arc::new(AtomicU64::new(0)),
        0,
        true,
        None,
    ));
    let (outcome, _) = seen.lock().expect("observer lock").expect("observer ran");
    assert_eq!(outcome, Outcome::Success);
}
