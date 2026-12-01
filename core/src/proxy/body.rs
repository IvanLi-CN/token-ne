use axum::body::{Body, Bytes, to_bytes};
use serde_json::Value;

#[derive(Debug, thiserror::Error)]
pub enum BodyError {
    #[error("request body exceeds limit")]
    TooLarge,
    #[error("request body read failed")]
    Read,
    #[error("request requires a JSON object with model")]
    Invalid,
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
        let bytes = to_bytes(body, limit).await.map_err(|e| {
            use std::error::Error;
            let mut source: Option<&(dyn Error + 'static)> = Some(&e);
            while let Some(error) = source {
                if error.is::<http_body_util::LengthLimitError>() {
                    return BodyError::TooLarge;
                }
                source = error.source();
            }
            BodyError::Read
        })?;
        Self::parse(bytes)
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
        snapshot.rewrite_for_attempt(model, inject_usage)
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

    /// Update the parsed snapshot in place, then serialize once for this candidate.
    pub(super) fn rewrite_for_attempt(
        &mut self,
        model: &str,
        inject_usage: bool,
    ) -> Result<Bytes, BodyError> {
        self.value["model"] = Value::String(model.into());
        if self.stream && inject_usage {
            let object = self.value.as_object_mut().ok_or(BodyError::Invalid)?;
            let options = object
                .entry("stream_options")
                .or_insert_with(|| serde_json::json!({}));
            let options = options.as_object_mut().ok_or(BodyError::Invalid)?;
            options.entry("include_usage").or_insert(Value::Bool(true));
        }
        serde_json::to_vec(&self.value)
            .map(Bytes::from)
            .map_err(|_| BodyError::Invalid)
    }
}

pub fn normalize_prompt_cache_key(value: &str) -> Option<String> {
    (!value.is_empty()).then(|| value.chars().take(256).collect())
}

#[cfg(test)]
mod tests {
    use super::{RequestBody, normalize_prompt_cache_key};
    use axum::body::Bytes;

    fn parse(value: serde_json::Value) -> RequestBody {
        RequestBody::parse(Bytes::from(serde_json::to_vec(&value).unwrap())).unwrap()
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
}
