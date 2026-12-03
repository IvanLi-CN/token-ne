use super::{ConversionError, object};
use serde_json::{Map, Value, json};

fn chat_parts_to_responses(value: &Value, param: &str) -> Result<Vec<Value>, ConversionError> {
    match value {
        Value::String(text) => Ok(vec![json!({"type": "input_text", "text": text})]),
        Value::Array(parts) => {
            let mut out = Vec::new();
            for (index, part) in parts.iter().enumerate() {
                let path = format!("{param}[{index}]");
                let part = object(part, &path)?;
                match part.get("type").and_then(Value::as_str) {
                    Some("text" | "input_text" | "output_text") => {
                        let text = part
                            .get("text")
                            .and_then(Value::as_str)
                            .ok_or_else(|| ConversionError::at(format!("{path}.text")))?;
                        out.push(json!({"type": "input_text", "text": text}));
                    }
                    Some("image_url") => {
                        let image = part
                            .get("image_url")
                            .ok_or_else(|| ConversionError::at(format!("{path}.image_url")))?;
                        let url = image
                            .get("url")
                            .and_then(Value::as_str)
                            .or_else(|| image.as_str())
                            .ok_or_else(|| ConversionError::at(format!("{path}.image_url")))?;
                        let mut out_part = json!({"type": "input_image", "image_url": url});
                        if let Some(detail) = image.get("detail").or_else(|| part.get("detail")) {
                            out_part["detail"] = detail.clone();
                        }
                        out.push(out_part);
                    }
                    Some("input_image") => out.push(Value::Object(part.clone())),
                    Some("input_audio" | "input_file" | "audio" | "file") => {
                        return Err(ConversionError::at(format!("{path}.type")));
                    }
                    _ => return Err(ConversionError::at(format!("{path}.type"))),
                }
            }
            Ok(out)
        }
        _ => Err(ConversionError::at(param)),
    }
}

pub(super) fn chat_to_responses(value: &Value) -> Result<Value, ConversionError> {
    let source = object(value, "$")?;
    let mut out = Map::new();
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
    if let Some(max) = source
        .get("max_output_tokens")
        .or_else(|| source.get("max_completion_tokens"))
        .or_else(|| source.get("max_tokens"))
    {
        out.insert("max_output_tokens".into(), max.clone());
    }
    if let Some(format) = source.get("response_format") {
        out.insert("text".into(), json!({"format": responses_format(format)?}));
    }
    if let Some(tools) = source.get("tools") {
        out.insert("tools".into(), responses_tools(tools)?);
    }
    if let Some(choice) = source.get("tool_choice") {
        out.insert("tool_choice".into(), responses_tool_choice(choice)?);
    }
    let mut input = Vec::new();
    let Value::Array(messages) = source
        .get("messages")
        .ok_or_else(|| ConversionError::at("messages"))?
    else {
        return Err(ConversionError::at("messages"));
    };
    for (index, message) in messages.iter().enumerate() {
        let path = format!("messages[{index}]");
        let message = object(message, &path)?;
        let role = message
            .get("role")
            .and_then(Value::as_str)
            .ok_or_else(|| ConversionError::at(format!("{path}.role")))?;
        match role {
            "system" | "developer" | "user" => {
                let parts = chat_parts_to_responses(
                    message
                        .get("content")
                        .ok_or_else(|| ConversionError::at(format!("{path}.content")))?,
                    &format!("{path}.content"),
                )?;
                input.push(json!({"type": "message", "role": role, "content": parts}));
            }
            "assistant" => {
                if let Some(reasoning) = message.get("reasoning_content").and_then(Value::as_str)
                    && !reasoning.is_empty()
                {
                    input.push(json!({
                        "type": "reasoning",
                        "content": [{"type": "reasoning_text", "text": reasoning}],
                    }));
                }
                if let Some(content) = message.get("content")
                    && !content.is_null()
                {
                    let parts = chat_parts_to_responses(content, &format!("{path}.content"))?;
                    input.push(json!({"type": "message", "role": "assistant", "content": parts}));
                }
                if let Some(Value::Array(calls)) = message.get("tool_calls") {
                    for (call_index, call) in calls.iter().enumerate() {
                        let call_path = format!("{path}.tool_calls[{call_index}]");
                        let call = object(call, &call_path)?;
                        let function = object(
                            call.get("function").ok_or_else(|| {
                                ConversionError::at(format!("{call_path}.function"))
                            })?,
                            &format!("{call_path}.function"),
                        )?;
                        let name =
                            function
                                .get("name")
                                .and_then(Value::as_str)
                                .ok_or_else(|| {
                                    ConversionError::at(format!("{call_path}.function.name"))
                                })?;
                        let arguments = function
                            .get("arguments")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        input.push(json!({
                            "type": "function_call",
                            "call_id": call.get("id").and_then(Value::as_str).unwrap_or_default(),
                            "name": name,
                            "arguments": arguments,
                        }));
                    }
                }
            }
            "tool" => {
                let call_id = message
                    .get("tool_call_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ConversionError::at(format!("{path}.tool_call_id")))?;
                let output = message
                    .get("content")
                    .ok_or_else(|| ConversionError::at(format!("{path}.content")))?;
                let output = match output {
                    Value::String(text) => Value::String(text.clone()),
                    Value::Array(_) => {
                        Value::Array(chat_parts_to_responses(output, &format!("{path}.content"))?)
                    }
                    _ => return Err(ConversionError::at(format!("{path}.content"))),
                };
                input.push(json!({
                    "type": "function_call_output",
                    "call_id": call_id,
                    "output": output,
                }));
            }
            _ => return Err(ConversionError::at(format!("{path}.role"))),
        }
    }
    out.insert("input".into(), Value::Array(input));
    for key in [
        "n",
        "stop",
        "presence_penalty",
        "frequency_penalty",
        "logit_bias",
    ] {
        if source.contains_key(key) {
            return Err(ConversionError::at(key));
        }
    }
    for key in source.keys() {
        if !matches!(
            key.as_str(),
            "model"
                | "messages"
                | "stream"
                | "stream_options"
                | "max_tokens"
                | "max_completion_tokens"
                | "max_output_tokens"
                | "temperature"
                | "top_p"
                | "tools"
                | "tool_choice"
                | "parallel_tool_calls"
                | "metadata"
                | "user"
                | "response_format"
        ) {
            return Err(ConversionError::at(key));
        }
    }
    Ok(Value::Object(out))
}

fn responses_format(value: &Value) -> Result<Value, ConversionError> {
    let format = object(value, "response_format")?;
    match format.get("type").and_then(Value::as_str) {
        Some("text" | "json_object") => Ok(json!({"type": format["type"]})),
        Some("json_schema") => {
            if let Some(schema) = format.get("json_schema").and_then(Value::as_object) {
                let mut out = Map::new();
                out.insert("type".into(), Value::String("json_schema".into()));
                for key in ["name", "schema", "strict"] {
                    if let Some(value) = schema.get(key) {
                        out.insert(key.into(), value.clone());
                    }
                }
                Ok(Value::Object(out))
            } else {
                Err(ConversionError::at("response_format.json_schema"))
            }
        }
        _ => Err(ConversionError::at("response_format.type")),
    }
}

fn responses_tools(value: &Value) -> Result<Value, ConversionError> {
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
        let function = object(
            tool.get("function")
                .ok_or_else(|| ConversionError::at(format!("{path}.function")))?,
            &format!("{path}.function"),
        )?;
        let mut out_tool = Map::new();
        out_tool.insert("type".into(), Value::String("function".into()));
        for key in ["name", "description", "parameters", "strict"] {
            if let Some(value) = function.get(key) {
                out_tool.insert(key.into(), value.clone());
            }
        }
        if !out_tool.contains_key("name") {
            return Err(ConversionError::at(format!("{path}.function.name")));
        }
        out.push(Value::Object(out_tool));
    }
    Ok(Value::Array(out))
}

fn responses_tool_choice(value: &Value) -> Result<Value, ConversionError> {
    match value {
        Value::String(choice) if matches!(choice.as_str(), "auto" | "none" | "required") => {
            Ok(value.clone())
        }
        Value::Object(choice) => {
            if choice.get("type").and_then(Value::as_str) != Some("function") {
                return Err(ConversionError::at("tool_choice.type"));
            }
            let name = choice
                .get("function")
                .and_then(|function| function.get("name"))
                .and_then(Value::as_str)
                .or_else(|| choice.get("name").and_then(Value::as_str))
                .ok_or_else(|| ConversionError::at("tool_choice.name"))?;
            Ok(json!({"type": "function", "name": name}))
        }
        _ => Err(ConversionError::at("tool_choice")),
    }
}
