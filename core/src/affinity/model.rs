use serde::{Deserialize, Serialize};

/// A conversation is identified by the downstream key plus the prompt cache
/// key. The resolved model is part of the binding key, so one conversation can
/// hold a different upstream owner per model.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct AffinityKey {
    pub downstream_key_id: String,
    pub prompt_cache_key: String,
    pub resolved_model_id: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Binding {
    pub upstream_id: String,
    #[serde(default)]
    pub generation: u64,
    #[serde(default)]
    pub source: String,
    /// Most recent complete-success prompt token count for this binding.
    #[serde(default)]
    pub last_input_tokens: Option<u64>,
}

#[derive(Clone, Debug, Deserialize)]
pub(super) struct Fallback {
    pub(super) upstream_id: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct Resolution {
    #[serde(default)]
    pub epoch: u64,
    #[serde(default)]
    pub(super) fallback: Option<Fallback>,
    #[serde(default)]
    pub(super) exact: Option<Binding>,
    /// Bounded most-recently-successful upstream list for this affinity key and
    /// resolved model. The control plane owns the truth; cores only read it.
    #[serde(default)]
    pub recent_upstreams: Vec<String>,
}

impl Resolution {
    pub fn exact_upstream(&self) -> Option<(&str, u64)> {
        self.exact
            .as_ref()
            .map(|binding| (binding.upstream_id.as_str(), binding.generation))
    }
    /// A manual fallback or manual_seed target is a hard constraint: cooling it
    pub fn manual_target(&self) -> Option<&str> {
        if let Some(exact) = &self.exact {
            return (exact.source == "manual_seed").then_some(exact.upstream_id.as_str());
        }
        self.fallback
            .as_ref()
            .map(|fallback| fallback.upstream_id.as_str())
    }
    pub(super) fn is_empty(&self) -> bool {
        self.fallback.is_none() && self.exact.is_none()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Fresh,
    Exact,
    TemporaryFailover,
    FaultFailover,
    TierPreference,
    Manual,
    Disabled,
}

impl Source {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fresh => "fresh",
            Self::Exact => "exact",
            Self::TemporaryFailover => "temporary_failover",
            Self::FaultFailover => "fault_failover",
            Self::TierPreference => "tier_preference",
            Self::Manual => "manual",
            Self::Disabled => "disabled",
        }
    }
}

/// Routing decision for one request. `exact_generation` is absent when the
/// first attempt did not use an exact binding, so a fallback recovery cannot
/// be mistaken for an authoritative bind.
#[derive(Clone, Debug)]
pub struct Selection {
    pub epoch: u64,
    pub source: Source,
    /// Stable code for the first-candidate decision. Recorded verbatim in the
    /// trace so the UI never has to reconstruct the reason in prose.
    pub reason_code: &'static str,
    pub exact_generation: Option<u64>,
    pub target_upstream_id: Option<String>,
    /// The control-plane binding origin when the target came from an exact or
    /// manual binding; `None` for a fresh conversation.
    pub binding_source: Option<String>,
    /// Bounded most-recently-successful upstreams used to rank candidates when
    /// there is no hard target. Recorded so the trace can explain the order.
    pub recent_upstreams: Vec<String>,
    /// A manual fallback or manual_seed binding must not fail over to another
    /// candidate; the request returns an upstream error instead.
    pub hard: bool,
    /// A hard target that is not currently routable blocks the request instead
    /// of silently selecting another upstream.
    pub blocked: bool,
}
