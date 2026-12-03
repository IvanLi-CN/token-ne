use super::*;
use serde_json::json;

#[test]
fn responses_tool_media_is_hoisted_not_stringified() {
    let input = json!({
        "model": "deepseek",
        "stream": true,
        "instructions": "be brief",
        "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "look"}]},
            {"type": "reasoning", "content": [{"type": "reasoning_text", "text": "thinking"}]},
            {"type": "function_call", "call_id": "call_1", "name": "read", "arguments": "{\"path\":\"x\"}"},
            {"type": "function_call_output", "call_id": "call_1", "output": [
                {"type": "input_text", "text": "Read image file"},
                {"type": "input_image", "image_url": "data:image/png;base64,AAAA"}
            ]}
        ],
        "max_output_tokens": 100,
        "reasoning": {"effort": "high", "summary": "auto"},
        "store": false,
        "include": ["reasoning.encrypted_content"],
        "prompt_cache_key": "c1"
    });
    let out = request(&input, Direction::ResponsesToChat).unwrap();
    assert_eq!(out["max_tokens"], 100);
    assert_eq!(out["reasoning_effort"], "high");
    assert!(out.get("prompt_cache_key").is_none());
    let messages = out["messages"].as_array().unwrap();
    let assistant = messages
        .iter()
        .find(|m| m["role"] == "assistant" && m.get("tool_calls").is_some())
        .unwrap();
    assert_eq!(assistant["reasoning_content"], "thinking");
    let tool = messages.iter().find(|m| m["role"] == "tool").unwrap();
    assert_eq!(tool["content"], "Read image file");
    let hoisted = messages
        .iter()
        .find(|m| {
            m["role"] == "user"
                && m["content"]
                    .as_array()
                    .is_some_and(|parts| parts.iter().any(|part| part["type"] == "image_url"))
        })
        .unwrap();
    assert_eq!(hoisted["content"][1]["type"], "image_url");
}

#[test]
fn stateful_responses_fields_fail_loudly() {
    let request = json!({"model":"m","input":"hi","previous_response_id":"resp_1"});
    assert_eq!(
        super::request(&request, Direction::ResponsesToChat)
            .unwrap_err()
            .param,
        "previous_response_id"
    );
    let request = json!({"model":"m","input":"hi","store":true});
    assert_eq!(
        super::request(&request, Direction::ResponsesToChat)
            .unwrap_err()
            .param,
        "store"
    );
}

#[test]
fn chat_request_maps_tool_calls_and_results() {
    let request = json!({
        "model": "m",
        "messages": [
            {"role": "assistant", "content": "", "tool_calls": [
                {"id": "call_1", "type": "function", "function": {"name": "read", "arguments": "{}"}}
            ]},
            {"role": "tool", "tool_call_id": "call_1", "content": "ok"}
        ],
        "max_tokens": 10
    });
    let out = super::request(&request, Direction::ChatToResponses).unwrap();
    assert_eq!(out["max_output_tokens"], 10);
    let input = out["input"].as_array().unwrap();
    assert!(
        input
            .iter()
            .any(|item| item["type"] == "function_call" && item["call_id"] == "call_1")
    );
    assert!(
        input
            .iter()
            .any(|item| item["type"] == "function_call_output" && item["call_id"] == "call_1")
    );
}

#[test]
fn non_stream_responses_round_trip() {
    let chat = json!({
        "id": "chatcmpl-1",
        "object": "chat.completion",
        "created": 1,
        "model": "m",
        "choices": [{"index": 0, "message": {"role": "assistant", "content": "hi", "reasoning_content": "why"}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}
    });
    let responses = super::response(&chat, Direction::ChatToResponses).unwrap();
    assert_eq!(responses["status"], "completed");
    assert_eq!(responses["usage"]["input_tokens"], 10);
    assert!(
        responses["output"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["type"] == "message")
    );
    let back = super::response(&responses, Direction::ResponsesToChat).unwrap();
    assert_eq!(back["choices"][0]["message"]["content"], "hi");
    assert_eq!(back["usage"]["prompt_tokens"], 10);
}

#[test]
fn chat_sse_becomes_responses_events() {
    let mut converter = StreamConverter::new(Direction::ChatToResponses);
    let first = converter
            .feed(b"data: {\"id\":\"chatcmpl-1\",\"created\":1,\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"he\"},\"finish_reason\":null}]}\n\n")
            .unwrap();
    let second = converter
            .feed(b"data: {\"id\":\"chatcmpl-1\",\"created\":1,\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"llo\"},\"finish_reason\":null}]}\n\ndata: {\"id\":\"chatcmpl-1\",\"created\":1,\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":2,\"total_tokens\":12}}\n\n")
            .unwrap();
    let end = converter.feed(b"data: [DONE]\n\n").unwrap();
    let text = String::from_utf8([first, second, end].concat()).unwrap();
    assert!(text.contains("response.created"));
    assert!(text.contains("response.output_text.delta"));
    assert!(text.contains("hello"));
    assert!(text.contains("response.completed"));
    assert!(text.contains("input_tokens"));
    assert!(text.contains("sequence_number"));
}

#[test]
fn responses_sse_becomes_chat_chunks() {
    let mut converter = StreamConverter::new(Direction::ResponsesToChat);
    let out = converter
            .feed(b"data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"created_at\":1,\"model\":\"m\"}}\n\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":10,\"output_tokens\":2,\"total_tokens\":12}}}\n\n")
            .unwrap();
    let text = String::from_utf8(out).unwrap();
    assert!(text.contains("chat.completion.chunk"));
    assert!(text.contains("hi"));
    assert!(text.contains("[DONE]"));
    assert!(text.contains("prompt_tokens"));
}
