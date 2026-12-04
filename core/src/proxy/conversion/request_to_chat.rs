use super::{ConversionError, object};
use serde_json::{Map, Value, json};

fn input_parts(value: &Value, param: &str, assistant: bool) -> Result<Vec<Value>, ConversionError> {
    let text_type = if assistant {
        "output_text"
    } else {
        "input_text"
    };
    match value {
        Value::String(text) => Ok(vec![json!({"type": text_type, "text": text})]),
        Value::Array(parts) => {
            let mut out = Vec::new();
            for (index, part) in parts.iter().enumerate() {
                let part = object(part, &format!("{param}[{index}]"))?;
                match part.get("type").and_then(Value::as_str) {
                    Some("input_text" | "output_text" | "text") => {
                        let text = part
                            .get("text")
                            .and_then(Value::as_str)
                            .ok_or_else(|| ConversionError::at(format!("{param}[{index}].text")))?;
                        out.push(json!({"type": text_type, "text": text}));
                    }
                    Some("input_image") => {
                        let image =
                            part.get("image_url")
                                .and_then(Value::as_str)
                                .ok_or_else(|| {
                                    ConversionError::at(format!("{param}[{index}].image_url"))
                                })?;
                        let mut value = json!({"type": "image_url", "image_url": {"url": image}});
                        if let Some(detail) = part.get("detail") {
                            value["image_url"]["detail"] = detail.clone();
                        }
                        out.push(value);
                    }
                    Some("input_file" | "input_audio") => {
                        return Err(ConversionError::at(format!("{param}[{index}].type")));
                    }
                    _ => return Err(ConversionError::at(format!("{param}[{index}].type"))),
                }
            }
            Ok(out)
        }
        _ => Err(ConversionError::at(param)),
    }
}

pub(super) fn responses_to_chat(value: &Value) -> Result<Value, ConversionError> {
    let source = object(value, "$")?;
    let mut out = Map::new();
    insert_passthrough_fields(source, &mut out);
    insert_reasoning_options(source, &mut out)?;
    insert_text_format(source, &mut out)?;
    insert_tool_options(source, &mut out)?;
    reject_unsupported_options(source)?;
    out.insert("messages".into(), Value::Array(build_messages(source)?));
    reject_unknown_keys(source)?;
    Ok(Value::Object(out))
}

fn insert_passthrough_fields(source: &Map<String, Value>, out: &mut Map<String, Value>) {
    if let Some(model) = source.get("model") {
        out.insert("model".into(), model.clone());
    }
    if let Some(stream) = source.get("stream") {
        out.insert("stream".into(), stream.clone());
    }
    for key in [
        "temperature",
        "top_p",
        "parallel_tool_calls",
        "metadata",
        "user",
    ] {
        if let Some(value) = source.get(key) {
            out.insert(key.into(), value.clone());
        }
    }
    if let Some(max) = source.get("max_output_tokens") {
        out.insert("max_tokens".into(), max.clone());
    }
}

fn insert_reasoning_options(
    source: &Map<String, Value>,
    out: &mut Map<String, Value>,
) -> Result<(), ConversionError> {
    if let Some(reasoning) = source.get("reasoning") {
        let reasoning = object(reasoning, "reasoning")?;
        if let Some(effort) = reasoning.get("effort") {
            out.insert("reasoning_effort".into(), effort.clone());
        }
        for key in reasoning.keys() {
            if !matches!(key.as_str(), "effort" | "summary") {
                return Err(ConversionError::at(format!("reasoning.{key}")));
            }
        }
    }
    Ok(())
}

fn insert_text_format(
    source: &Map<String, Value>,
    out: &mut Map<String, Value>,
) -> Result<(), ConversionError> {
    if let Some(text) = source.get("text") {
        let text = object(text, "text")?;
        if let Some(format) = text.get("format") {
            out.insert(
                "response_format".into(),
                chat_format_from_responses(format)?,
            );
        }
        for key in text.keys() {
            if key != "format" {
                return Err(ConversionError::at(format!("text.{key}")));
            }
        }
    }
    Ok(())
}

fn insert_tool_options(
    source: &Map<String, Value>,
    out: &mut Map<String, Value>,
) -> Result<(), ConversionError> {
    if let Some(tools) = source.get("tools") {
        out.insert("tools".into(), chat_tools(tools)?);
    }
    if let Some(choice) = source.get("tool_choice") {
        out.insert("tool_choice".into(), chat_tool_choice(choice)?);
    }
    Ok(())
}

fn reject_unsupported_options(source: &Map<String, Value>) -> Result<(), ConversionError> {
    match source.get("store") {
        None | Some(Value::Bool(false)) => {}
        Some(Value::Bool(true)) => return Err(ConversionError::at("store")),
        Some(_) => return Err(ConversionError::at("store")),
    }
    for key in [
        "previous_response_id",
        "conversation",
        "prompt",
        "background",
    ] {
        if source.get(key).is_some_and(|value| !value.is_null()) {
            return Err(ConversionError::at(key));
        }
    }
    if source
        .get("truncation")
        .is_some_and(|value| !value.is_null())
    {
        return Err(ConversionError::at("truncation"));
    }
    Ok(())
}

fn build_messages(source: &Map<String, Value>) -> Result<Vec<Value>, ConversionError> {
    let mut messages: Vec<Value> = Vec::new();
    let mut pending_calls: Vec<Value> = Vec::new();
    let mut pending_reasoning = String::new();
    if let Some(instructions) = source.get("instructions").and_then(Value::as_str) {
        messages.push(json!({"role": "system", "content": instructions}));
    }
    match source.get("input") {
        Some(Value::String(text)) => messages.push(json!({"role": "user", "content": text})),
        Some(Value::Array(items)) => {
            for (index, item) in items.iter().enumerate() {
                let path = format!("input[{index}]");
                let item = object(item, &path)?;
                let mut kind = item.get("type").and_then(Value::as_str);
                if kind.is_none() && item.get("role").is_some() {
                    kind = Some("message");
                }
                match kind {
                    Some("message") => push_message_item(
                        item,
                        &path,
                        &mut messages,
                        &mut pending_calls,
                        &mut pending_reasoning,
                    )?,
                    Some("function_call") => push_function_call(item, &path, &mut pending_calls)?,
                    Some("function_call_output") => {
                        flush_calls(&mut messages, &mut pending_calls, &mut pending_reasoning);
                        push_function_output(item, &path, &mut messages)?;
                    }
                    Some("reasoning") => push_reasoning(item, &mut pending_reasoning),
                    _ => return Err(ConversionError::at(format!("{path}.type"))),
                }
            }
            flush_calls(&mut messages, &mut pending_calls, &mut pending_reasoning);
        }
        None => {}
        Some(_) => return Err(ConversionError::at("input")),
    }
    Ok(messages)
}

fn push_message_item(
    item: &Map<String, Value>,
    path: &str,
    messages: &mut Vec<Value>,
    pending_calls: &mut Vec<Value>,
    pending_reasoning: &mut String,
) -> Result<(), ConversionError> {
    flush_calls(messages, pending_calls, pending_reasoning);
    let role = item
        .get("role")
        .and_then(Value::as_str)
        .ok_or_else(|| ConversionError::at(format!("{path}.role")))?;
    let assistant = role == "assistant";
    let content = input_parts(
        item.get("content")
            .ok_or_else(|| ConversionError::at(format!("{path}.content")))?,
        &format!("{path}.content"),
        assistant,
    )?;
    let mut message = json!({"role": role});
    if assistant && content.len() == 1 && content[0].get("text").is_some() {
        message["content"] = content[0]["text"].clone();
    } else {
        message["content"] = Value::Array(content);
    }
    if assistant && !pending_reasoning.is_empty() {
        message["reasoning_content"] = Value::String(std::mem::take(pending_reasoning));
    }
    messages.push(message);
    Ok(())
}

fn push_function_call(
    item: &Map<String, Value>,
    path: &str,
    pending_calls: &mut Vec<Value>,
) -> Result<(), ConversionError> {
    let call_id = item
        .get("call_id")
        .and_then(Value::as_str)
        .ok_or_else(|| ConversionError::at(format!("{path}.call_id")))?;
    let name = item
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| ConversionError::at(format!("{path}.name")))?;
    let arguments = item
        .get("arguments")
        .and_then(Value::as_str)
        .unwrap_or_default();
    pending_calls.push(json!({
        "id": call_id,
        "type": "function",
        "function": {"name": name, "arguments": arguments},
    }));
    Ok(())
}

fn push_function_output(
    item: &Map<String, Value>,
    path: &str,
    messages: &mut Vec<Value>,
) -> Result<(), ConversionError> {
    let call_id = item
        .get("call_id")
        .and_then(Value::as_str)
        .ok_or_else(|| ConversionError::at(format!("{path}.call_id")))?;
    let output = item
        .get("output")
        .ok_or_else(|| ConversionError::at(format!("{path}.output")))?;
    let (text, media) = tool_output(output, &format!("{path}.output"))?;
    let content = if text.is_empty() {
        format!("Attached media from tool call {call_id}.")
    } else {
        text
    };
    messages.push(json!({
        "role": "tool",
        "tool_call_id": call_id,
        "content": content,
    }));
    if !media.is_empty() {
        let mut parts = vec![json!({
            "type": "text",
            "text": format!("Image from tool call {call_id}:"),
        })];
        parts.extend(media);
        messages.push(json!({"role": "user", "content": parts}));
    }
    Ok(())
}

fn push_reasoning(item: &Map<String, Value>, pending_reasoning: &mut String) {
    if let Some(text) = reasoning_text(item) {
        if !pending_reasoning.is_empty() {
            pending_reasoning.push('\n');
        }
        pending_reasoning.push_str(&text);
    }
}

fn reject_unknown_keys(source: &Map<String, Value>) -> Result<(), ConversionError> {
    // 显式允许的安全忽略字段。
    for key in ["include", "prompt_cache_key"] {
        if source.contains_key(key) {}
    }
    for key in source.keys() {
        if !matches!(
            key.as_str(),
            "model"
                | "input"
                | "instructions"
                | "stream"
                | "max_output_tokens"
                | "temperature"
                | "top_p"
                | "tools"
                | "tool_choice"
                | "parallel_tool_calls"
                | "metadata"
                | "user"
                | "reasoning"
                | "text"
                | "store"
                | "include"
                | "prompt_cache_key"
                | "previous_response_id"
                | "conversation"
                | "prompt"
                | "background"
                | "truncation"
        ) {
            return Err(ConversionError::at(key));
        }
    }
    Ok(())
}

fn flush_calls(messages: &mut Vec<Value>, calls: &mut Vec<Value>, reasoning: &mut String) {
    if calls.is_empty() {
        return;
    }
    let mut message = json!({"role": "assistant", "content": "", "tool_calls": calls});
    if !reasoning.is_empty() {
        message["reasoning_content"] = Value::String(std::mem::take(reasoning));
    }
    messages.push(message);
    calls.clear();
}

fn reasoning_text(item: &Map<String, Value>) -> Option<String> {
    for key in ["content", "summary"] {
        if let Some(Value::Array(parts)) = item.get(key) {
            let text = parts
                .iter()
                .filter_map(|part| {
                    part.get("text")
                        .or_else(|| part.get("reasoning_text"))
                        .or_else(|| part.get("summary_text"))
                        .and_then(Value::as_str)
                })
                .collect::<Vec<_>>()
                .join("\n");
            if !text.is_empty() {
                return Some(text);
            }
        }
    }
    None
}

fn tool_output(value: &Value, param: &str) -> Result<(String, Vec<Value>), ConversionError> {
    match value {
        Value::String(text) => Ok((text.clone(), Vec::new())),
        Value::Array(parts) => {
            let mut text = Vec::new();
            let mut media = Vec::new();
            for (index, part) in parts.iter().enumerate() {
                let path = format!("{param}[{index}]");
                let part = object(part, &path)?;
                match part.get("type").and_then(Value::as_str) {
                    Some("input_text" | "output_text" | "text") => {
                        if let Some(value) = part.get("text").and_then(Value::as_str) {
                            text.push(value);
                        }
                    }
                    Some("input_image") => {
                        let image = part
                            .get("image_url")
                            .and_then(Value::as_str)
                            .ok_or_else(|| ConversionError::at(format!("{path}.image_url")))?;
                        let mut value = json!({"type": "image_url", "image_url": {"url": image}});
                        if let Some(detail) = part.get("detail") {
                            value["image_url"]["detail"] = detail.clone();
                        }
                        media.push(value);
                    }
                    Some("input_file" | "input_audio" | "input_video") => {
                        return Err(ConversionError::at(format!("{path}.type")));
                    }
                    _ => return Err(ConversionError::at(format!("{path}.type"))),
                }
            }
            Ok((text.join("\n"), media))
        }
        _ => Err(ConversionError::at(param)),
    }
}

fn chat_tools(value: &Value) -> Result<Value, ConversionError> {
    let Value::Array(tools) = value else {
        return Err(ConversionError::at("tools"));
    };
    let mut out = Vec::new();
    for (index, tool) in tools.iter().enumerate() {
        let path = format!("tools[{index}]");
        let tool = object(tool, &path)?;
        if tool.get("type").and_then(Value::as_str) != Some("function") {
            return Err(ConversionError::at(format!("{path}.type")));
        }
        let name = tool
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| ConversionError::at(format!("{path}.name")))?;
        let mut function = Map::new();
        function.insert("name".into(), Value::String(name.into()));
        for key in ["description", "parameters", "strict"] {
            if let Some(value) = tool.get(key) {
                function.insert(key.into(), value.clone());
            }
        }
        out.push(json!({"type": "function", "function": function}));
    }
    Ok(Value::Array(out))
}

fn chat_tool_choice(value: &Value) -> Result<Value, ConversionError> {
    match value {
        Value::String(choice) if matches!(choice.as_str(), "auto" | "none" | "required") => {
            Ok(value.clone())
        }
        Value::Object(choice) => {
            if choice.get("type").and_then(Value::as_str) != Some("function") {
                return Err(ConversionError::at("tool_choice.type"));
            }
            let name = choice
                .get("name")
                .and_then(Value::as_str)
                .or_else(|| choice.get("function")?.get("name").and_then(Value::as_str))
                .ok_or_else(|| ConversionError::at("tool_choice.name"))?;
            Ok(json!({"type": "function", "function": {"name": name}}))
        }
        _ => Err(ConversionError::at("tool_choice")),
    }
}

fn chat_format_from_responses(value: &Value) -> Result<Value, ConversionError> {
    let format = object(value, "text.format")?;
    match format.get("type").and_then(Value::as_str) {
        Some("text" | "json_object") => Ok(json!({"type": format["type"]})),
        Some("json_schema") => {
            let mut inner = Map::new();
            for key in ["name", "schema", "strict"] {
                if let Some(value) = format.get(key) {
                    inner.insert(key.into(), value.clone());
                }
            }
            Ok(json!({"type": "json_schema", "json_schema": inner}))
        }
        _ => Err(ConversionError::at("text.format.type")),
    }
}
