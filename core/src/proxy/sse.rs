use super::commit::{UpstreamErrorDetail, UsageTokens, response_usage};
use memchr::memchr;
use serde_json::Value;

pub(super) const LINE_LIMIT: usize = 64 * 1024;
pub(super) const PRECOMMIT_LIMIT: usize = 256 * 1024;
/// 图像事件携带 base64 分块图像，completed 事件的 usage 会超过通用行/事件上限。
#[cfg(test)]
pub(super) const IMAGE_LIMIT: usize = 64 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Mode {
    /// chat/completions 语义增量。
    #[default]
    Chat,
    /// Responses 事件；`response.completed`/`response.incomplete` 携带基础 usage
    /// 与图像工具 usage。
    Responses,
    /// Images API：partial/completed 事件与更宽的扫描上限。
    Images,
}

#[derive(Default)]
pub(super) struct Scan {
    pub semantic: bool,
    pub error: bool,
    pub overflow: bool,
    pub error_detail: Option<UpstreamErrorDetail>,
}

#[derive(Default)]
pub(super) struct Scanner {
    mode: Mode,
    image_limit: usize,
    line: Vec<u8>,
    data: Vec<u8>,
    has_data: bool,
    error_event: bool,
    bom_checked: bool,
    skip_line: bool,
    skip_event: bool,
    pub usage: Option<UsageTokens>,
    /// 已读到一个 `data:` 字段；没有它说明响应不是 SSE。
    pub saw_data: bool,
    /// The stream reached its terminal event: chat's final usage chunk or
    /// `[DONE]`, responses' `response.completed`/`response.incomplete`. Bytes
    /// after this point are framing only, so a downstream close is a normal
    /// completion. It lives on the scanner so a pre-commit match survives into
    /// the body reader.
    pub terminal: bool,
}

impl Scanner {
    #[cfg(test)]
    pub(super) fn new(mode: Mode) -> Self {
        Self::new_with_limit(mode, IMAGE_LIMIT)
    }
    pub(super) fn new_with_limit(mode: Mode, image_limit: usize) -> Self {
        Self {
            mode,
            image_limit: image_limit.max(1),
            ..Self::default()
        }
    }

    /// Incrementally scan line/event structure without changing the raw passthrough bytes.
    pub(super) fn scan(&mut self, mut bytes: &[u8], _precommit: bool) -> Scan {
        let mut result = Scan::default();
        while !bytes.is_empty() {
            let newline = memchr(b'\n', bytes);
            let (fragment, remaining) = bytes.split_at(newline.unwrap_or(bytes.len()));
            if !self.skip_line {
                let line_limit = if self.mode == Mode::Images {
                    self.image_limit
                } else {
                    LINE_LIMIT
                };
                if fragment.len() > line_limit - self.line.len() {
                    let start = self
                        .line
                        .strip_prefix(b"\xef\xbb\xbf")
                        .unwrap_or(&self.line);
                    if start.starts_with(b"data")
                        || (start.is_empty() && fragment.starts_with(b"data"))
                    {
                        self.saw_data = true;
                    }
                    result.overflow = true;
                    self.skip_line = newline.is_none();
                    self.skip_event = true;
                    self.data.clear();
                    self.line.clear();
                } else {
                    self.line.extend_from_slice(fragment);
                }
            }
            let Some((_, tail)) = remaining.split_first() else {
                break;
            };
            bytes = tail;
            if self.skip_line {
                self.skip_line = false;
                continue;
            }
            self.finish_line(&mut result);
            self.line.clear();
        }
        result
    }

    fn finish_line(&mut self, result: &mut Scan) {
        let mut line = self.line.strip_suffix(b"\r").unwrap_or(&self.line);
        if !self.bom_checked {
            self.bom_checked = true;
            line = line.strip_prefix(b"\xef\xbb\xbf").unwrap_or(line);
        }
        if line.is_empty() {
            if !self.skip_event {
                self.finish_event(result);
            }
            self.data.clear();
            self.has_data = false;
            self.error_event = false;
            self.skip_event = false;
        } else if !self.skip_event {
            let (field, value) = match memchr(b':', line) {
                Some(i) => (&line[..i], &line[i + 1..]),
                None => (line, &[][..]),
            };
            let value = value.strip_prefix(b" ").unwrap_or(value);
            match field {
                b"event" => self.error_event = matches!(value, b"error" | b"response.failed"),
                b"data" => {
                    self.saw_data = true;
                    let separator = usize::from(self.has_data);
                    let event_limit = if self.mode == Mode::Images {
                        self.image_limit
                    } else {
                        PRECOMMIT_LIMIT
                    };
                    if self.data.len() + separator + value.len() > event_limit {
                        result.overflow = true;
                        self.skip_event = true;
                        self.data.clear();
                    } else {
                        if self.has_data {
                            self.data.push(b'\n');
                        }
                        self.has_data = true;
                        self.data.extend_from_slice(value);
                    }
                }
                _ => {}
            }
        }
    }

    fn finish_event(&mut self, result: &mut Scan) {
        // `[DONE]` is not JSON. It is the last event of an OpenAI-compatible
        // stream, so a client closing after it already has the whole body.
        if self.has_data && self.data.trim_ascii() == b"[DONE]" {
            self.terminal = true;
            return;
        }
        let value = serde_json::from_slice::<Value>(&self.data).ok();
        let kind = value
            .as_ref()
            .and_then(|v| v.get("type"))
            .and_then(Value::as_str);
        let error = self.has_data
            && (self.error_event
                || matches!(kind, Some("error" | "response.failed"))
                || value.as_ref().is_some_and(|v| v["error"].is_object()));
        if error {
            result.error = true;
            result.error_detail = upstream_error_detail(value.as_ref());
            return;
        }
        let Some(value) = value.as_ref() else {
            return;
        };
        match self.mode {
            Mode::Responses => {
                if matches!(kind, Some("response.completed" | "response.incomplete")) {
                    self.usage = response_usage(value).or(self.usage);
                    self.terminal = true;
                }
                result.semantic |= (matches!(
                    kind,
                    Some(
                        "response.output_text.delta"
                            | "response.reasoning_summary_text.delta"
                            | "response.function_call_arguments.delta"
                    )
                ) && nonempty(&value["delta"]))
                    || kind.is_some_and(|kind| kind.starts_with("response.image_generation_call."));
            }
            Mode::Images => match kind {
                Some("image_generation.completed" | "image_edit.completed") => {
                    self.usage = UsageTokens::from_image_usage(&value["usage"]).or(self.usage);
                    result.semantic = true;
                }
                Some("image_generation.partial_image" | "image_edit.partial_image") => {
                    result.semantic = true;
                }
                // 图像端点的错误事件不能被当作正常完成；类型以 .error 结尾时同样失败。
                Some(kind) if kind.ends_with(".error") => result.error = true,
                _ => {}
            },
            Mode::Chat => {
                let usage = UsageTokens::from_json(&value["usage"]);
                self.usage = usage.or(self.usage);
                // The contract's final chunk carries a non-null `usage` object
                // with an empty `choices` array; every other chunk sends
                // `"usage": null`. `finish_reason` alone is not terminal: with
                // `n > 1` the other choices keep streaming, and the final usage
                // chunk arrives after the last one. `[DONE]` covers upstreams
                // that do not report usage. Both conditions are required so an
                // upstream that reports usage on an intermediate chunk cannot
                // end the stream early.
                self.terminal |= usage.is_some()
                    && value["choices"]
                        .as_array()
                        .is_some_and(|choices| choices.is_empty());
                result.semantic |= value["choices"].as_array().is_some_and(|choices| {
                    choices.iter().any(|choice| {
                        let delta = &choice["delta"];
                        nonempty(&delta["content"])
                            || nonempty(&delta["reasoning_content"])
                            || delta["tool_calls"].as_array().is_some_and(|calls| {
                                calls
                                    .iter()
                                    .any(|call| nonempty(&call["function"]["arguments"]))
                            })
                    })
                });
            }
        }
    }
}

fn nonempty(value: &Value) -> bool {
    value.as_str().is_some_and(|s| !s.is_empty())
}

/// Extract the structured upstream error object from an SSE event or JSON body.
/// Supports OpenAI's `{"error": {...}}`, Responses' `response.failed` shape and
/// flat `{code, message}` errors. Raw bodies never leave this function.
pub(super) fn upstream_error_detail(value: Option<&Value>) -> Option<UpstreamErrorDetail> {
    let value = value?;
    let (error, nested) = error_object(value)?;
    let code = string_field(error, "code");
    // A flat event's `type` is the SSE envelope type, not an upstream error type.
    let kind = nested.then(|| string_field(error, "type")).flatten();
    let message = string_field(error, "message");
    (code.is_some() || kind.is_some() || message.is_some()).then_some(UpstreamErrorDetail {
        code,
        kind,
        message,
    })
}

fn error_object(value: &Value) -> Option<(&Value, bool)> {
    if let Some(error) = value.get("error")
        && error.is_object()
    {
        return Some((error, true));
    }
    if let Some(error) = value
        .get("response")
        .and_then(|response| response.get("error"))
        && error.is_object()
    {
        return Some((error, true));
    }
    // A flat error must carry a code or message; the SSE envelope's own
    // `type` ("error" / "response.failed") is not an upstream error type.
    (value.get("code").is_some() || value.get("message").is_some()).then_some((value, false))
}

fn string_field(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_semantic_events_across_chunks_and_lines() {
        let mut scanner = Scanner::new(Mode::Chat);
        let first = scanner.scan(
            b": keepalive\r\nevent: message\r\ndata: {\"choices\":[{\"delta\":{\"con",
            true,
        );
        assert!(!first.semantic);
        let second = scanner.scan(b"tent\":\"hello\"}}]}\r\n\r\n", true);
        assert!(second.semantic);
        let mut scanner = Scanner::new(Mode::Responses);
        let error = scanner.scan(
            b"event: response.failed\ndata: {\"type\":\"response.failed\"}\n\n",
            true,
        );
        assert!(error.error);
        assert!(error.error_detail.is_none());
    }

    #[test]
    fn terminal_events_are_recognized_across_modes() {
        let mut chat = Scanner::new(Mode::Chat);
        chat.scan(
            b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n",
            true,
        );
        assert!(!chat.terminal);
        // `finish_reason` only ends one choice; the final usage chunk follows.
        chat.scan(
            b"data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":null}\n\n",
            true,
        );
        assert!(!chat.terminal);
        chat.scan(
            b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":2,\"completion_tokens\":1,\"total_tokens\":3}}\n\n",
            true,
        );
        assert!(chat.terminal);

        // A non-compliant upstream that reports usage on an intermediate chunk
        // must not end the stream early.
        let mut early_usage = Scanner::new(Mode::Chat);
        early_usage.scan(
            b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}],\"usage\":{\"prompt_tokens\":2,\"completion_tokens\":1,\"total_tokens\":3}}\n\n",
            true,
        );
        assert!(!early_usage.terminal);

        let mut done = Scanner::new(Mode::Chat);
        done.scan(b"data: [DONE]\n\n", true);
        assert!(done.terminal);

        let mut responses = Scanner::new(Mode::Responses);
        responses.scan(
            b"data: {\"type\":\"response.completed\",\"response\":{\"usage\":{}}}\n\n",
            true,
        );
        assert!(responses.terminal);

        let mut truncated = Scanner::new(Mode::Responses);
        truncated.scan(
            b"data: {\"type\":\"response.incomplete\",\"response\":{\"usage\":{\"input_tokens\":1,\"output_tokens\":1,\"total_tokens\":2}}}\n\n",
            true,
        );
        assert!(truncated.terminal);

        // A stream can carry one `completed` event per generated image.
        let mut images = Scanner::new(Mode::Images);
        images.scan(
            b"data: {\"type\":\"image_generation.completed\",\"usage\":{}}\n\n",
            true,
        );
        assert!(!images.terminal);
    }

    #[test]
    fn long_lines_and_events_are_bounded() {
        let mut scanner = Scanner::new(Mode::Chat);
        let result = scanner.scan(&vec![b'a'; LINE_LIMIT + 2], true);
        assert!(result.overflow);
        assert!(scanner.line.len() <= LINE_LIMIT);
        let mut scanner = Scanner::new(Mode::Chat);
        let result = scanner.scan(&[b'd'; PRECOMMIT_LIMIT + 20], true);
        assert!(result.overflow);
        assert!(scanner.data.len() <= PRECOMMIT_LIMIT);
        // 图像模式允许更大的单行/单事件，通用上限仍然不适用。
        let mut scanner = Scanner::new(Mode::Images);
        let result = scanner.scan(&vec![b'a'; PRECOMMIT_LIMIT + 2], true);
        assert!(!result.overflow);
    }

    #[test]
    fn extracts_structured_upstream_error_detail() {
        let mut scanner = Scanner::new(Mode::Chat);
        let scan = scanner.scan(
            b"event: error\ndata: {\"error\":{\"code\":\"gateway_concurrency_limit\",\"message\":\"Concurrency limit exceeded for user, please retry later\",\"type\":\"rate_limit_error\"}}\n\n",
            true,
        );
        assert!(scan.error);
        let detail = scan.error_detail.expect("upstream detail");
        assert_eq!(detail.code.as_deref(), Some("gateway_concurrency_limit"));
        assert_eq!(detail.kind.as_deref(), Some("rate_limit_error"));
        assert_eq!(
            detail.message.as_deref(),
            Some("Concurrency limit exceeded for user, please retry later")
        );

        let mut responses = Scanner::new(Mode::Responses);
        let scan = responses.scan(
            b"event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"bad\",\"message\":\"nope\"}}}\n\n",
            true,
        );
        assert!(scan.error);
        let detail = scan.error_detail.expect("response error detail");
        assert_eq!(detail.code.as_deref(), Some("bad"));
        assert_eq!(detail.message.as_deref(), Some("nope"));

        let mut flat = Scanner::new(Mode::Chat);
        let scan = flat.scan(
            b"event: error\ndata: {\"type\":\"error\",\"code\":\"flat\",\"message\":\"flat message\"}\n\n",
            true,
        );
        assert!(scan.error);
        let detail = scan.error_detail.expect("flat detail");
        assert_eq!(detail.code.as_deref(), Some("flat"));
        assert_eq!(detail.kind, None);
    }
}
