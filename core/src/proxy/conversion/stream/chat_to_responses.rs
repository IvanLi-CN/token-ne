use crate::proxy::conversion::{ConversionError, response::responses_usage};
use serde_json::{Value, json};
use uuid::Uuid;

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
pub(super) struct ChatToResponses {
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
    pub(super) fn event(&mut self, data: &str, out: &mut Vec<u8>) -> Result<(), ConversionError> {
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

    pub(super) fn failure(&mut self, out: &mut Vec<u8>) {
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

    pub(super) fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), ConversionError> {
        if !self.started {
            self.start(&Value::Null, out);
        }
        self.complete(out)
    }
}
