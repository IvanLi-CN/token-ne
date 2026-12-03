use super::{ConversionError, object};
use serde_json::{Map, Value, json};
use uuid::Uuid;

pub(super) fn chat_response_to_responses(value: &Value) -> Result<Value, ConversionError> {
    let source = object(value, "$")?;
    let choice = source
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .ok_or_else(|| ConversionError::at("choices"))?;
    let choice = object(choice, "choices[0]")?;
    let message = object(
        choice
            .get("message")
            .ok_or_else(|| ConversionError::at("choices[0].message"))?,
        "choices[0].message",
    )?;
    let mut output = Vec::new();
    if let Some(reasoning) = message.get("reasoning_content").and_then(Value::as_str)
        && !reasoning.is_empty()
    {
        output.push(json!({
            "id": format!("rs_{}", Uuid::now_v7().simple()),
            "type": "reasoning",
            "summary": [{"type": "summary_text", "text": reasoning}],
        }));
    }
    let content = message
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let refusal = message.get("refusal").and_then(Value::as_str);
    if !content.is_empty() || refusal.is_some() {
        let part = refusal.map_or_else(
            || json!({"type": "output_text", "text": content, "annotations": []}),
            |refusal| json!({"type": "refusal", "refusal": refusal}),
        );
        output.push(json!({
            "id": format!("msg_{}", Uuid::now_v7().simple()),
            "type": "message",
            "status": "completed",
            "role": "assistant",
            "content": [part],
        }));
    }
    if let Some(Value::Array(calls)) = message.get("tool_calls") {
        for call in calls {
            let call = object(call, "choices[0].message.tool_calls[]")?;
            let function = call.get("function").and_then(Value::as_object);
            output.push(json!({
                "id": format!("fc_{}", Uuid::now_v7().simple()),
                "type": "function_call",
                "status": "completed",
                "call_id": call.get("id").and_then(Value::as_str).unwrap_or_default(),
                "name": function.and_then(|f| f.get("name")).and_then(Value::as_str).unwrap_or_default(),
                "arguments": function.and_then(|f| f.get("arguments")).and_then(Value::as_str).unwrap_or_default(),
            }));
        }
    }
    let finish = choice.get("finish_reason").and_then(Value::as_str);
    let (status, incomplete) = match finish {
        Some("length") => ("incomplete", Some(json!({"reason": "max_output_tokens"}))),
        Some("content_filter") => ("incomplete", Some(json!({"reason": "content_filter"}))),
        _ => ("completed", None),
    };
    let mut out = json!({
        "id": source.get("id").and_then(Value::as_str).unwrap_or("resp_unknown"),
        "object": "response",
        "created_at": source.get("created").and_then(Value::as_u64).unwrap_or_default(),
        "status": status,
        "model": source.get("model").cloned().unwrap_or(Value::Null),
        "output": output,
        "usage": responses_usage(source.get("usage")),
    });
    if let Some(incomplete) = incomplete {
        out["incomplete_details"] = incomplete;
    }
    Ok(out)
}

pub(super) fn responses_response_to_chat(value: &Value) -> Result<Value, ConversionError> {
    let source = object(value, "$")?;
    let mut content = String::new();
    let mut reasoning = String::new();
    let mut tool_calls = Vec::new();
    if let Some(items) = source.get("output").and_then(Value::as_array) {
        for item in items {
            let Some(item) = item.as_object() else {
                continue;
            };
            match item.get("type").and_then(Value::as_str) {
                Some("message") => {
                    if let Some(parts) = item.get("content").and_then(Value::as_array) {
                        for part in parts {
                            if let Some(text) = part.get("text").and_then(Value::as_str) {
                                content.push_str(text);
                            }
                        }
                    }
                }
                Some("reasoning") => {
                    if let Some(parts) = item.get("summary").and_then(Value::as_array) {
                        for part in parts {
                            if let Some(text) = part.get("text").and_then(Value::as_str) {
                                if !reasoning.is_empty() {
                                    reasoning.push('\n');
                                }
                                reasoning.push_str(text);
                            }
                        }
                    }
                }
                Some("function_call") => {
                    tool_calls.push(json!({
                        "id": item.get("call_id").and_then(Value::as_str).unwrap_or_default(),
                        "type": "function",
                        "function": {
                            "name": item.get("name").and_then(Value::as_str).unwrap_or_default(),
                            "arguments": item.get("arguments").and_then(Value::as_str).unwrap_or_default(),
                        },
                    }));
                }
                _ => {}
            }
        }
    }
    let finish = match source.get("status").and_then(Value::as_str) {
        Some("incomplete") => match source
            .get("incomplete_details")
            .and_then(|details| details.get("reason"))
            .and_then(Value::as_str)
        {
            Some("content_filter") => "content_filter",
            _ => "length",
        },
        _ if !tool_calls.is_empty() => "tool_calls",
        _ => "stop",
    };
    let mut message = json!({"role": "assistant", "content": content});
    if !reasoning.is_empty() {
        message["reasoning_content"] = Value::String(reasoning);
    }
    if !tool_calls.is_empty() {
        message["tool_calls"] = Value::Array(tool_calls);
    }
    Ok(json!({
        "id": source.get("id").and_then(Value::as_str).unwrap_or("chatcmpl-unknown"),
        "object": "chat.completion",
        "created": source.get("created_at").and_then(Value::as_u64).unwrap_or_default(),
        "model": source.get("model").cloned().unwrap_or(Value::Null),
        "choices": [{"index": 0, "message": message, "finish_reason": finish}],
        "usage": chat_usage(source.get("usage")),
    }))
}

pub(super) fn responses_usage(value: Option<&Value>) -> Value {
    let Some(usage) = value.and_then(Value::as_object) else {
        return Value::Null;
    };
    let mut out = Map::new();
    if let Some(input) = usage.get("prompt_tokens") {
        out.insert("input_tokens".into(), input.clone());
    }
    if let Some(output) = usage.get("completion_tokens") {
        out.insert("output_tokens".into(), output.clone());
    }
    if let Some(total) = usage.get("total_tokens") {
        out.insert("total_tokens".into(), total.clone());
    }
    if let Some(details) = usage.get("prompt_tokens_details") {
        out.insert("input_tokens_details".into(), details.clone());
    }
    if let Some(details) = usage.get("completion_tokens_details") {
        out.insert("output_tokens_details".into(), details.clone());
    }
    Value::Object(out)
}

pub(super) fn chat_usage(value: Option<&Value>) -> Value {
    let Some(usage) = value.and_then(Value::as_object) else {
        return Value::Null;
    };
    let mut out = Map::new();
    if let Some(input) = usage.get("input_tokens") {
        out.insert("prompt_tokens".into(), input.clone());
    }
    if let Some(output) = usage.get("output_tokens") {
        out.insert("completion_tokens".into(), output.clone());
    }
    if let Some(total) = usage.get("total_tokens") {
        out.insert("total_tokens".into(), total.clone());
    }
    if let Some(details) = usage.get("input_tokens_details") {
        out.insert("prompt_tokens_details".into(), details.clone());
    }
    if let Some(details) = usage.get("output_tokens_details") {
        out.insert("completion_tokens_details".into(), details.clone());
    }
    Value::Object(out)
}
