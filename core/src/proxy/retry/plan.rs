//! Attempt sequence for text and image endpoints.
//!
//! The affinity target is retried in place before the request switches away.
//! Hard failures (auth, protocol, redirects) get one in-place retry; transient
//! failures (5xx and connect/DNS/TLS) keep retrying the target until the last
//! attempt, which switches. Without an affinity target every attempt switches.

use crate::affinity::Selection;
use crate::config::{ErrorClass, UpstreamTier};
use crate::proxy::attempt::Failure;
use crate::proxy::routing::Candidate;
use std::collections::VecDeque;

#[derive(Clone, Copy, PartialEq, Eq)]
enum InPlace {
    Hard,
    Transient,
    No,
}

pub(super) struct AttemptCursor<'a> {
    budget: u32,
    used: u32,
    affinity: Option<Candidate<'a>>,
    others: VecDeque<Candidate<'a>>,
    hard_used: bool,
    current_is_affinity: bool,
    pending: Option<Candidate<'a>>,
    manual: bool,
    image: bool,
}

impl<'a> AttemptCursor<'a> {
    pub(super) fn new(
        candidates: Vec<Candidate<'a>>,
        selection: Option<&Selection>,
        max_attempts: u32,
        image: bool,
    ) -> Self {
        if image {
            let first = candidates.into_iter().next();
            let budget = first
                .map(|candidate| candidate.upstream.image_max_attempts)
                .unwrap_or(0);
            return Self {
                budget,
                used: 0,
                affinity: first,
                others: VecDeque::new(),
                hard_used: false,
                current_is_affinity: true,
                pending: first,
                manual: false,
                image: true,
            };
        }
        if selection.is_some_and(|selection| selection.hard) {
            // rank puts the hard target first; manual bindings never fail over.
            let first = candidates.into_iter().next();
            return Self {
                budget: 1,
                used: 0,
                affinity: first,
                others: VecDeque::new(),
                hard_used: false,
                current_is_affinity: true,
                pending: first,
                manual: true,
                image: false,
            };
        }
        let has_last_resort = candidates
            .iter()
            .any(|candidate| candidate.tier == UpstreamTier::LastResort);
        let cap = if has_last_resort { 4 } else { 3 };
        let budget = max_attempts.min(cap);
        let target = selection.and_then(|selection| selection.target_upstream_id.as_deref());
        let mut affinity = None;
        let mut others = VecDeque::new();
        if let Some(target) = target
            && let Some(index) = candidates
                .iter()
                .position(|candidate| candidate.upstream.id == target)
        {
            affinity = Some(candidates[index]);
            for (position, candidate) in candidates.into_iter().enumerate() {
                if position != index {
                    others.push_back(candidate);
                }
            }
        } else {
            others.extend(candidates);
        }
        let pending = affinity.or_else(|| others.pop_front());
        Self {
            budget,
            used: 0,
            affinity,
            others,
            hard_used: false,
            current_is_affinity: affinity.is_some(),
            pending,
            manual: false,
            image: false,
        }
    }

    pub(super) fn next(&mut self) -> Option<Candidate<'a>> {
        let candidate = self.pending.take()?;
        self.used += 1;
        self.current_is_affinity = self
            .affinity
            .is_some_and(|affinity| affinity.upstream.id == candidate.upstream.id);
        Some(candidate)
    }

    /// Drop a candidate that turned out to have no usable egress. A skipped
    /// attempt never sent anything, so it must not spend budget, and a skipped
    /// affinity target must leave the sequence so a later retry cannot put the
    /// same dead candidate back at the front.
    pub(super) fn skip(&mut self) {
        self.used = self.used.saturating_sub(1);
        if self.current_is_affinity {
            self.affinity = None;
            self.current_is_affinity = false;
        }
        self.pending = self.others.pop_front();
    }

    pub(super) fn pending_upstream(&self) -> Option<&str> {
        self.pending.map(|candidate| candidate.upstream.id.as_str())
    }

    /// Reserve the next attempt after a failure. Returns false when the budget
    /// is exhausted or the failure class does not allow another try.
    pub(super) fn plan_retry(&mut self, failure: &Failure) -> bool {
        if self.used >= self.budget || self.manual {
            return false;
        }
        if self.image {
            // The caller's uncharged-failure check decides whether this retry
            // is allowed; image endpoints never switch candidates.
            self.pending = self.affinity;
            return self.pending.is_some();
        }
        if !self.current_is_affinity {
            self.pending = self.others.pop_front();
            return self.pending.is_some();
        }
        match in_place(failure) {
            InPlace::Hard => {
                if self.others.is_empty() {
                    // One in-place retry is the whole allowance when there is
                    // nowhere to switch; repeating a 401/403/3xx to the budget
                    // would only spend time.
                    self.pending = if self.hard_used {
                        None
                    } else {
                        self.hard_used = true;
                        self.affinity
                    };
                } else if self.hard_used {
                    self.pending = self.others.pop_front();
                } else {
                    self.hard_used = true;
                    self.pending = self.affinity;
                }
            }
            InPlace::Transient => {
                if self.others.is_empty() || self.used + 1 < self.budget {
                    self.pending = self.affinity;
                } else {
                    self.pending = self.others.pop_front();
                }
            }
            InPlace::No => {
                self.pending = self.others.pop_front();
            }
        }
        self.pending.is_some()
    }
}

fn in_place(failure: &Failure) -> InPlace {
    if failure.code == "upstream_encoding_error" {
        return InPlace::No;
    }
    if let Some(status) = failure.upstream {
        return match status {
            401 | 403 | 100..=199 | 300..=399 => InPlace::Hard,
            500..=599 => InPlace::Transient,
            _ => InPlace::No,
        };
    }
    match failure.class {
        ErrorClass::ConnectError | ErrorClass::DnsError | ErrorClass::TlsError => {
            InPlace::Transient
        }
        _ => InPlace::No,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::affinity::{Selection, Source};
    use crate::config::{AuthStyle, Upstream, UpstreamModel};
    use axum::http::StatusCode;

    fn upstream(id: &str, tier: UpstreamTier) -> Upstream {
        Upstream {
            id: id.into(),
            name: id.into(),
            base_url: "https://example.test".into(),
            auth_style: AuthStyle::Bearer,
            api_key: "key".into(),
            enabled: tier.routable(),
            tier: Some(tier),
            connect_timeout_ms: None,
            first_byte_timeout_ms: None,
            idle_timeout_ms: None,
            wire_protocol: None,
            egress_proxy_id: None,
            egress_proxy_ids: Vec::new(),
            egress_selection: None,
            request_compression_algorithm: Default::default(),
            image_max_attempts: 1,
            compatibility: None,
        }
    }

    fn model(id: &str) -> UpstreamModel {
        UpstreamModel {
            upstream_id: id.into(),
            model_id: "gpt".into(),
            upstream_model_id: "up".into(),
            enabled: true,
            tier: None,
        }
    }

    fn candidate<'a>(upstream: &'a Upstream, capability: &'a UpstreamModel) -> Candidate<'a> {
        Candidate {
            upstream,
            capability,
            tier: upstream.tier(),
        }
    }

    fn selection(target: Option<&str>, hard: bool) -> Selection {
        Selection {
            epoch: 1,
            source: if hard { Source::Manual } else { Source::Exact },
            reason_code: "affinity_exact_binding",
            exact_generation: Some(1),
            target_upstream_id: target.map(str::to_owned),
            binding_source: Some("automatic".into()),
            recent_upstreams: Vec::new(),
            hard,
            blocked: false,
        }
    }

    fn failure(status: u16) -> Failure {
        Failure {
            class: ErrorClass::UpstreamHttpError,
            status: StatusCode::BAD_GATEWAY,
            code: "test",
            retry: true,
            rewrite: false,
            upstream: Some(status),
        }
    }

    fn run(cursor: &mut AttemptCursor<'_>, statuses: &[u16]) -> Vec<String> {
        let mut seen = Vec::new();
        let mut index = 0;
        while let Some(candidate) = cursor.next() {
            seen.push(candidate.upstream.id.clone());
            if index >= statuses.len() || !cursor.plan_retry(&failure(statuses[index])) {
                break;
            }
            index += 1;
        }
        seen
    }

    #[test]
    fn transient_failures_keep_the_affinity_target_until_the_last_attempt() {
        let a = upstream("a", UpstreamTier::Standard);
        let b = upstream("b", UpstreamTier::Standard);
        let c = upstream("c", UpstreamTier::Standard);
        let (ma, mb, mc) = (model("a"), model("b"), model("c"));
        let candidates = vec![candidate(&a, &ma), candidate(&b, &mb), candidate(&c, &mc)];
        let mut cursor =
            AttemptCursor::new(candidates, Some(&selection(Some("a"), false)), 4, false);
        assert_eq!(run(&mut cursor, &[500, 500]), ["a", "a", "b"]);
    }

    #[test]
    fn hard_failures_get_one_in_place_retry_then_switch_each_attempt() {
        let a = upstream("a", UpstreamTier::Standard);
        let b = upstream("b", UpstreamTier::Standard);
        let c = upstream("c", UpstreamTier::LastResort);
        let (ma, mb, mc) = (model("a"), model("b"), model("c"));
        let candidates = vec![candidate(&a, &ma), candidate(&b, &mb), candidate(&c, &mc)];
        let mut cursor =
            AttemptCursor::new(candidates, Some(&selection(Some("a"), false)), 4, false);
        assert_eq!(run(&mut cursor, &[401, 401, 401]), ["a", "a", "b", "c"]);
    }

    #[test]
    fn hard_failure_without_alternatives_retries_once() {
        let a = upstream("a", UpstreamTier::Standard);
        let ma = model("a");
        let candidates = vec![candidate(&a, &ma)];
        let mut cursor =
            AttemptCursor::new(candidates, Some(&selection(Some("a"), false)), 3, false);
        assert_eq!(run(&mut cursor, &[401, 401]), ["a", "a"]);
    }

    #[test]
    fn without_affinity_every_attempt_switches() {
        let a = upstream("a", UpstreamTier::Standard);
        let b = upstream("b", UpstreamTier::Standard);
        let c = upstream("c", UpstreamTier::Standard);
        let (ma, mb, mc) = (model("a"), model("b"), model("c"));
        let candidates = vec![candidate(&a, &ma), candidate(&b, &mb), candidate(&c, &mc)];
        let mut cursor = AttemptCursor::new(candidates, None, 3, false);
        assert_eq!(run(&mut cursor, &[500, 500]), ["a", "b", "c"]);
    }

    #[test]
    fn manual_bindings_take_one_attempt() {
        let a = upstream("a", UpstreamTier::Standard);
        let ma = model("a");
        let candidates = vec![candidate(&a, &ma)];
        let mut cursor =
            AttemptCursor::new(candidates, Some(&selection(Some("a"), true)), 4, false);
        assert_eq!(run(&mut cursor, &[500]), ["a"]);
    }

    #[test]
    fn last_resort_raises_the_budget_to_four() {
        let a = upstream("a", UpstreamTier::Primary);
        let b = upstream("b", UpstreamTier::LastResort);
        let (ma, mb) = (model("a"), model("b"));
        let candidates = vec![candidate(&a, &ma), candidate(&b, &mb)];
        let mut cursor =
            AttemptCursor::new(candidates, Some(&selection(Some("a"), false)), 4, false);
        assert_eq!(run(&mut cursor, &[500, 500, 500]), ["a", "a", "a", "b"]);
    }

    #[test]
    fn binding_last_resort_raises_the_budget_to_four() {
        let a = upstream("a", UpstreamTier::Primary);
        let b = upstream("b", UpstreamTier::Standard);
        let (ma, mb) = (model("a"), model("b"));
        let candidates = vec![
            candidate(&a, &ma),
            Candidate {
                upstream: &b,
                capability: &mb,
                tier: UpstreamTier::LastResort,
            },
        ];
        let mut cursor =
            AttemptCursor::new(candidates, Some(&selection(Some("a"), false)), 4, false);
        assert_eq!(run(&mut cursor, &[500, 500, 500]), ["a", "a", "a", "b"]);
    }

    #[test]
    fn image_retries_repeat_the_same_candidate_within_its_budget() {
        let mut a = upstream("a", UpstreamTier::Standard);
        a.image_max_attempts = 3;
        let b = upstream("b", UpstreamTier::Standard);
        let (ma, mb) = (model("a"), model("b"));
        let candidates = vec![candidate(&a, &ma), candidate(&b, &mb)];
        let mut cursor = AttemptCursor::new(candidates, None, 4, true);
        assert_eq!(run(&mut cursor, &[500, 500]), ["a", "a", "a"]);
    }

    #[test]
    fn skipping_a_candidate_advances_without_spending_budget() {
        let a = upstream("a", UpstreamTier::Standard);
        let b = upstream("b", UpstreamTier::Standard);
        let (ma, mb) = (model("a"), model("b"));
        let candidates = vec![candidate(&a, &ma), candidate(&b, &mb)];
        let mut cursor = AttemptCursor::new(candidates, None, 3, false);
        assert_eq!(cursor.next().expect("first").upstream.id, "a");
        cursor.skip();
        assert_eq!(
            cursor.used, 0,
            "a skipped attempt never sends and costs no budget"
        );
        assert_eq!(cursor.next().expect("second").upstream.id, "b");
    }

    #[test]
    fn skipping_the_affinity_target_does_not_restore_it() {
        let a = upstream("a", UpstreamTier::Primary);
        let b = upstream("b", UpstreamTier::Standard);
        let (ma, mb) = (model("a"), model("b"));
        let candidates = vec![candidate(&a, &ma), candidate(&b, &mb)];
        let mut cursor =
            AttemptCursor::new(candidates, Some(&selection(Some("a"), false)), 3, false);
        assert_eq!(cursor.next().expect("affinity").upstream.id, "a");
        cursor.skip();
        assert!(
            cursor.affinity.is_none(),
            "a skipped target leaves the sequence"
        );
        assert_eq!(cursor.next().expect("next").upstream.id, "b");
        assert!(
            !cursor.plan_retry(&failure(500)),
            "no retry may put the target back"
        );
    }
}
