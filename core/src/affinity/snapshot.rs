use super::model::{AffinityKey, Fallback};
use serde::Deserialize;
use serde_json::Value;

#[derive(Clone, Debug, Deserialize, Default)]
pub(super) struct SnapshotPage {
    #[serde(default)]
    pub(super) manual_epoch: u64,
    #[serde(default)]
    pub(super) keys: Vec<SnapshotKey>,
    #[serde(default)]
    pub(super) next_cursor: String,
}

#[derive(Clone, Debug, Deserialize, Default)]
pub(super) struct SnapshotKey {
    #[serde(default)]
    pub(super) epoch: u64,
    #[serde(default)]
    pub(super) downstream_key_id: String,
    #[serde(default)]
    pub(super) prompt_cache_key: String,
    #[serde(default)]
    pub(super) fallback: Option<Fallback>,
    #[serde(default)]
    pub(super) exacts: Vec<SnapshotBinding>,
}

#[derive(Clone, Debug, Deserialize, Default)]
pub(super) struct SnapshotBinding {
    #[serde(default)]
    pub(super) resolved_model_id: String,
    #[serde(default)]
    pub(super) upstream_id: String,
    #[serde(default)]
    pub(super) generation: u64,
    #[serde(default)]
    pub(super) source: String,
    #[serde(default)]
    pub(super) recent_upstreams: Vec<String>,
    #[serde(default)]
    pub(super) last_input_tokens: Option<u64>,
}

pub(super) struct ObserveJob {
    pub(super) body: Value,
    /// Upstream that produced the complete success; only its fault clears.
    pub(super) upstream_id: String,
    pub(super) key: AffinityKey,
    pub(super) bytes: usize,
}
