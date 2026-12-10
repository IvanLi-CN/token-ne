//! Declarative upstream compatibility.
//!
//! The snapshot carries provider differences as data: endpoint paths, static
//! request headers, body defaults, ordered rewrite operations, generic
//! transforms and a derived session header. Nothing in this module branches on
//! an upstream id or provider name; adding a provider is a catalog change.
//!
//! Everything here is pure so the same rules can be unit tested without a
//! network or a running gateway.

use crate::config::{Compatibility, RewriteOp, RewriteWhen, SessionHeaderSource, TransformOptions};
use crate::proxy::conversion::Direction;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

/// Body roots the control plane reserves for the gateway and the client.
pub(crate) const RESERVED_BODY_ROOTS: [&str; 5] =
    ["model", "messages", "input", "stream", "prompt_cache_key"];

/// Endpoint kinds accepted by `endpoint_paths`.
pub(crate) const ENDPOINT_KINDS: [&str; 5] = [
    "chat_completions",
    "responses",
    "embeddings",
    "images_generations",
    "images_edits",
];

/// Domain separator for the derived session header hash.
pub(crate) const SESSION_HASH_DOMAIN: &str = "token-ne/opencode-session/v1";

const MAX_HEADERS: usize = 64;
const MAX_HEADER_VALUE_BYTES: usize = 1024;
const MAX_HEADER_BYTES: usize = 8192;
const MAX_BODY_DEFAULTS: usize = 64;
const MAX_BODY_DEFAULT_BYTES: usize = 32768;
const MAX_REWRITE_OPS: usize = 64;
const MAX_PATH_BYTES: usize = 256;

/// Headers the gateway owns or that would leak credentials if a preset set
/// them. Names are lowercase; lookups lowercase the candidate.
const FORBIDDEN_HEADERS: [&str; 19] = [
    "authorization",
    "cookie",
    "host",
    "content-length",
    "content-type",
    "connection",
    "keep-alive",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "accept-encoding",
    "content-encoding",
    "x-api-key",
    "api-key",
    "x-goog-api-key",
    "x-request-id",
    "origin",
    "referer",
];

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub(crate) enum CompatError {
    #[error("invalid compatibility path")]
    Path,
    #[error("unknown rewrite operation")]
    Operation,
}

/// An endpoint path override must stay a path: no scheme, host, traversal,
/// query or fragment. The host always comes from the validated base URL.
pub(crate) fn valid_endpoint_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    !path.is_empty()
        && path.len() <= MAX_PATH_BYTES
        && path.starts_with('/')
        && !path.contains("//")
        && !path.contains('\\')
        && !lower.contains("%2e")
        && path.trim_end_matches('/') != "/v1/images/variations"
        && !path.contains("://")
        && !path.contains(['?', '#'])
        && !path.contains("..")
}

/// Header values must be representable by `HeaderValue::from_str`: visible
/// ASCII plus tab. Non-ASCII bytes would pass a control-character check but
/// fail at request time.
fn valid_header_value(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| byte == b'\t' || (0x20..=0x7e).contains(&byte))
}

/// JSON Pointer style path as accepted by the control plane: absolute, no
/// empty segments and no traversal.
pub(crate) fn valid_json_pointer(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= MAX_PATH_BYTES
        && path.starts_with('/')
        && !path.contains("//")
        && !path.contains("..")
}

fn is_http_token(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

fn lower(name: &str) -> String {
    name.to_ascii_lowercase()
}

/// Static request headers may not touch credentials, framing, hop-by-hop
/// headers or token-ne control headers.
pub(crate) fn forbidden_header(name: &str) -> bool {
    let name = lower(name);
    FORBIDDEN_HEADERS.contains(&name.as_str())
        || name.starts_with("proxy-")
        || name.starts_with("x-token-ne-")
}

/// Session headers follow the control plane's rule exactly: no proxy- prefix
/// check, because the server accepts such a name and core must not disagree.
pub(crate) fn forbidden_session_header(name: &str) -> bool {
    let name = lower(name);
    FORBIDDEN_HEADERS.contains(&name.as_str()) || name.starts_with("x-token-ne-")
}

/// True when the first JSON Pointer segment is a gateway-reserved body root.
pub(crate) fn reserved_body_path(path: &str) -> bool {
    let root = path
        .strip_prefix('/')
        .unwrap_or(path)
        .split('/')
        .next()
        .unwrap_or("");
    RESERVED_BODY_ROOTS.contains(&root)
}

/// The endpoint kind an upstream request targets after protocol conversion.
pub(crate) fn endpoint_kind(downstream_path: &str, direction: Option<Direction>) -> &'static str {
    match direction {
        Some(Direction::ResponsesToChat) => "chat_completions",
        Some(Direction::ChatToResponses) => "responses",
        None => match downstream_path {
            "/v1/responses" => "responses",
            "/v1/embeddings" => "embeddings",
            "/v1/images/generations" => "images_generations",
            "/v1/images/edits" => "images_edits",
            _ => "chat_completions",
        },
    }
}

pub(crate) fn endpoint_path<'a>(
    compatibility: Option<&'a Compatibility>,
    kind: &str,
) -> Option<&'a str> {
    compatibility
        .and_then(|compat| compat.endpoint_paths.get(kind))
        .map(String::as_str)
}

/// Whether applying this object can change the JSON body. A session header
/// alone does not force a body rewrite.
pub(crate) fn touches_body(compatibility: &Compatibility) -> bool {
    !compatibility.body_defaults.is_empty()
        || !compatibility.rewrite_ops.is_empty()
        || compatibility
            .transform_options
            .as_ref()
            .is_some_and(transform_is_active)
}

fn transform_is_active(options: &TransformOptions) -> bool {
    options.response_format_downgrade
        || options.tool_choice_auto
        || options.developer_to_system
        || options.force_array_stop
        || options.merge_consecutive_tool_calls
        || options.user_id_normalize
        || options.request_id_fallback
        || !options.reasoning_effort_map.is_empty()
        || !options.max_tokens_field.is_empty()
}

/// Apply the body half of the compatibility object in the documented order:
/// defaults, ordered rewrites, then generic transforms.
pub(crate) fn apply_body(
    compatibility: &Compatibility,
    value: &mut Value,
    session: Option<&str>,
) -> Result<(), CompatError> {
    if !value.is_object() {
        return Ok(());
    }
    apply_body_defaults(value, &compatibility.body_defaults);
    apply_rewrite_ops(value, &compatibility.rewrite_ops)?;
    if let Some(options) = &compatibility.transform_options {
        apply_transforms(value, options, session);
    }
    Ok(())
}

fn apply_body_defaults(value: &mut Value, defaults: &std::collections::BTreeMap<String, Value>) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    for (key, default) in defaults {
        if RESERVED_BODY_ROOTS.contains(&key.as_str()) {
            continue;
        }
        object.entry(key.clone()).or_insert_with(|| default.clone());
    }
}

fn pointer_tokens(path: &str) -> Option<Vec<&str>> {
    let rest = path.strip_prefix('/')?;
    if path.len() > MAX_PATH_BYTES || path.contains("//") || path.contains("..") {
        return None;
    }
    if rest.is_empty() {
        return Some(vec![""]);
    }
    Some(rest.split('/').collect())
}

fn array_index(token: &str) -> Option<usize> {
    if token.is_empty() || !token.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if token.len() > 1 && token.starts_with('0') {
        return None;
    }
    token.parse().ok()
}

fn get<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    let tokens = pointer_tokens(path)?;
    let mut current = value;
    for token in tokens {
        current = match current {
            Value::Object(map) => map.get(token)?,
            Value::Array(items) => items.get(array_index(token)?)?,
            _ => return None,
        };
    }
    Some(current)
}

/// Set a pointer, creating intermediate objects but never extending an array.
/// Structural misses are no-ops; the control plane already validated the path.
fn set(value: &mut Value, path: &str, new: Value) -> bool {
    let Some(tokens) = pointer_tokens(path) else {
        return false;
    };
    let Some((last, parents)) = tokens.split_last() else {
        return false;
    };
    let mut current = value;
    for token in parents {
        current = match current {
            Value::Object(map) => map
                .entry((*token).to_owned())
                .or_insert_with(|| Value::Object(Map::new())),
            Value::Array(items) => {
                match array_index(token).and_then(|index| items.get_mut(index)) {
                    Some(item) => item,
                    None => return false,
                }
            }
            _ => return false,
        };
    }
    match current {
        Value::Object(map) => {
            map.insert((*last).to_owned(), new);
            true
        }
        Value::Array(items) => match array_index(last).and_then(|index| items.get_mut(index)) {
            Some(item) => {
                *item = new;
                true
            }
            None => false,
        },
        _ => false,
    }
}

/// Delete a pointer. Arrays shift down; out-of-range indexes are no-ops.
fn delete(value: &mut Value, path: &str) -> bool {
    let Some(tokens) = pointer_tokens(path) else {
        return false;
    };
    let Some((last, parents)) = tokens.split_last() else {
        return false;
    };
    let mut current = value;
    for token in parents {
        current = match current {
            Value::Object(map) => match map.get_mut(*token) {
                Some(item) => item,
                None => return false,
            },
            Value::Array(items) => {
                match array_index(token).and_then(|index| items.get_mut(index)) {
                    Some(item) => item,
                    None => return false,
                }
            }
            _ => return false,
        };
    }
    match current {
        Value::Object(map) => map.remove(*last).is_some(),
        Value::Array(items) => match array_index(last) {
            Some(index) if index < items.len() => {
                items.remove(index);
                true
            }
            _ => false,
        },
        _ => false,
    }
}

fn when_matches(value: &Value, when: Option<&RewriteWhen>) -> bool {
    let Some(when) = when else {
        return true;
    };
    let found = get(value, &when.path);
    if let Some(exists) = when.exists
        && found.is_some() != exists
    {
        return false;
    }
    if let Some(equals) = &when.equals
        && found != Some(equals)
    {
        return false;
    }
    if let Some(not_equals) = &when.not_equals
        && found == Some(not_equals)
    {
        return false;
    }
    true
}

fn check_target(path: &str) -> Result<(), CompatError> {
    if pointer_tokens(path).is_none() || reserved_body_path(path) {
        return Err(CompatError::Path);
    }
    Ok(())
}

/// Apply ordered rewrite operations. Unknown operations fail explicitly: a
/// core must never silently skip a rule the control plane accepted.
pub(crate) fn apply_rewrite_ops(value: &mut Value, ops: &[RewriteOp]) -> Result<(), CompatError> {
    for op in ops {
        if !op.path.is_empty() {
            check_target(&op.path)?;
        }
        if !op.from.is_empty() {
            check_target(&op.from)?;
        }
        if !op.to.is_empty() {
            check_target(&op.to)?;
        }
        if op.op == "rename"
            && op
                .to
                .strip_prefix(&op.from)
                .is_some_and(|rest| rest.starts_with('/'))
        {
            return Err(CompatError::Path);
        }
        if let Some(when) = &op.when {
            check_target(&when.path)?;
        }
        if !when_matches(value, op.when.as_ref()) {
            continue;
        }
        match op.op.as_str() {
            "set" => {
                let new = op.value.clone().ok_or(CompatError::Operation)?;
                set(value, &op.path, new);
            }
            "set_if_absent" => {
                let new = op.value.clone().ok_or(CompatError::Operation)?;
                if get(value, &op.path).is_none() {
                    set(value, &op.path, new);
                }
            }
            "delete" => {
                delete(value, &op.path);
            }
            "rename" => {
                if op.from != op.to
                    && let Some(source) = get(value, &op.from).cloned()
                    && set(value, &op.to, source)
                {
                    delete(value, &op.from);
                }
            }
            "copy" => {
                if let Some(source) = get(value, &op.from).cloned() {
                    set(value, &op.to, source);
                }
            }
            _ => return Err(CompatError::Operation),
        }
    }
    Ok(())
}

fn apply_transforms(value: &mut Value, options: &TransformOptions, session: Option<&str>) {
    if options.response_format_downgrade {
        downgrade_response_format(value);
    }
    if options.tool_choice_auto {
        tool_choice_auto(value);
    }
    if options.developer_to_system {
        developer_to_system(value);
    }
    if options.force_array_stop {
        force_array_stop(value);
    }
    if options.merge_consecutive_tool_calls {
        merge_consecutive_tool_calls(value);
    }
    if options.user_id_normalize {
        normalize_user_id(value);
    }
    if options.request_id_fallback
        && let Some(session) = session
    {
        request_id_fallback(value, session);
    }
    if !options.max_tokens_field.is_empty() {
        rename_max_tokens(value, &options.max_tokens_field);
    }
    if !options.reasoning_effort_map.is_empty() {
        map_reasoning_effort(value, &options.reasoning_effort_map);
    }
}

fn downgrade_response_format(value: &mut Value) {
    let Some(format) = value
        .as_object_mut()
        .and_then(|object| object.get_mut("response_format"))
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    if format.get("type").and_then(Value::as_str) != Some("json_schema") {
        return;
    }
    format.insert("type".into(), Value::String("json_object".into()));
    format.remove("json_schema");
}

fn tool_choice_auto(value: &mut Value) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    if let Some(choice) = object.get_mut("tool_choice")
        && choice.as_str() != Some("auto")
    {
        *choice = Value::String("auto".into());
    }
}

fn developer_to_system(value: &mut Value) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    // Chat requests carry `messages`; Responses requests carry `input` items.
    for field in ["messages", "input"] {
        let Some(items) = object.get_mut(field).and_then(Value::as_array_mut) else {
            continue;
        };
        for item in items {
            let Some(item) = item.as_object_mut() else {
                continue;
            };
            if item.get("role").and_then(Value::as_str) == Some("developer") {
                item.insert("role".into(), Value::String("system".into()));
            }
        }
    }
}

fn force_array_stop(value: &mut Value) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    let Some(stop) = object.get("stop").and_then(Value::as_str) else {
        return;
    };
    let stop = stop.to_owned();
    object.insert("stop".into(), Value::Array(vec![Value::String(stop)]));
}

fn assistant_tool_calls(message: &Map<String, Value>) -> bool {
    message.get("role").and_then(Value::as_str) == Some("assistant")
        && message
            .get("tool_calls")
            .and_then(Value::as_array)
            .is_some_and(|calls| !calls.is_empty())
}

fn empty_content(message: &Map<String, Value>) -> bool {
    match message.get("content") {
        None | Some(Value::Null) => true,
        Some(Value::String(text)) => text.is_empty(),
        _ => false,
    }
}

/// Fold consecutive assistant tool-call messages into one so providers that
/// require a single assistant turn see one `tool_calls` array. A message with
/// non-empty content is never dropped.
fn merge_consecutive_tool_calls(value: &mut Value) {
    let Some(messages) = value.get_mut("messages").and_then(Value::as_array_mut) else {
        return;
    };
    let mut retained = Vec::with_capacity(messages.len());
    for mut message in std::mem::take(messages) {
        let can_merge = retained
            .last()
            .and_then(Value::as_object)
            .is_some_and(assistant_tool_calls)
            && message
                .as_object()
                .is_some_and(|current| assistant_tool_calls(current) && empty_content(current));
        if !can_merge {
            retained.push(message);
            continue;
        }
        let calls = message
            .as_object_mut()
            .and_then(|current| current.get_mut("tool_calls"))
            .and_then(Value::as_array_mut)
            .expect("assistant_tool_calls checked the array");
        retained
            .last_mut()
            .and_then(Value::as_object_mut)
            .and_then(|previous| previous.get_mut("tool_calls"))
            .and_then(Value::as_array_mut)
            .expect("assistant_tool_calls checked the array")
            .append(calls);
    }
    *messages = retained;
}

fn normalize_user_id(value: &mut Value) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    let Some(user) = object
        .get("user")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return;
    };
    let length = user.chars().count();
    if length < 6 {
        object.remove("user");
    } else if length > 128 {
        let truncated: String = user.chars().take(128).collect();
        object.insert("user".into(), Value::String(truncated));
    }
}

fn request_id_fallback(value: &mut Value, session: &str) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    let missing = object
        .get("request_id")
        .is_none_or(|id| id.is_null() || id.as_str() == Some(""));
    if missing {
        object.insert("request_id".into(), Value::String(session.to_owned()));
    }
}

fn rename_max_tokens(value: &mut Value, field: &str) {
    let (from, to) = match field {
        "max_tokens" => ("max_completion_tokens", "max_tokens"),
        "max_completion_tokens" => ("max_tokens", "max_completion_tokens"),
        _ => return,
    };
    let Some(object) = value.as_object_mut() else {
        return;
    };
    if object.contains_key(to) {
        return;
    }
    if let Some(limit) = object.remove(from) {
        object.insert(to.into(), limit);
    }
}

fn map_reasoning_effort(value: &mut Value, map: &std::collections::BTreeMap<String, String>) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    if let Some(effort) = object
        .get("reasoning_effort")
        .and_then(Value::as_str)
        .map(str::to_owned)
        && let Some(mapped) = map.get(&effort)
    {
        object.insert("reasoning_effort".into(), Value::String(mapped.clone()));
    }
    if let Some(reasoning) = object.get_mut("reasoning").and_then(Value::as_object_mut)
        && let Some(effort) = reasoning
            .get("effort")
            .and_then(Value::as_str)
            .map(str::to_owned)
        && let Some(mapped) = map.get(&effort)
    {
        reasoning.insert("effort".into(), Value::String(mapped.clone()));
    }
}

/// Derive the value used for the session header and `request_id` fallback.
///
/// `source=affinity` reuses the normalized affinity key and falls back to the
/// request-level UUID. `source=uuid` always uses the request UUID. Hashing
/// applies only to a real affinity key; a missing key sends the UUID as-is.
pub(crate) fn session_value(
    compatibility: &Compatibility,
    affinity_key: Option<&str>,
    request_uuid: &str,
    downstream_key_id: &str,
) -> Option<String> {
    let header = compatibility.session_header.as_ref();
    let fallback = compatibility
        .transform_options
        .as_ref()
        .is_some_and(|options| options.request_id_fallback);
    if header.is_none() && !fallback {
        return None;
    }
    let uses_affinity = header.is_none_or(|header| header.source == SessionHeaderSource::Affinity);
    let affinity = uses_affinity.then_some(affinity_key).flatten();
    let base = affinity.unwrap_or(request_uuid);
    let value = if header.is_some_and(|header| header.hash) && affinity.is_some() {
        session_hash(downstream_key_id, base)
    } else {
        base.to_owned()
    };
    // A hostile client can put control characters or non-ASCII bytes in its
    // affinity key. Never fail the request over a derived header: fall back to
    // the safe UUID.
    if !valid_header_value(&value) {
        return Some(request_uuid.to_owned());
    }
    Some(value)
}

/// `sha256(domain + downstream_key_id + affinity_key)`, first 32 hex chars.
/// The raw affinity key never reaches the upstream when hashing is requested.
pub(crate) fn session_hash(downstream_key_id: &str, affinity_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(SESSION_HASH_DOMAIN.as_bytes());
    hasher.update(downstream_key_id.as_bytes());
    hasher.update(affinity_key.as_bytes());
    let digest = hex::encode(hasher.finalize());
    digest[..32].to_owned()
}

fn valid_rewrite_op(op: &RewriteOp) -> bool {
    match op.op.as_str() {
        "set" | "set_if_absent" => !op.path.is_empty() && op.value.is_some(),
        "delete" => !op.path.is_empty(),
        "rename" | "copy" => {
            !op.from.is_empty()
                && !op.to.is_empty()
                && !(op.op == "rename"
                    && op
                        .to
                        .strip_prefix(&op.from)
                        .is_some_and(|rest| rest.starts_with('/')))
        }
        _ => false,
    }
}

/// Validate one compatibility object. The returned string is the field path
/// suffix the configuration error should point at.
pub(crate) fn validate_compatibility(compatibility: &Compatibility) -> Result<(), String> {
    for (kind, path) in &compatibility.endpoint_paths {
        if !ENDPOINT_KINDS.contains(&kind.as_str()) || !valid_endpoint_path(path) {
            return Err(format!("endpoint_paths.{kind}"));
        }
    }
    if compatibility.request_headers.len() > MAX_HEADERS {
        return Err("request_headers".into());
    }
    let mut total_header_bytes = 0;
    for (name, value) in &compatibility.request_headers {
        if !is_http_token(name) || forbidden_header(name) {
            return Err(format!("request_headers.{name}"));
        }
        if value.len() > MAX_HEADER_VALUE_BYTES || !valid_header_value(value) {
            return Err(format!("request_headers.{name}"));
        }
        total_header_bytes += name.len() + value.len();
    }
    if total_header_bytes > MAX_HEADER_BYTES {
        return Err("request_headers".into());
    }
    if compatibility.body_defaults.len() > MAX_BODY_DEFAULTS {
        return Err("body_defaults".into());
    }
    for key in compatibility.body_defaults.keys() {
        if RESERVED_BODY_ROOTS.contains(&key.as_str()) {
            return Err(format!("body_defaults.{key}"));
        }
    }
    let encoded =
        serde_json::to_vec(&compatibility.body_defaults).map_err(|_| "body_defaults".to_owned())?;
    if encoded.len() > MAX_BODY_DEFAULT_BYTES {
        return Err("body_defaults".into());
    }
    if compatibility.rewrite_ops.len() > MAX_REWRITE_OPS {
        return Err("rewrite_ops".into());
    }
    for (index, op) in compatibility.rewrite_ops.iter().enumerate() {
        if !valid_rewrite_op(op) {
            return Err(format!("rewrite_ops[{index}]"));
        }
        for target in [&op.path, &op.from, &op.to] {
            if !target.is_empty() && (!valid_json_pointer(target) || reserved_body_path(target)) {
                return Err(format!("rewrite_ops[{index}]"));
            }
        }
        if let Some(when) = &op.when
            && (!valid_json_pointer(&when.path) || reserved_body_path(&when.path))
        {
            return Err(format!("rewrite_ops[{index}].when.path"));
        }
    }
    if let Some(options) = &compatibility.transform_options
        && !matches!(
            options.max_tokens_field.as_str(),
            "" | "max_tokens" | "max_completion_tokens"
        )
    {
        return Err("transform_options.max_tokens_field".into());
    }
    if let Some(header) = &compatibility.session_header {
        if !is_http_token(&header.name) || forbidden_session_header(&header.name) {
            return Err("session_header.name".into());
        }
        if compatibility
            .request_headers
            .keys()
            .any(|name| name.eq_ignore_ascii_case(&header.name))
        {
            return Err("session_header.name".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{
        Compatibility, RewriteOp, RewriteWhen, SessionHeader, SessionHeaderSource, TransformOptions,
    };
    use serde_json::json;
    use std::collections::BTreeMap;

    fn set_op(path: &str, value: Value) -> RewriteOp {
        RewriteOp {
            op: "set".into(),
            path: path.into(),
            value: Some(value),
            ..Default::default()
        }
    }

    fn when(path: &str, equals: Option<Value>, exists: Option<bool>) -> RewriteWhen {
        RewriteWhen {
            path: path.into(),
            exists,
            equals,
            ..Default::default()
        }
    }

    #[test]
    fn body_defaults_never_overwrite_client_fields() {
        let compatibility = Compatibility {
            body_defaults: BTreeMap::from([
                ("temperature".into(), json!(0.7)),
                ("top_p".into(), json!(0.9)),
            ]),
            ..Default::default()
        };
        let mut body = json!({"model": "m", "temperature": 0.1});
        apply_body(&compatibility, &mut body, None).unwrap();
        assert_eq!(body["temperature"], 0.1);
        assert_eq!(body["top_p"], 0.9);
        // Reserved roots are never defaulted even if a bad snapshot slips in.
        let reserved = Compatibility {
            body_defaults: BTreeMap::from([("model".into(), json!("other"))]),
            ..Default::default()
        };
        let mut body = json!({"model": "m"});
        apply_body(&reserved, &mut body, None).unwrap();
        assert_eq!(body["model"], "m");
    }

    #[test]
    fn rewrite_ops_apply_in_order_with_conditions() {
        let ops = vec![
            set_op("/thinking/type", json!("enabled")),
            RewriteOp {
                op: "set_if_absent".into(),
                path: "/thinking/type".into(),
                value: Some(json!("disabled")),
                ..Default::default()
            },
            RewriteOp {
                op: "delete".into(),
                path: "/drop".into(),
                when: Some(when("/keep", Some(json!("on")), None)),
                ..Default::default()
            },
            RewriteOp {
                op: "delete".into(),
                path: "/keep".into(),
                when: Some(when("/keep", Some(json!("off")), None)),
                ..Default::default()
            },
            RewriteOp {
                op: "rename".into(),
                from: "/old".into(),
                to: "/new".into(),
                ..Default::default()
            },
            RewriteOp {
                op: "copy".into(),
                from: "/new".into(),
                to: "/copied".into(),
                when: Some(when("/missing", None, Some(false))),
                ..Default::default()
            },
            // Out-of-range array writes must not extend the array.
            set_op("/items/9", json!("x")),
        ];
        let mut body = json!({
            "thinking": {"type": "none"},
            "drop": 1,
            "keep": "on",
            "old": "value",
            "items": ["a"]
        });
        apply_rewrite_ops(&mut body, &ops).unwrap();
        assert_eq!(body["thinking"]["type"], "enabled");
        assert!(body.get("drop").is_none());
        assert_eq!(body["keep"], "on");
        assert!(body.get("old").is_none());
        assert_eq!(body["new"], "value");
        assert_eq!(body["copied"], "value");
        assert_eq!(body["items"], json!(["a"]));
    }

    #[test]
    fn rewrite_condition_exists_and_not_equals_gate_the_operation() {
        let ops = vec![
            set_op("/flag", json!("set")),
            RewriteOp {
                op: "set".into(),
                path: "/when_present".into(),
                value: Some(json!(true)),
                when: Some(when("/flag", None, Some(true))),
                ..Default::default()
            },
            RewriteOp {
                op: "set".into(),
                path: "/when_absent".into(),
                value: Some(json!(true)),
                when: Some(when("/missing", None, Some(false))),
                ..Default::default()
            },
            RewriteOp {
                op: "set".into(),
                path: "/not_equal".into(),
                value: Some(json!(true)),
                when: Some(RewriteWhen {
                    path: "/flag".into(),
                    exists: Some(true),
                    not_equals: Some(json!("other")),
                    ..Default::default()
                }),
                ..Default::default()
            },
            RewriteOp {
                op: "set".into(),
                path: "/equal_but_exists_false".into(),
                value: Some(json!(true)),
                when: Some(when("/flag", Some(json!("set")), Some(false))),
                ..Default::default()
            },
        ];
        let mut body = json!({});
        apply_rewrite_ops(&mut body, &ops).unwrap();
        assert_eq!(body["when_present"], true);
        assert_eq!(body["when_absent"], true);
        assert_eq!(body["not_equal"], true);
        assert!(body.get("equal_but_exists_false").is_none());
    }

    #[test]
    fn unknown_rewrite_operation_fails_explicitly() {
        let ops = vec![RewriteOp {
            op: "explode".into(),
            path: "/x".into(),
            ..Default::default()
        }];
        let mut body = json!({});
        assert_eq!(
            apply_rewrite_ops(&mut body, &ops),
            Err(CompatError::Operation)
        );
        // Reserved targets fail closed even if validation was bypassed.
        let ops = vec![RewriteOp {
            op: "delete".into(),
            path: "/messages/0".into(),
            ..Default::default()
        }];
        assert_eq!(apply_rewrite_ops(&mut body, &ops), Err(CompatError::Path));
        let ops = vec![RewriteOp {
            op: "rename".into(),
            from: "/a".into(),
            to: "/a/b".into(),
            ..Default::default()
        }];
        assert_eq!(apply_rewrite_ops(&mut body, &ops), Err(CompatError::Path));
    }

    #[test]
    fn a_present_null_rewrite_value_is_not_a_missing_value() {
        let op: RewriteOp = serde_json::from_value(json!({
            "op": "set", "path": "/x", "value": null
        }))
        .unwrap();
        assert_eq!(op.value, Some(Value::Null));
        let missing: RewriteOp =
            serde_json::from_value(json!({"op": "delete", "path": "/x"})).unwrap();
        assert_eq!(missing.value, None);
        let compatibility = Compatibility {
            rewrite_ops: vec![op],
            ..Default::default()
        };
        assert_eq!(validate_compatibility(&compatibility), Ok(()));
        let mut body = json!({"x": 1});
        apply_body(&compatibility, &mut body, None).unwrap();
        assert_eq!(body["x"], Value::Null);
    }

    #[test]
    fn json_schema_downgrade_matches_the_preset_shape() {
        let compatibility = Compatibility {
            transform_options: Some(TransformOptions {
                response_format_downgrade: true,
                ..Default::default()
            }),
            ..Default::default()
        };
        let mut body = json!({
            "model": "m",
            "response_format": {"type": "json_schema", "json_schema": {"name": "x"}}
        });
        apply_body(&compatibility, &mut body, None).unwrap();
        assert_eq!(body["response_format"]["type"], "json_object");
        assert!(body["response_format"].get("json_schema").is_none());

        let mut text = json!({"response_format": {"type": "text"}});
        apply_body(&compatibility, &mut text, None).unwrap();
        assert_eq!(text["response_format"]["type"], "text");
    }

    #[test]
    fn transforms_cover_the_generic_vendor_differences() {
        let compatibility = Compatibility {
            transform_options: Some(TransformOptions {
                tool_choice_auto: true,
                developer_to_system: true,
                force_array_stop: true,
                merge_consecutive_tool_calls: true,
                user_id_normalize: true,
                request_id_fallback: true,
                max_tokens_field: "max_completion_tokens".into(),
                reasoning_effort_map: BTreeMap::from([("high".into(), "max".into())]),
                ..Default::default()
            }),
            ..Default::default()
        };
        let mut body = json!({
            "model": "m",
            "messages": [
                {"role": "developer", "content": "rules"},
                {"role": "assistant", "content": null, "tool_calls": [{"id": "a"}]},
                {"role": "assistant", "tool_calls": [{"id": "b"}]},
                {"role": "assistant", "content": "answer", "tool_calls": [{"id": "c"}]}
            ],
            "tool_choice": {"type": "function", "function": {"name": "read"}},
            "stop": "\n\n",
            "user": "short",
            "max_tokens": 64,
            "reasoning_effort": "high"
        });
        apply_body(&compatibility, &mut body, Some("session-value")).unwrap();
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["messages"].as_array().unwrap().len(), 3);
        assert_eq!(
            body["messages"][1]["tool_calls"],
            json!([{"id": "a"}, {"id": "b"}])
        );
        assert_eq!(body["messages"][2]["tool_calls"], json!([{"id": "c"}]));
        assert_eq!(body["tool_choice"], "auto");
        assert_eq!(body["stop"], json!(["\n\n"]));
        assert!(body.get("user").is_none());
        assert_eq!(body["max_completion_tokens"], 64);
        assert!(body.get("max_tokens").is_none());
        assert_eq!(body["reasoning_effort"], "max");
        assert_eq!(body["request_id"], "session-value");

        let mut long = json!({"user": "u".repeat(200)});
        apply_body(&compatibility, &mut long, None).unwrap();
        assert_eq!(long["user"].as_str().unwrap().chars().count(), 128);
    }

    #[test]
    fn endpoint_kind_follows_the_upstream_protocol() {
        assert_eq!(
            endpoint_kind("/v1/chat/completions", Some(Direction::ChatToResponses)),
            "responses"
        );
        assert_eq!(
            endpoint_kind("/v1/responses", Some(Direction::ResponsesToChat)),
            "chat_completions"
        );
        assert_eq!(
            endpoint_kind("/v1/chat/completions", None),
            "chat_completions"
        );
        assert_eq!(endpoint_kind("/v1/embeddings", None), "embeddings");
        assert_eq!(endpoint_kind("/v1/images/edits", None), "images_edits");
        let compatibility = Compatibility {
            endpoint_paths: BTreeMap::from([(
                "chat_completions".into(),
                "/chat/completions".into(),
            )]),
            ..Default::default()
        };
        assert_eq!(
            endpoint_path(Some(&compatibility), "chat_completions"),
            Some("/chat/completions")
        );
        assert_eq!(endpoint_path(Some(&compatibility), "responses"), None);
        assert_eq!(endpoint_path(None, "chat_completions"), None);
    }

    #[test]
    fn session_header_hashes_affinity_and_falls_back_to_uuid() {
        let hashed = Compatibility {
            session_header: Some(SessionHeader {
                name: "x-opencode-session".into(),
                source: SessionHeaderSource::Affinity,
                hash: true,
            }),
            ..Default::default()
        };
        let first = session_value(&hashed, Some("conv-1"), "uuid-a", "key-1").unwrap();
        assert_eq!(first.len(), 32);
        assert!(first.bytes().all(|b| b.is_ascii_hexdigit()));
        // The same conversation and key are stable; the request UUID is ignored.
        assert_eq!(
            session_value(&hashed, Some("conv-1"), "uuid-b", "key-1").unwrap(),
            first
        );
        assert_ne!(
            session_value(&hashed, Some("conv-2"), "uuid-a", "key-1").unwrap(),
            first
        );
        assert_ne!(
            session_value(&hashed, Some("conv-1"), "uuid-a", "key-2").unwrap(),
            first
        );
        // No affinity key: the request-level UUID is sent as-is, never hashed.
        assert_eq!(
            session_value(&hashed, None, "uuid-a", "key-1").unwrap(),
            "uuid-a"
        );
        assert_eq!(
            session_hash("key-1", "conv-1"),
            first,
            "session_value must use the documented hash"
        );

        let uuid = Compatibility {
            session_header: Some(SessionHeader {
                name: "x-session".into(),
                source: SessionHeaderSource::Uuid,
                hash: true,
            }),
            ..Default::default()
        };
        assert_eq!(
            session_value(&uuid, Some("conv-1"), "uuid-a", "key-1").unwrap(),
            "uuid-a"
        );

        // request_id_fallback derives a value even without a session header.
        let fallback = Compatibility {
            transform_options: Some(TransformOptions {
                request_id_fallback: true,
                ..Default::default()
            }),
            ..Default::default()
        };
        assert_eq!(
            session_value(&fallback, Some("conv-1"), "uuid-a", "key-1").unwrap(),
            "conv-1"
        );
        assert_eq!(
            session_value(&fallback, None, "uuid-a", "key-1").unwrap(),
            "uuid-a"
        );
        assert_eq!(
            session_value(&Compatibility::default(), Some("conv-1"), "uuid-a", "key-1"),
            None
        );

        // A hostile affinity key never becomes an invalid header value.
        let plain = Compatibility {
            session_header: Some(SessionHeader {
                name: "x-session".into(),
                source: SessionHeaderSource::Affinity,
                hash: false,
            }),
            ..Default::default()
        };
        assert_eq!(
            session_value(&plain, Some("bad\r\nvalue"), "uuid-a", "key-1").unwrap(),
            "uuid-a"
        );
        assert_eq!(
            session_value(&plain, Some("会话"), "uuid-a", "key-1").unwrap(),
            "uuid-a"
        );
    }

    #[test]
    fn validation_rejects_invalid_paths_headers_and_conflicts() {
        assert!(
            serde_json::from_value::<RewriteWhen>(json!({"path": "/x", "exists": null})).is_err()
        );
        let missing: RewriteWhen = serde_json::from_value(json!({"path": "/x"})).unwrap();
        assert_eq!(missing.exists, None);
        let cases = [
            Compatibility {
                endpoint_paths: BTreeMap::from([("chat".into(), "/chat".into())]),
                ..Default::default()
            },
            Compatibility {
                endpoint_paths: BTreeMap::from([(
                    "chat_completions".into(),
                    "chat/completions".into(),
                )]),
                ..Default::default()
            },
            Compatibility {
                endpoint_paths: BTreeMap::from([(
                    "chat_completions".into(),
                    "/v1/../admin".into(),
                )]),
                ..Default::default()
            },
            Compatibility {
                endpoint_paths: BTreeMap::from([(
                    "chat_completions".into(),
                    "/chat/completions?x=1".into(),
                )]),
                ..Default::default()
            },
            Compatibility {
                endpoint_paths: BTreeMap::from([(
                    "images_generations".into(),
                    "/v1/images/variations".into(),
                )]),
                ..Default::default()
            },
            Compatibility {
                endpoint_paths: BTreeMap::from([(
                    "images_generations".into(),
                    "/v1/images/variations/".into(),
                )]),
                ..Default::default()
            },
            Compatibility {
                endpoint_paths: BTreeMap::from([(
                    "chat_completions".into(),
                    "/v1/%2e%2e/variations".into(),
                )]),
                ..Default::default()
            },
            Compatibility {
                endpoint_paths: BTreeMap::from([(
                    "chat_completions".into(),
                    "//collector.example/x".into(),
                )]),
                ..Default::default()
            },
            Compatibility {
                endpoint_paths: BTreeMap::from([(
                    "chat_completions".into(),
                    "/\\collector.example/x".into(),
                )]),
                ..Default::default()
            },
            Compatibility {
                request_headers: BTreeMap::from([("Bad Header".into(), "x".into())]),
                ..Default::default()
            },
            Compatibility {
                request_headers: BTreeMap::from([("Authorization".into(), "Bearer x".into())]),
                ..Default::default()
            },
            Compatibility {
                request_headers: BTreeMap::from([("X-Request-Id".into(), "x".into())]),
                ..Default::default()
            },
            Compatibility {
                request_headers: BTreeMap::from([("X-Title".into(), "a\r\nb".into())]),
                ..Default::default()
            },
            Compatibility {
                request_headers: BTreeMap::from([("X-Title".into(), "café".into())]),
                ..Default::default()
            },
            Compatibility {
                body_defaults: BTreeMap::from([("messages".into(), json!([]))]),
                ..Default::default()
            },
            Compatibility {
                rewrite_ops: vec![RewriteOp {
                    op: "delete".into(),
                    path: "/model".into(),
                    ..Default::default()
                }],
                ..Default::default()
            },
            Compatibility {
                rewrite_ops: vec![RewriteOp {
                    op: "move".into(),
                    path: "/x".into(),
                    value: Some(json!(1)),
                    ..Default::default()
                }],
                ..Default::default()
            },
            Compatibility {
                rewrite_ops: vec![RewriteOp {
                    op: "rename".into(),
                    from: "/a".into(),
                    to: "/a/b".into(),
                    ..Default::default()
                }],
                ..Default::default()
            },
            Compatibility {
                transform_options: Some(TransformOptions {
                    max_tokens_field: "tokens".into(),
                    ..Default::default()
                }),
                ..Default::default()
            },
            Compatibility {
                session_header: Some(SessionHeader {
                    name: "authorization".into(),
                    source: SessionHeaderSource::Affinity,
                    hash: false,
                }),
                ..Default::default()
            },
            Compatibility {
                request_headers: BTreeMap::from([("X-Title".into(), "bad\u{7f}value".into())]),
                ..Default::default()
            },
            Compatibility {
                request_headers: BTreeMap::from([("x-session".into(), "1".into())]),
                session_header: Some(SessionHeader {
                    name: "x-session".into(),
                    source: SessionHeaderSource::Affinity,
                    hash: false,
                }),
                ..Default::default()
            },
            Compatibility {
                request_headers: BTreeMap::from([("X-Session".into(), "1".into())]),
                session_header: Some(SessionHeader {
                    name: "x-session".into(),
                    source: SessionHeaderSource::Affinity,
                    hash: false,
                }),
                ..Default::default()
            },
        ];
        for case in cases {
            assert!(
                validate_compatibility(&case).is_err(),
                "accepted an invalid compatibility object"
            );
        }
        let valid = Compatibility {
            endpoint_paths: BTreeMap::from([(
                "chat_completions".into(),
                "/chat/completions".into(),
            )]),
            request_headers: BTreeMap::from([("X-Title".into(), "token-ne".into())]),
            body_defaults: BTreeMap::from([("temperature".into(), json!(0.2))]),
            rewrite_ops: vec![set_op("/thinking/type", json!("enabled"))],
            transform_options: Some(TransformOptions {
                request_id_fallback: true,
                max_tokens_field: "max_completion_tokens".into(),
                ..Default::default()
            }),
            session_header: Some(SessionHeader {
                name: "x-opencode-session".into(),
                source: SessionHeaderSource::Affinity,
                hash: true,
            }),
        };
        assert_eq!(validate_compatibility(&valid), Ok(()));
    }
}
