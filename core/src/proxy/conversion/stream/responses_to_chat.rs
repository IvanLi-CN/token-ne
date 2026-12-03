use super::push_data;
use crate::proxy::conversion::{ConversionError, response::chat_usage};
use serde_json::{Value, json};
use uuid::Uuid;

#[derive(Default)]
pub(super) struct ResponsesToChat {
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
    pub(super) fn event(&mut self, data: &str, out: &mut Vec<u8>) -> Result<(), ConversionError> {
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

    pub(super) fn failure(&mut self, out: &mut Vec<u8>) {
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

    pub(super) fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), ConversionError> {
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
