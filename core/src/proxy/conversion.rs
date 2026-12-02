//! OpenAI Responses ↔ Chat Completions 请求、响应与 SSE 转换。
//!
//! 转换损失一律显式失败；工具结果媒体外提到后续 user 消息，不能字符串化。

use crate::config::WireProtocol;
use crate::proxy::routing::Endpoint;
use serde_json::{Map, Value, json};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction {
    ResponsesToChat,
    ChatToResponses,
}

impl Direction {
    pub fn id(self) -> &'static str {
        match self {
            Self::ResponsesToChat => "openai_responses_to_chat",
            Self::ChatToResponses => "openai_chat_to_responses",
        }
    }

    pub fn path(self) -> &'static str {
        match self {
            Self::ResponsesToChat => "/v1/chat/completions",
            Self::ChatToResponses => "/v1/responses",
        }
    }

    /// 请求方向的反向：上游响应需要转回下游协议。
    pub fn response(self) -> Self {
        match self {
            Self::ResponsesToChat => Self::ChatToResponses,
            Self::ChatToResponses => Self::ResponsesToChat,
        }
    }
}

/// 该候选是否需要转换；协议一致或未声明时返回 `None`。
pub fn direction(endpoint: Endpoint, upstream: WireProtocol) -> Option<Direction> {
    match (endpoint, upstream) {
        (Endpoint::Responses, WireProtocol::OpenaiChatCompletions) => {
            Some(Direction::ResponsesToChat)
        }
        (Endpoint::ChatCompletions, WireProtocol::OpenaiResponses) => {
            Some(Direction::ChatToResponses)
        }
        _ => None,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConversionError {
    pub param: String,
}

impl ConversionError {
    fn at(param: impl Into<String>) -> Self {
        Self {
            param: param.into(),
        }
    }
}

fn object<'a>(value: &'a Value, param: &str) -> Result<&'a Map<String, Value>, ConversionError> {
    value.as_object().ok_or_else(|| ConversionError::at(param))
}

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

pub fn request(value: &Value, direction: Direction) -> Result<Value, ConversionError> {
    match direction {
        Direction::ResponsesToChat => responses_to_chat(value),
        Direction::ChatToResponses => chat_to_responses(value),
    }
}

fn responses_to_chat(value: &Value) -> Result<Value, ConversionError> {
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
    if let Some(max) = source.get("max_output_tokens") {
        out.insert("max_tokens".into(), max.clone());
    }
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
    if let Some(tools) = source.get("tools") {
        out.insert("tools".into(), chat_tools(tools)?);
    }
    if let Some(choice) = source.get("tool_choice") {
        out.insert("tool_choice".into(), chat_tool_choice(choice)?);
    }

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
                    Some("message") => {
                        flush_calls(&mut messages, &mut pending_calls, &mut pending_reasoning);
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
                            message["reasoning_content"] =
                                Value::String(std::mem::take(&mut pending_reasoning));
                        }
                        messages.push(message);
                    }
                    Some("function_call") => {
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
                    }
                    Some("function_call_output") => {
                        flush_calls(&mut messages, &mut pending_calls, &mut pending_reasoning);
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
                    }
                    Some("reasoning") => {
                        if let Some(text) = reasoning_text(item) {
                            if !pending_reasoning.is_empty() {
                                pending_reasoning.push('\n');
                            }
                            pending_reasoning.push_str(&text);
                        }
                    }
                    _ => return Err(ConversionError::at(format!("{path}.type"))),
                }
            }
            flush_calls(&mut messages, &mut pending_calls, &mut pending_reasoning);
        }
        None => {}
        Some(_) => return Err(ConversionError::at("input")),
    }
    out.insert("messages".into(), Value::Array(messages));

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
    Ok(Value::Object(out))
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

fn chat_to_responses(value: &Value) -> Result<Value, ConversionError> {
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

pub fn response(value: &Value, direction: Direction) -> Result<Value, ConversionError> {
    match direction {
        Direction::ChatToResponses => chat_response_to_responses(value),
        Direction::ResponsesToChat => responses_response_to_chat(value),
    }
}

fn chat_response_to_responses(value: &Value) -> Result<Value, ConversionError> {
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

fn responses_response_to_chat(value: &Value) -> Result<Value, ConversionError> {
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

fn responses_usage(value: Option<&Value>) -> Value {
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

fn chat_usage(value: Option<&Value>) -> Value {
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

#[derive(Default)]
struct EventFramer {
    buffer: Vec<u8>,
    data: String,
}

impl EventFramer {
    fn feed(&mut self, bytes: &[u8]) -> Vec<String> {
        self.buffer.extend_from_slice(bytes);
        let mut events = Vec::new();
        while let Some(position) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=position).collect();
            self.line(&line[..line.len() - 1], &mut events);
        }
        events
    }

    fn finish(&mut self) -> Vec<String> {
        let mut events = Vec::new();
        if !self.buffer.is_empty() {
            let line = std::mem::take(&mut self.buffer);
            self.line(&line, &mut events);
        }
        if !self.data.is_empty() {
            events.push(std::mem::take(&mut self.data));
        }
        events
    }

    fn line(&mut self, line: &[u8], events: &mut Vec<String>) {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.is_empty() {
            if !self.data.is_empty() {
                events.push(std::mem::take(&mut self.data));
            }
            return;
        }
        if let Some(rest) = line.strip_prefix(b"data:") {
            let rest = rest.strip_prefix(b" ").unwrap_or(rest);
            if !self.data.is_empty() {
                self.data.push('\n');
            }
            self.data.push_str(&String::from_utf8_lossy(rest));
        }
    }
}

pub struct StreamConverter {
    direction: Direction,
    framer: EventFramer,
    chat_to_responses: Option<ChatToResponses>,
    responses_to_chat: Option<ResponsesToChat>,
}

impl StreamConverter {
    pub fn new(direction: Direction) -> Self {
        Self {
            direction,
            framer: EventFramer::default(),
            chat_to_responses: (direction == Direction::ChatToResponses)
                .then(ChatToResponses::default),
            responses_to_chat: (direction == Direction::ResponsesToChat)
                .then(ResponsesToChat::default),
        }
    }

    pub fn feed(&mut self, bytes: &[u8]) -> Result<Vec<u8>, ConversionError> {
        let mut out = Vec::new();
        for data in self.framer.feed(bytes) {
            self.event(&data, &mut out)?;
        }
        Ok(out)
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, ConversionError> {
        let mut out = Vec::new();
        for data in self.framer.finish() {
            self.event(&data, &mut out)?;
        }
        match self.direction {
            Direction::ChatToResponses => {
                self.chat_to_responses.as_mut().unwrap().finish(&mut out)?
            }
            Direction::ResponsesToChat => {
                self.responses_to_chat.as_mut().unwrap().finish(&mut out)?
            }
        }
        Ok(out)
    }

    /// 已提交后的转换失败：合成下游协议的原生错误事件，而不是只截断流。
    pub fn failure(&mut self) -> Vec<u8> {
        let mut out = Vec::new();
        match self.direction {
            Direction::ChatToResponses => {
                if let Some(state) = &mut self.chat_to_responses {
                    state.failure(&mut out);
                }
            }
            Direction::ResponsesToChat => {
                if let Some(state) = &mut self.responses_to_chat {
                    state.failure(&mut out);
                }
            }
        }
        out
    }

    fn event(&mut self, data: &str, out: &mut Vec<u8>) -> Result<(), ConversionError> {
        match self.direction {
            Direction::ChatToResponses => self.chat_to_responses.as_mut().unwrap().event(data, out),
            Direction::ResponsesToChat => self.responses_to_chat.as_mut().unwrap().event(data, out),
        }
    }
}

#[derive(Default)]
struct OpenText {
    id: String,
    index: u32,
    text: String,
}

struct OpenCall {
    chat_index: i64,
    id: String,
    index: u32,
    call_id: String,
    name: String,
    arguments: String,
}

#[derive(Default)]
struct ChatToResponses {
    response_id: String,
    model: String,
    created: u64,
    sequence: u64,
    started: bool,
    next_index: u32,
    message: Option<OpenText>,
    reasoning: Option<OpenText>,
    calls: Vec<OpenCall>,
    usage: Option<Value>,
    finish: Option<String>,
    failed: bool,
    completed: bool,
}

impl ChatToResponses {
    fn event(&mut self, data: &str, out: &mut Vec<u8>) -> Result<(), ConversionError> {
        if data == "[DONE]" {
            return self.complete(out);
        }
        let value: Value =
            serde_json::from_str(data).map_err(|_| ConversionError::at("stream.data"))?;
        if let Some(error) = value.get("error") {
            self.start(&value, out);
            self.push(
                out,
                "response.failed",
                json!({"type": "response.failed", "error": error}),
            );
            self.failed = true;
            return Ok(());
        }
        self.start(&value, out);
        if let Some(choice) = value
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|c| c.first())
        {
            if let Some(delta) = choice.get("delta") {
                if let Some(text) = delta.get("content").and_then(Value::as_str)
                    && !text.is_empty()
                {
                    self.text_delta(out, text);
                }
                if let Some(text) = delta.get("reasoning_content").and_then(Value::as_str)
                    && !text.is_empty()
                {
                    self.reasoning_delta(out, text);
                }
                if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        self.tool_delta(out, call);
                    }
                }
            }
            if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                self.finish = Some(reason.to_owned());
            }
        }
        if let Some(usage) = value.get("usage")
            && usage.is_object()
        {
            self.usage = Some(usage.clone());
        }
        Ok(())
    }

    fn start(&mut self, value: &Value, out: &mut Vec<u8>) {
        if self.started {
            return;
        }
        self.started = true;
        self.response_id = value
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(|id| {
                if id.starts_with("resp_") {
                    id.into()
                } else {
                    format!("resp_{id}")
                }
            })
            .unwrap_or_else(|| format!("resp_{}", Uuid::now_v7().simple()));
        self.model = value
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .into();
        self.created = value
            .get("created")
            .and_then(Value::as_u64)
            .unwrap_or_default();
        let response = self.skeleton("in_progress");
        self.push(
            out,
            "response.created",
            json!({"type": "response.created", "response": response}),
        );
        let response = self.skeleton("in_progress");
        self.push(
            out,
            "response.in_progress",
            json!({"type": "response.in_progress", "response": response}),
        );
    }

    fn skeleton(&self, status: &str) -> Value {
        json!({
            "id": self.response_id,
            "object": "response",
            "created_at": self.created,
            "model": self.model,
            "status": status,
            "output": [],
        })
    }

    fn push(&mut self, out: &mut Vec<u8>, event: &str, mut data: Value) {
        data["sequence_number"] = json!(self.sequence);
        self.sequence += 1;
        out.extend_from_slice(b"event: ");
        out.extend_from_slice(event.as_bytes());
        out.extend_from_slice(b"\ndata: ");
        out.extend_from_slice(serde_json::to_string(&data).unwrap_or_default().as_bytes());
        out.extend_from_slice(b"\n\n");
    }

    fn ensure_message(&mut self, out: &mut Vec<u8>) -> u32 {
        if let Some(message) = &self.message {
            return message.index;
        }
        let index = self.next_index;
        self.next_index += 1;
        let id = format!("msg_{}", Uuid::now_v7().simple());
        self.push(
            out,
            "response.output_item.added",
            json!({
                "type": "response.output_item.added",
                "output_index": index,
                "item": {"id": id, "type": "message", "status": "in_progress", "role": "assistant", "content": []},
            }),
        );
        self.push(
            out,
            "response.content_part.added",
            json!({
                "type": "response.content_part.added",
                "item_id": id,
                "output_index": index,
                "content_index": 0,
                "part": {"type": "output_text", "text": "", "annotations": []},
            }),
        );
        self.message = Some(OpenText {
            id,
            index,
            text: String::new(),
        });
        index
    }

    fn text_delta(&mut self, out: &mut Vec<u8>, delta: &str) {
        let index = self.ensure_message(out);
        let id = self.message.as_ref().unwrap().id.clone();
        self.message.as_mut().unwrap().text.push_str(delta);
        self.push(
            out,
            "response.output_text.delta",
            json!({
                "type": "response.output_text.delta",
                "item_id": id,
                "output_index": index,
                "content_index": 0,
                "delta": delta,
            }),
        );
    }

    fn ensure_reasoning(&mut self, out: &mut Vec<u8>) -> u32 {
        if let Some(reasoning) = &self.reasoning {
            return reasoning.index;
        }
        let index = self.next_index;
        self.next_index += 1;
        let id = format!("rs_{}", Uuid::now_v7().simple());
        self.push(
            out,
            "response.output_item.added",
            json!({
                "type": "response.output_item.added",
                "output_index": index,
                "item": {"id": id, "type": "reasoning", "summary": []},
            }),
        );
        self.push(
            out,
            "response.reasoning_summary_part.added",
            json!({
                "type": "response.reasoning_summary_part.added",
                "item_id": id,
                "output_index": index,
                "summary_index": 0,
                "part": {"type": "summary_text", "text": ""},
            }),
        );
        self.reasoning = Some(OpenText {
            id,
            index,
            text: String::new(),
        });
        index
    }

    fn reasoning_delta(&mut self, out: &mut Vec<u8>, delta: &str) {
        let index = self.ensure_reasoning(out);
        let id = self.reasoning.as_ref().unwrap().id.clone();
        self.reasoning.as_mut().unwrap().text.push_str(delta);
        self.push(
            out,
            "response.reasoning_summary_text.delta",
            json!({
                "type": "response.reasoning_summary_text.delta",
                "item_id": id,
                "output_index": index,
                "summary_index": 0,
                "delta": delta,
            }),
        );
    }

    fn tool_delta(&mut self, out: &mut Vec<u8>, call: &Value) {
        let chat_index = call.get("index").and_then(Value::as_i64).unwrap_or(0);
        let position = self
            .calls
            .iter()
            .position(|item| item.chat_index == chat_index);
        let position = if let Some(position) = position {
            position
        } else {
            let index = self.next_index;
            self.next_index += 1;
            let id = format!("fc_{}", Uuid::now_v7().simple());
            let call_id = call
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let name = call
                .get("function")
                .and_then(|function| function.get("name"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            self.calls.push(OpenCall {
                chat_index,
                id,
                index,
                call_id,
                name,
                arguments: String::new(),
            });
            self.calls.len() - 1
        };
        let item = &self.calls[position];
        let id = item.id.clone();
        let index = item.index;
        let name = item.name.clone();
        let call_id = item.call_id.clone();
        if self.calls[position].arguments.is_empty() {
            self.push(
                out,
                "response.output_item.added",
                json!({
                    "type": "response.output_item.added",
                    "output_index": index,
                    "item": {"id": id, "type": "function_call", "status": "in_progress", "call_id": call_id, "name": name, "arguments": ""},
                }),
            );
        }
        if let Some(delta) = call
            .get("function")
            .and_then(|function| function.get("arguments"))
            .and_then(Value::as_str)
            && !delta.is_empty()
        {
            self.calls[position].arguments.push_str(delta);
            let id = self.calls[position].id.clone();
            self.push(
                out,
                "response.function_call_arguments.delta",
                json!({
                    "type": "response.function_call_arguments.delta",
                    "item_id": id,
                    "output_index": index,
                    "delta": delta,
                }),
            );
        }
    }

    fn complete(&mut self, out: &mut Vec<u8>) -> Result<(), ConversionError> {
        if self.completed || self.failed {
            return Ok(());
        }
        self.started = true;
        if !self.started {
            return Ok(());
        }
        let mut items: Vec<(u32, Value)> = Vec::new();
        if let Some(message) = self.message.take() {
            self.push(
                out,
                "response.output_text.done",
                json!({
                    "type": "response.output_text.done",
                    "item_id": &message.id,
                    "output_index": message.index,
                    "content_index": 0,
                    "text": &message.text,
                }),
            );
            self.push(
                out,
                "response.content_part.done",
                json!({
                    "type": "response.content_part.done",
                    "item_id": &message.id,
                    "output_index": message.index,
                    "content_index": 0,
                    "part": {"type": "output_text", "text": &message.text, "annotations": []},
                }),
            );
            let item = json!({
                "id": &message.id,
                "type": "message",
                "status": "completed",
                "role": "assistant",
                "content": [{"type": "output_text", "text": &message.text, "annotations": []}],
            });
            self.push(
                out,
                "response.output_item.done",
                json!({"type": "response.output_item.done", "output_index": message.index, "item": &item}),
            );
            items.push((message.index, item));
        }
        if let Some(reasoning) = self.reasoning.take() {
            self.push(
                out,
                "response.reasoning_summary_text.done",
                json!({
                    "type": "response.reasoning_summary_text.done",
                    "item_id": &reasoning.id,
                    "output_index": reasoning.index,
                    "summary_index": 0,
                    "text": &reasoning.text,
                }),
            );
            self.push(
                out,
                "response.reasoning_summary_part.done",
                json!({
                    "type": "response.reasoning_summary_part.done",
                    "item_id": &reasoning.id,
                    "output_index": reasoning.index,
                    "summary_index": 0,
                    "part": {"type": "summary_text", "text": &reasoning.text},
                }),
            );
            let item = json!({
                "id": &reasoning.id,
                "type": "reasoning",
                "summary": [{"type": "summary_text", "text": &reasoning.text}],
            });
            self.push(
                out,
                "response.output_item.done",
                json!({"type": "response.output_item.done", "output_index": reasoning.index, "item": &item}),
            );
            items.push((reasoning.index, item));
        }
        for call in std::mem::take(&mut self.calls) {
            self.push(
                out,
                "response.function_call_arguments.done",
                json!({
                    "type": "response.function_call_arguments.done",
                    "item_id": &call.id,
                    "output_index": call.index,
                    "arguments": &call.arguments,
                }),
            );
            let item = json!({
                "id": &call.id,
                "type": "function_call",
                "status": "completed",
                "call_id": &call.call_id,
                "name": &call.name,
                "arguments": &call.arguments,
            });
            self.push(
                out,
                "response.output_item.done",
                json!({"type": "response.output_item.done", "output_index": call.index, "item": &item}),
            );
            items.push((call.index, item));
        }
        items.sort_by_key(|(index, _)| *index);
        let output: Vec<Value> = items.into_iter().map(|(_, item)| item).collect();
        let (status, incomplete) = match self.finish.as_deref() {
            Some("length") => ("incomplete", Some(json!({"reason": "max_output_tokens"}))),
            Some("content_filter") => ("incomplete", Some(json!({"reason": "content_filter"}))),
            _ => ("completed", None),
        };
        let mut response = json!({
            "id": self.response_id,
            "object": "response",
            "created_at": self.created,
            "model": self.model,
            "status": status,
            "output": output,
            "usage": self.usage.as_ref().map(|usage| responses_usage(Some(usage))).unwrap_or(Value::Null),
        });
        if let Some(incomplete) = incomplete {
            response["incomplete_details"] = incomplete;
        }
        self.push(
            out,
            "response.completed",
            json!({"type": "response.completed", "response": response}),
        );
        self.completed = true;
        Ok(())
    }

    fn failure(&mut self, out: &mut Vec<u8>) {
        if self.failed || self.completed {
            return;
        }
        if !self.started {
            self.start(&Value::Null, out);
        }
        self.push(
            out,
            "response.failed",
            json!({
                "type": "response.failed",
                "error": {
                    "code": "conversion_failed",
                    "message": "protocol conversion failed",
                    "type": "server_error",
                },
            }),
        );
        self.failed = true;
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), ConversionError> {
        if !self.started {
            self.start(&Value::Null, out);
        }
        self.complete(out)
    }
}

#[derive(Default)]
struct ResponsesToChat {
    id: String,
    model: String,
    created: u64,
    started: bool,
    calls: std::collections::HashMap<String, (u64, String, String)>,
    next_index: u64,
    usage: Option<Value>,
    completed: bool,
    failed: bool,
}

impl ResponsesToChat {
    fn event(&mut self, data: &str, out: &mut Vec<u8>) -> Result<(), ConversionError> {
        if data == "[DONE]" {
            return self.finish(out);
        }
        let value: Value =
            serde_json::from_str(data).map_err(|_| ConversionError::at("stream.data"))?;
        let kind = value
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if kind == "response.created" {
            if let Some(response) = value.get("response") {
                self.adopt(response);
            }
            self.start(out);
            return Ok(());
        }
        if matches!(kind, "response.failed" | "error") || value.get("error").is_some() {
            self.start(out);
            let error = value.get("error").cloned().unwrap_or(value.clone());
            push_data(out, &json!({"error": error}));
            self.failed = true;
            return Ok(());
        }
        self.start(out);
        match kind {
            "response.output_text.delta" => {
                if let Some(delta) = value.get("delta").and_then(Value::as_str) {
                    self.chunk(out, json!({"content": delta}), Value::Null);
                }
            }
            "response.reasoning_summary_text.delta" => {
                if let Some(delta) = value.get("delta").and_then(Value::as_str) {
                    self.chunk(out, json!({"reasoning_content": delta}), Value::Null);
                }
            }
            "response.output_item.added" => {
                if let Some(item) = value.get("item")
                    && item.get("type").and_then(Value::as_str) == Some("function_call")
                {
                    let item_id = item
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    let call_id = item
                        .get("call_id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    let name = item
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    let index = self.next_index;
                    self.next_index += 1;
                    self.calls
                        .insert(item_id, (index, call_id.clone(), name.clone()));
                    self.chunk(
                            out,
                            json!({"tool_calls": [{"index": index, "id": call_id, "type": "function", "function": {"name": name, "arguments": ""}}]}),
                            Value::Null,
                        );
                }
            }
            "response.function_call_arguments.delta" => {
                let item_id = value
                    .get("item_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if let Some((index, call_id, name)) = self.calls.get(item_id).cloned()
                    && let Some(delta) = value.get("delta").and_then(Value::as_str)
                {
                    self.chunk(
                            out,
                            json!({"tool_calls": [{"index": index, "id": call_id, "type": "function", "function": {"name": name, "arguments": delta}}]}),
                            Value::Null,
                        );
                }
            }
            "response.completed" | "response.incomplete" => {
                if let Some(response) = value.get("response") {
                    self.adopt(response);
                    self.usage = response.get("usage").cloned();
                }
                let finish = self.finish_reason();
                self.chunk(out, json!({}), Value::String(finish));
                self.usage_chunk(out);
                out.extend_from_slice(b"data: [DONE]\n\n");
                self.completed = true;
            }
            _ => {}
        }
        Ok(())
    }

    fn adopt(&mut self, response: &Value) {
        if let Some(id) = response.get("id").and_then(Value::as_str) {
            self.id = id.to_owned();
        }
        if let Some(model) = response.get("model").and_then(Value::as_str) {
            self.model = model.to_owned();
        }
        if let Some(created) = response.get("created_at").and_then(Value::as_u64) {
            self.created = created;
        }
    }

    fn start(&mut self, out: &mut Vec<u8>) {
        if self.started {
            return;
        }
        self.started = true;
        if self.id.is_empty() {
            self.id = format!("chatcmpl-{}", Uuid::now_v7().simple());
        }
        self.chunk(out, json!({"role": "assistant"}), Value::Null);
    }

    fn finish_reason(&self) -> String {
        if !self.calls.is_empty() {
            "tool_calls".into()
        } else {
            "stop".into()
        }
    }

    fn chunk(&self, out: &mut Vec<u8>, delta: Value, finish: Value) {
        push_data(
            out,
            &json!({
                "id": self.id,
                "object": "chat.completion.chunk",
                "created": self.created,
                "model": self.model,
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
            }),
        );
    }

    fn usage_chunk(&self, out: &mut Vec<u8>) {
        let Some(usage) = &self.usage else { return };
        push_data(
            out,
            &json!({
                "id": self.id,
                "object": "chat.completion.chunk",
                "created": self.created,
                "model": self.model,
                "choices": [],
                "usage": chat_usage(Some(usage)),
            }),
        );
    }

    fn failure(&mut self, out: &mut Vec<u8>) {
        if self.completed || self.failed {
            return;
        }
        self.start(out);
        push_data(
            out,
            &json!({
                "error": {
                    "code": "conversion_failed",
                    "message": "protocol conversion failed",
                    "type": "server_error",
                },
            }),
        );
        out.extend_from_slice(b"data: [DONE]\n\n");
        self.completed = true;
        self.failed = true;
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), ConversionError> {
        if self.completed || self.failed {
            return Ok(());
        }
        self.start(out);
        let finish = self.finish_reason();
        self.chunk(out, json!({}), Value::String(finish));
        self.usage_chunk(out);
        out.extend_from_slice(b"data: [DONE]\n\n");
        self.completed = true;
        Ok(())
    }
}

fn push_data(out: &mut Vec<u8>, data: &Value) {
    out.extend_from_slice(b"data: ");
    out.extend_from_slice(serde_json::to_string(data).unwrap_or_default().as_bytes());
    out.extend_from_slice(b"\n\n");
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
