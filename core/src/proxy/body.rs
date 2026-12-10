use super::compat;
use super::conversion::{self, Direction};
use crate::compression::{ContentEncoding, EncodingError, encode_bytes};
use crate::config::{Compatibility, RequestCompressionAlgorithm, RequestCompressionLevel};
use axum::body::{Body, Bytes, to_bytes};
use memchr::memmem;
use serde_json::Value;
use uuid::Uuid;

#[derive(Debug, thiserror::Error)]
pub enum BodyError {
    #[error("request body exceeds limit")]
    TooLarge,
    #[error("request body read failed")]
    Read,
    #[error("request requires a JSON object with model")]
    Invalid,
    #[error("request Content-Encoding is not supported")]
    UnsupportedEncoding,
    #[error("request contains fields that cannot be converted at {0}")]
    Conversion(String),
    #[error("upstream compatibility override is invalid")]
    Compatibility,
}
#[derive(Clone)]
pub struct RequestBody {
    pub original: Bytes,
    pub value: Value,
    pub model: String,
    pub stream: bool,
}
impl RequestBody {
    pub async fn read(body: Body, limit: usize) -> Result<Self, BodyError> {
        Self::parse(read_raw(body, limit).await?)
    }
    pub fn parse(original: Bytes) -> Result<Self, BodyError> {
        let value: Value = serde_json::from_slice(&original).map_err(|_| BodyError::Invalid)?;
        let model = value
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or(BodyError::Invalid)?
            .to_owned();
        if !value.is_object() || value.get("stream").is_some_and(|v| !v.is_boolean()) {
            return Err(BodyError::Invalid);
        }
        let stream = value
            .get("stream")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        Ok(Self {
            original,
            value,
            model,
            stream,
        })
    }
    pub fn rewrite(&self, model: &str, inject_usage: bool) -> Result<Bytes, BodyError> {
        let mut snapshot = self.clone();
        snapshot
            .rewrite_for_attempt(model, inject_usage, None, None)
            .map(|(bytes, _)| bytes)
    }

    pub fn affinity_key(&self, headers: &axum::http::HeaderMap) -> Option<String> {
        crate::affinity::key_from(&self.value, headers)
    }

    /// Optional correlation key for realtime conversations. Missing, non-string
    /// and empty values are absent; over-long values keep the first 256
    /// characters. It is metadata and never affects routing, cost or retries.
    pub fn prompt_cache_key(&self) -> Option<String> {
        self.value
            .get("prompt_cache_key")
            .and_then(Value::as_str)
            .and_then(normalize_prompt_cache_key)
    }

    /// Reasoning effort the client asked for, as metadata only. Accepts the
    /// chat shape and the Responses `reasoning.effort` shape; missing,
    /// non-string and empty values are absent, over-long values are truncated.
    pub fn reasoning_effort(&self) -> Option<String> {
        let raw = self
            .value
            .get("reasoning_effort")
            .and_then(Value::as_str)
            .or_else(|| {
                self.value
                    .get("reasoning")
                    .and_then(|reasoning| reasoning.get("effort"))
                    .and_then(Value::as_str)
            })?;
        normalize_reasoning_effort(raw)
    }

    /// Update the parsed snapshot in place, then serialize once for this candidate.
    pub(super) fn rewrite_for_attempt(
        &mut self,
        model: &str,
        inject_usage: bool,
        compatibility: Option<&Compatibility>,
        session: Option<&str>,
    ) -> Result<(Bytes, bool), BodyError> {
        self.value["model"] = Value::String(model.into());
        if self.stream && inject_usage {
            let object = self.value.as_object_mut().ok_or(BodyError::Invalid)?;
            let options = object
                .entry("stream_options")
                .or_insert_with(|| serde_json::json!({}));
            let options = options.as_object_mut().ok_or(BodyError::Invalid)?;
            options.entry("include_usage").or_insert(Value::Bool(true));
        }
        if let Some(compatibility) = compatibility {
            compat::apply_body(compatibility, &mut self.value, session)
                .map_err(|_| BodyError::Compatibility)?;
        }
        let usage_expected = usage_requested(&self.value, inject_usage);
        let bytes = serde_json::to_vec(&self.value)
            .map(Bytes::from)
            .map_err(|_| BodyError::Invalid)?;
        Ok((bytes, usage_expected))
    }
}

/// Reasoning effort is display-only metadata; empty values are absent and the
/// cap keeps a hostile client from bloating the usage row and the drawer.
pub fn normalize_reasoning_effort(value: &str) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.chars().take(64).collect())
}

pub fn normalize_prompt_cache_key(value: &str) -> Option<String> {
    (!value.is_empty()).then(|| value.chars().take(256).collect())
}

#[cfg(test)]
mod tests {
    use super::{MultipartBody, RequestBody, normalize_prompt_cache_key, usage_requested};
    use axum::body::Bytes;

    fn parse(value: serde_json::Value) -> RequestBody {
        RequestBody::parse(Bytes::from(serde_json::to_vec(&value).unwrap())).unwrap()
    }

    #[test]
    fn reasoning_effort_accepts_chat_and_responses_shapes() {
        let chat = parse(serde_json::json!({"model":"m","reasoning_effort":" high "}));
        assert_eq!(chat.reasoning_effort().as_deref(), Some("high"));

        let responses = parse(serde_json::json!({"model":"m","reasoning":{"effort":"low"}}));
        assert_eq!(responses.reasoning_effort().as_deref(), Some("low"));

        let missing = parse(serde_json::json!({"model":"m"}));
        assert_eq!(missing.reasoning_effort(), None);

        let empty = parse(serde_json::json!({"model":"m","reasoning_effort":"   "}));
        assert_eq!(empty.reasoning_effort(), None);

        let numeric = parse(serde_json::json!({"model":"m","reasoning_effort":7}));
        assert_eq!(numeric.reasoning_effort(), None);

        let long = parse(serde_json::json!({"model":"m","reasoning_effort":"e".repeat(120)}));
        assert_eq!(long.reasoning_effort().unwrap().chars().count(), 64);
    }

    #[test]
    fn usage_expectation_follows_injection_and_client_opt_out() {
        let plain = parse(serde_json::json!({"model":"m","stream":true}));
        assert!(usage_requested(&plain.value, true));
        assert!(!usage_requested(&plain.value, false));

        let opted_out = parse(serde_json::json!({
            "model":"m","stream":true,"stream_options":{"include_usage":false}
        }));
        assert!(!usage_requested(&opted_out.value, true));

        let requested = parse(serde_json::json!({
            "model":"m","stream":true,"stream_options":{"include_usage":true}
        }));
        assert!(usage_requested(&requested.value, false));

        let non_stream = parse(serde_json::json!({"model":"m","stream":false}));
        assert!(!usage_requested(&non_stream.value, true));
    }

    #[tokio::test]
    async fn prepared_body_reports_usage_expectation_for_every_rewrite_path() {
        use super::ProxyBody;
        use crate::compression::ContentEncoding;
        use crate::config::{RequestCompressionAlgorithm, RequestCompressionLevel};
        use crate::proxy::conversion::Direction;

        async fn prepare(value: serde_json::Value, direction: Option<Direction>) -> bool {
            let raw = Bytes::from(serde_json::to_vec(&value).unwrap());
            let body = RequestBody::parse(raw.clone()).unwrap();
            let mut proxy = ProxyBody::json(body, raw, ContentEncoding::Identity);
            proxy
                .prepare_for_attempt(
                    "m",
                    true,
                    direction,
                    "/v1/chat/completions",
                    RequestCompressionAlgorithm::Identity,
                    RequestCompressionLevel::Best,
                    None,
                    None,
                )
                .await
                .unwrap()
                .usage_expected
        }

        // Client asked for usage, no rewrite needed: the early return path.
        assert!(
            prepare(
                serde_json::json!({
                    "model":"m","stream":true,"stream_options":{"include_usage":true}
                }),
                None
            )
            .await
        );
        // Rewritten chat request with injection.
        assert!(
            prepare(
                serde_json::json!({"model":"other","stream":true,"messages":[]}),
                None
            )
            .await
        );
        // Client opted out: injection must not manufacture an expectation.
        assert!(
            !prepare(
                serde_json::json!({
                    "model":"m","stream":true,"stream_options":{"include_usage":false}
                }),
                None
            )
            .await
        );
        // Responses request converted to a chat upstream also injects usage.
        assert!(
            prepare(
                serde_json::json!({"model":"m","stream":true,"input":"hi"}),
                Some(Direction::ResponsesToChat)
            )
            .await,
            "converted chat upstream must expect usage"
        );
    }

    #[tokio::test]
    async fn compatibility_endpoint_path_overrides_the_upstream_path() {
        use super::{ProxyBody, RequestBody};
        use crate::compression::ContentEncoding;
        use crate::config::{Compatibility, RequestCompressionAlgorithm, RequestCompressionLevel};
        use std::collections::BTreeMap;

        let raw = Bytes::from(
            serde_json::to_vec(&serde_json::json!({"model":"m","messages":[]})).unwrap(),
        );
        let body = RequestBody::parse(raw.clone()).unwrap();
        let mut proxy = ProxyBody::json(body, raw, ContentEncoding::Identity);
        let compatibility = Compatibility {
            endpoint_paths: BTreeMap::from([(
                "chat_completions".into(),
                "/chat/completions".into(),
            )]),
            ..Default::default()
        };
        let prepared = proxy
            .prepare_for_attempt(
                "m",
                false,
                None,
                "/v1/chat/completions",
                RequestCompressionAlgorithm::Identity,
                RequestCompressionLevel::Balanced,
                Some(&compatibility),
                None,
            )
            .await
            .unwrap();
        assert_eq!(prepared.path, "/chat/completions");
        assert!(
            !prepared.rewritten,
            "a path override alone is a passthrough"
        );

        // The path follows the converted upstream protocol, not the downstream one.
        let compatibility = Compatibility {
            endpoint_paths: BTreeMap::from([("responses".into(), "/responses".into())]),
            ..Default::default()
        };
        let prepared = proxy
            .prepare_for_attempt(
                "m",
                false,
                Some(crate::proxy::conversion::Direction::ChatToResponses),
                "/v1/chat/completions",
                RequestCompressionAlgorithm::Identity,
                RequestCompressionLevel::Balanced,
                Some(&compatibility),
                None,
            )
            .await
            .unwrap();
        assert_eq!(prepared.path, "/responses");
    }

    #[tokio::test]
    async fn compatibility_body_overrides_force_a_rewrite() {
        use super::{ProxyBody, RequestBody};
        use crate::compression::ContentEncoding;
        use crate::config::{Compatibility, RequestCompressionAlgorithm, RequestCompressionLevel};
        use std::collections::BTreeMap;

        let raw = Bytes::from(
            serde_json::to_vec(&serde_json::json!({
                "model":"m","temperature":0.1,"messages":[]
            }))
            .unwrap(),
        );
        let body = RequestBody::parse(raw.clone()).unwrap();
        let mut proxy = ProxyBody::json(body, raw, ContentEncoding::Identity);
        let compatibility = Compatibility {
            body_defaults: BTreeMap::from([
                ("temperature".into(), serde_json::json!(0.7)),
                ("top_p".into(), serde_json::json!(0.9)),
            ]),
            ..Default::default()
        };
        let prepared = proxy
            .prepare_for_attempt(
                "m",
                false,
                None,
                "/v1/chat/completions",
                RequestCompressionAlgorithm::Identity,
                RequestCompressionLevel::Balanced,
                Some(&compatibility),
                None,
            )
            .await
            .unwrap();
        assert!(prepared.rewritten);
        let value: serde_json::Value = serde_json::from_slice(&prepared.bytes).unwrap();
        assert_eq!(value["temperature"], 0.1);
        assert_eq!(value["top_p"], 0.9);
    }

    #[test]
    fn prompt_cache_key_is_optional_normalized_and_bounded() {
        assert_eq!(
            parse(serde_json::json!({"model":"gpt-5","prompt_cache_key":"conv-1"}))
                .prompt_cache_key(),
            Some("conv-1".into())
        );
        assert_eq!(
            parse(serde_json::json!({"model":"gpt-5"})).prompt_cache_key(),
            None
        );
        assert_eq!(
            parse(serde_json::json!({"model":"gpt-5","prompt_cache_key":""})).prompt_cache_key(),
            None
        );
        assert_eq!(
            parse(serde_json::json!({"model":"gpt-5","prompt_cache_key":42})).prompt_cache_key(),
            None
        );
        assert_eq!(normalize_prompt_cache_key(""), None);
        let long = "é".repeat(300);
        let bounded = normalize_prompt_cache_key(&long).unwrap();
        assert_eq!(bounded.chars().count(), 256);
        assert_eq!(long.chars().take(256).collect::<String>(), bounded);
        // The key is metadata and does not change the request model.
        assert_eq!(
            normalize_prompt_cache_key("conv-1").as_deref(),
            Some("conv-1")
        );
    }

    #[test]
    fn quoted_disposition_parameters_do_not_redirect_model_rewrite() {
        let body = b"--b\r\nContent-Disposition: form-data; filename=\"x;name=other;y\"; name=\"model\"\r\n\r\nclient-model\r\n--b\r\nContent-Disposition: form-data; name=\"prompt\"\r\n\r\nedit\r\n--b\r\nContent-Disposition: form-data; name=\"image\"; filename=\"a;name=model;b.png\"\r\nContent-Type: image/png\r\n\r\nimage-bytes\r\n--b--\r\n";
        let parsed =
            MultipartBody::parse("multipart/form-data; boundary=b", Bytes::from_static(body))
                .unwrap();
        assert_eq!(parsed.model, "client-model");
        let rewritten = parsed.rewrite("upstream-model").unwrap();
        let text = String::from_utf8_lossy(&rewritten);
        assert!(text.contains("upstream-model"));
        assert!(!text.contains("client-model"));
        assert!(text.contains("filename=\"a;name=model;b.png\""));
        assert!(text.contains("image-bytes"));
    }
}
/// 读取原始请求体：唯一的上限来源，避免调用方为不同端点各自复制一份。
pub async fn read_raw(body: Body, limit: usize) -> Result<Bytes, BodyError> {
    to_bytes(body, limit).await.map_err(|e| {
        use std::error::Error;
        let mut source: Option<&(dyn Error + 'static)> = Some(&e);
        while let Some(error) = source {
            if error.is::<http_body_util::LengthLimitError>() {
                return BodyError::TooLarge;
            }
            source = error.source();
        }
        BodyError::Read
    })
}

/// 转发体：生图 edits 可以是 multipart 或 JSON，chat 类端点只有 JSON。
/// `raw` 是下游线上字节，kind 内的 `original` 是解码后的逻辑字节。
pub struct ProxyBody {
    kind: ProxyKind,
    pub raw: Bytes,
    pub encoding: ContentEncoding,
}

enum ProxyKind {
    Json(RequestBody),
    Multipart(MultipartBody),
}

pub(super) struct PreparedBody {
    pub path: String,
    pub bytes: Bytes,
    pub encoding: ContentEncoding,
    pub decoded_len: usize,
    pub mode: &'static str,
    pub rewritten: bool,
    pub level: Option<&'static str>,
    pub content_type: Option<String>,
    /// 发往上游的请求里 `stream_options.include_usage` 为 true：成功流式
    /// 响应必须带 usage。
    pub usage_expected: bool,
}

impl PreparedBody {
    pub fn upstream_len(&self) -> usize {
        self.bytes.len()
    }
}

/// The outgoing chat request asks for a usage block, either because the client
/// set `stream_options.include_usage` or because this attempt injects it.
fn usage_requested(value: &Value, inject_usage: bool) -> bool {
    if value.get("stream").and_then(Value::as_bool) != Some(true) {
        return false;
    }
    match value
        .get("stream_options")
        .and_then(|options| options.get("include_usage"))
    {
        Some(Value::Bool(requested)) => *requested,
        Some(_) => false,
        None => inject_usage,
    }
}

impl ProxyBody {
    pub fn json(body: RequestBody, raw: Bytes, encoding: ContentEncoding) -> Self {
        Self {
            kind: ProxyKind::Json(body),
            raw,
            encoding,
        }
    }
    pub fn multipart(body: MultipartBody, raw: Bytes, encoding: ContentEncoding) -> Self {
        Self {
            kind: ProxyKind::Multipart(body),
            raw,
            encoding,
        }
    }
    pub fn model(&self) -> &str {
        match &self.kind {
            ProxyKind::Json(body) => &body.model,
            ProxyKind::Multipart(body) => &body.model,
        }
    }
    pub fn stream(&self) -> bool {
        match &self.kind {
            ProxyKind::Json(body) => body.stream,
            ProxyKind::Multipart(body) => body.stream,
        }
    }
    pub fn prompt_cache_key(&self) -> Option<String> {
        match &self.kind {
            ProxyKind::Json(body) => body.prompt_cache_key(),
            ProxyKind::Multipart(_) => None,
        }
    }
    pub fn reasoning_effort(&self) -> Option<String> {
        match &self.kind {
            ProxyKind::Json(body) => body.reasoning_effort(),
            ProxyKind::Multipart(_) => None,
        }
    }
    /// Conversation affinity accepts the canonical body field, its dashed
    /// alias and the accepted request headers. Multipart requests have no JSON
    /// body, so only their headers can carry the key.
    pub fn affinity_key(&self, headers: &axum::http::HeaderMap) -> Option<String> {
        match &self.kind {
            ProxyKind::Json(body) => crate::affinity::key_from(&body.value, headers),
            ProxyKind::Multipart(_) => crate::affinity::key_from(&serde_json::Value::Null, headers),
        }
    }
    /// Downstream wire bytes; the legacy `request_bytes` alias.
    pub fn len(&self) -> usize {
        self.raw.len()
    }
    pub fn decoded_len(&self) -> usize {
        match &self.kind {
            ProxyKind::Json(body) => body.original.len(),
            ProxyKind::Multipart(body) => body.original_len,
        }
    }
    pub fn is_empty(&self) -> bool {
        self.raw.is_empty()
    }
    fn logical_bytes(&self) -> Bytes {
        match &self.kind {
            ProxyKind::Json(body) => body.original.clone(),
            ProxyKind::Multipart(body) => body.original.clone(),
        }
    }
    fn needs_rewrite(&self, model: &str, inject_usage: bool) -> bool {
        match &self.kind {
            ProxyKind::Json(body) => {
                body.value.get("model").and_then(Value::as_str) != Some(model)
                    || body.stream
                        && inject_usage
                        && body.value["stream_options"].get("include_usage").is_none()
            }
            ProxyKind::Multipart(body) => body.model != model,
        }
    }
    /// 按候选线协议转换请求，并在转换/改写后执行请求压缩。
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn prepare_for_attempt(
        &mut self,
        model: &str,
        inject_usage: bool,
        direction: Option<Direction>,
        downstream_path: &str,
        algorithm: RequestCompressionAlgorithm,
        preset: RequestCompressionLevel,
        compatibility: Option<&Compatibility>,
        session: Option<&str>,
    ) -> Result<PreparedBody, BodyError> {
        let target = match algorithm {
            RequestCompressionAlgorithm::Follow => self.encoding,
            RequestCompressionAlgorithm::Identity => ContentEncoding::Identity,
            RequestCompressionAlgorithm::Gzip => ContentEncoding::Gzip,
            RequestCompressionAlgorithm::Deflate => ContentEncoding::Deflate,
            RequestCompressionAlgorithm::Zstd => ContentEncoding::Zstd,
        };
        // An endpoint override replaces the default path for the upstream
        // endpoint this attempt targets, after protocol conversion.
        let kind = compat::endpoint_kind(downstream_path, direction);
        let default_path = direction
            .map(|direction| direction.path())
            .unwrap_or(downstream_path);
        let path = compat::endpoint_path(compatibility, kind)
            .unwrap_or(default_path)
            .to_owned();
        let compatibility_body = matches!(&self.kind, ProxyKind::Json(_))
            && compatibility.is_some_and(compat::touches_body);
        let rewritten =
            direction.is_some() || self.needs_rewrite(model, inject_usage) || compatibility_body;
        if !rewritten && target == self.encoding {
            let usage_expected = matches!(
                &self.kind,
                ProxyKind::Json(body) if usage_requested(&body.value, inject_usage)
            );
            return Ok(PreparedBody {
                path,
                bytes: self.raw.clone(),
                encoding: target,
                decoded_len: self.decoded_len(),
                mode: if target.is_identity() {
                    "identity"
                } else {
                    "passthrough"
                },
                rewritten: false,
                level: None,
                content_type: None,
                usage_expected,
            });
        }
        let mut usage_expected = matches!(
            &self.kind,
            ProxyKind::Json(body) if usage_requested(&body.value, inject_usage)
        );
        let logical = match direction {
            Some(direction) => match &self.kind {
                ProxyKind::Json(body) => {
                    let mut value = conversion::request(&body.value, direction)
                        .map_err(|error| BodyError::Conversion(error.param))?;
                    value["model"] = Value::String(model.into());
                    if body.stream && inject_usage {
                        inject_stream_usage(&mut value)?;
                    }
                    if let Some(compatibility) = compatibility {
                        compat::apply_body(compatibility, &mut value, session)
                            .map_err(|_| BodyError::Compatibility)?;
                    }
                    usage_expected = usage_requested(&value, false);
                    serde_json::to_vec(&value)
                        .map(Bytes::from)
                        .map_err(|_| BodyError::Invalid)?
                }
                ProxyKind::Multipart(_) => {
                    return Err(BodyError::Conversion("multipart".into()));
                }
            },
            None if rewritten => match &self.kind {
                ProxyKind::Json(body) => {
                    // Rewrite a snapshot: retries must start from the original
                    // request, not from the previous attempt's mutated value.
                    let mut snapshot = body.clone();
                    let (bytes, expected) = snapshot.rewrite_for_attempt(
                        model,
                        inject_usage,
                        compatibility,
                        session,
                    )?;
                    usage_expected = expected;
                    bytes
                }
                ProxyKind::Multipart(body) => body.rewrite(model)?,
            },
            None => self.logical_bytes(),
        };
        let decoded_len = logical.len();
        let content_type = if rewritten && matches!(&self.kind, ProxyKind::Multipart(_)) {
            match &self.kind {
                ProxyKind::Multipart(body) => Some(body.content_type()),
                ProxyKind::Json(_) => None,
            }
        } else {
            None
        };
        if target.is_identity() {
            return Ok(PreparedBody {
                path,
                bytes: logical,
                encoding: target,
                decoded_len,
                mode: "identity",
                rewritten,
                level: None,
                content_type,
                usage_expected,
            });
        }
        let bytes = tokio::task::spawn_blocking(move || encode_bytes(&logical, target, preset))
            .await
            .map_err(|_| BodyError::Invalid)?
            .map_err(map_encoding_error)?;
        Ok(PreparedBody {
            path,
            bytes,
            encoding: target,
            decoded_len,
            mode: "recompressed",
            rewritten,
            level: Some(preset.as_str()),
            content_type,
            usage_expected,
        })
    }
}

fn map_encoding_error(error: EncodingError) -> BodyError {
    match error {
        EncodingError::Unsupported => BodyError::UnsupportedEncoding,
        EncodingError::TooLarge => BodyError::TooLarge,
        EncodingError::Invalid => BodyError::Invalid,
    }
}

fn inject_stream_usage(value: &mut Value) -> Result<(), BodyError> {
    let object = value.as_object_mut().ok_or(BodyError::Invalid)?;
    let options = object
        .entry("stream_options")
        .or_insert_with(|| serde_json::json!({}));
    let options = options.as_object_mut().ok_or(BodyError::Invalid)?;
    options.entry("include_usage").or_insert(Value::Bool(true));
    Ok(())
}

impl From<RequestBody> for ProxyBody {
    fn from(body: RequestBody) -> Self {
        let raw = body.original.clone();
        Self::json(body, raw, ContentEncoding::Identity)
    }
}

/// multipart/form-data 请求：解析一次，按需只改写 `model` 字段的内容。
/// 除 model 内容外，每个 part 的头部（含 filename）和正文字节都原样保留。
#[derive(Clone)]
pub struct MultipartBody {
    /// 重新生成的合法 boundary；调用方必须用它同步重写 Content-Type。
    pub boundary: String,
    pub model: String,
    pub stream: bool,
    original: Bytes,
    original_len: usize,
    parts: Vec<MultipartPart>,
}

#[derive(Clone)]
struct MultipartPart {
    headers: Bytes,
    name: Option<String>,
    content: Bytes,
}

const BOUNDARY_MAX: usize = 70;

impl MultipartBody {
    pub fn parse(content_type: &str, body: Bytes) -> Result<Self, BodyError> {
        let source = boundary_param(content_type).ok_or(BodyError::Invalid)?;
        let marker = format!("--{source}");
        let marker = marker.as_bytes();
        let mut cursor = memmem::find(&body, marker).ok_or(BodyError::Invalid)?;
        if cursor != 0 && (cursor < 2 || &body[cursor - 2..cursor] != b"\r\n") {
            return Err(BodyError::Invalid);
        }
        let terminator = format!("\r\n--{source}");
        let mut parts = Vec::new();
        let mut model = None;
        let mut prompt = false;
        let mut image = false;
        let mut stream = false;
        loop {
            let after = cursor + marker.len();
            if body.get(after..after + 2) == Some(b"--") {
                break;
            }
            if body.get(after..after + 2) != Some(b"\r\n") {
                return Err(BodyError::Invalid);
            }
            let headers_start = after + 2;
            let header_len =
                memmem::find(&body[headers_start..], b"\r\n\r\n").ok_or(BodyError::Invalid)?;
            let headers = body.slice(headers_start..headers_start + header_len);
            let content_start = headers_start + header_len + 4;
            // 内容里可能出现形似 boundary 的字节，只有后接 CRLF 或结束标记才是真分隔符。
            let mut search = content_start;
            let content_end = loop {
                let offset = memmem::find(&body[search..], terminator.as_bytes())
                    .ok_or(BodyError::Invalid)?;
                let absolute = search + offset;
                let after_marker = absolute + terminator.len();
                if body.get(after_marker..after_marker + 2) == Some(b"\r\n")
                    || body.get(after_marker..after_marker + 2) == Some(b"--")
                {
                    break absolute;
                }
                search = absolute + 1;
            };
            let content = body.slice(content_start..content_end);
            let name = part_name(&headers);
            match name.as_deref() {
                Some("prompt") => {
                    if !content.iter().any(|b| !b.is_ascii_whitespace()) {
                        return Err(BodyError::Invalid);
                    }
                    prompt = true;
                }
                Some("model") => {
                    if model.is_some() {
                        return Err(BodyError::Invalid);
                    }
                    let value = std::str::from_utf8(&content).map_err(|_| BodyError::Invalid)?;
                    let value = value.trim();
                    if value.is_empty() {
                        return Err(BodyError::Invalid);
                    }
                    model = Some(value.to_owned());
                }
                Some("stream") => {
                    stream = std::str::from_utf8(&content)
                        .is_ok_and(|value| matches!(value.trim(), "true" | "1"));
                }
                Some("image" | "image[]") => image = true,
                _ => {}
            }
            parts.push(MultipartPart {
                headers,
                name,
                content,
            });
            cursor = content_end + 2;
            if memmem::find(&body[cursor..], marker) != Some(0) {
                return Err(BodyError::Invalid);
            }
        }
        if !prompt || !image {
            return Err(BodyError::Invalid);
        }
        Ok(Self {
            boundary: fresh_boundary(&body),
            model: model.ok_or(BodyError::Invalid)?,
            stream,
            original: body.clone(),
            original_len: body.len(),
            parts,
        })
    }

    /// 只替换 `model` 字段内容，其余 part 头部与正文逐字节保留。
    pub fn rewrite(&self, model: &str) -> Result<Bytes, BodyError> {
        let mut out = Vec::with_capacity(self.original_len + model.len() + 64);
        for part in &self.parts {
            out.extend_from_slice(b"--");
            out.extend_from_slice(self.boundary.as_bytes());
            out.extend_from_slice(b"\r\n");
            out.extend_from_slice(&part.headers);
            out.extend_from_slice(b"\r\n\r\n");
            if part.name.as_deref() == Some("model") {
                out.extend_from_slice(model.as_bytes());
            } else {
                out.extend_from_slice(&part.content);
            }
            out.extend_from_slice(b"\r\n");
        }
        out.extend_from_slice(b"--");
        out.extend_from_slice(self.boundary.as_bytes());
        out.extend_from_slice(b"--\r\n");
        Ok(Bytes::from(out))
    }

    /// 用新 boundary 重写 Content-Type；其他参数（如有）不保留，避免重复 boundary。
    pub fn content_type(&self) -> String {
        format!("multipart/form-data; boundary={}", self.boundary)
    }
}

fn boundary_param(content_type: &str) -> Option<String> {
    for param in content_type.split(';').skip(1) {
        let Some((key, value)) = param.split_once('=') else {
            continue;
        };
        if !key.trim().eq_ignore_ascii_case("boundary") {
            continue;
        }
        let value = value.trim();
        let value = value
            .strip_prefix('"')
            .and_then(|v| v.strip_suffix('"'))
            .unwrap_or(value);
        if value.is_empty() || value.len() > BOUNDARY_MAX {
            return None;
        }
        if value
            .bytes()
            .any(|b| !(b.is_ascii_alphanumeric() || b"'-_.+".contains(&b)))
        {
            return None;
        }
        return Some(value.to_owned());
    }
    None
}

fn part_name(headers: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(headers).ok()?;
    for line in text.split("\r\n") {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if !name.trim().eq_ignore_ascii_case("content-disposition") {
            continue;
        }
        let mut start = 0;
        let mut quoted = false;
        let mut escaped = false;
        for (index, ch) in value.char_indices() {
            if escaped {
                escaped = false;
                continue;
            }
            if quoted && ch == '\\' {
                escaped = true;
                continue;
            }
            if ch == '"' {
                quoted = !quoted;
                continue;
            }
            if ch == ';' && !quoted {
                if let Some(name) = disposition_name(&value[start..index]) {
                    return Some(name);
                }
                start = index + 1;
            }
        }
        if let Some(name) = disposition_name(&value[start..]) {
            return Some(name);
        }
    }
    None
}

fn disposition_name(param: &str) -> Option<String> {
    let (key, value) = param.split_once('=')?;
    if !key.trim().eq_ignore_ascii_case("name") {
        return None;
    }
    let value = value.trim();
    let value = match value
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
    {
        Some(inner) => {
            let mut out = String::with_capacity(inner.len());
            let mut escaped = false;
            for ch in inner.chars() {
                if escaped {
                    out.push(ch);
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else {
                    out.push(ch);
                }
            }
            out
        }
        None => value.to_owned(),
    };
    (!value.is_empty()).then_some(value)
}

fn fresh_boundary(body: &[u8]) -> String {
    for _ in 0..4 {
        let candidate = format!("token-ne-{}", Uuid::now_v7().simple());
        if memmem::find(body, candidate.as_bytes()).is_none() {
            return candidate;
        }
    }
    format!("token-ne-{}", Uuid::now_v7().simple())
}
