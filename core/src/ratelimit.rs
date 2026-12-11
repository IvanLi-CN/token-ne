//! Automatic upstream rate-limit cooldown.
//!
//! Only a `429` response creates state. The key is
//! `(upstream_id, upstream_model_id)` because a provider may limit one model
//! without limiting the whole account, and every system model that shares that
//! upstream model shares the provider-side limit. State is local to this core:
//! it is not persisted, not part of the config snapshot, and never changes an
//! upstream tier.

use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

const MAX_COOLDOWN: Duration = Duration::from_secs(30);

#[derive(Clone, Copy)]
struct Entry {
    until: Instant,
    strikes: u32,
}

#[derive(Default)]
pub struct RateLimiter {
    entries: Mutex<HashMap<String, HashMap<String, Entry>>>,
}

impl RateLimiter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cooling(&self, upstream_id: &str, upstream_model_id: &str) -> bool {
        let now = Instant::now();
        let Ok(mut entries) = self.entries.lock() else {
            return false;
        };
        let Some(models) = entries.get_mut(upstream_id) else {
            return false;
        };
        if models
            .get(upstream_model_id)
            .is_some_and(|entry| entry.until <= now)
        {
            models.remove(upstream_model_id);
            if models.is_empty() {
                entries.remove(upstream_id);
            }
            return false;
        }
        models
            .get(upstream_model_id)
            .is_some_and(|entry| entry.until > now)
    }

    /// Record one 429. A provider hint wins, capped at 30 seconds; otherwise
    /// the strike count drives 1/2/4/8/16/30 seconds.
    pub fn mark_429(
        &self,
        upstream_id: &str,
        upstream_model_id: &str,
        hint: Option<Duration>,
    ) -> Duration {
        let Ok(mut entries) = self.entries.lock() else {
            return Duration::ZERO;
        };
        let now = Instant::now();
        let models = entries.entry(upstream_id.to_owned()).or_default();
        let strikes = models
            .get(upstream_model_id)
            .filter(|entry| entry.until > now)
            .map_or(1, |entry| entry.strikes.saturating_add(1));
        let delay = hint.map(|hint| hint.min(MAX_COOLDOWN)).unwrap_or_else(|| {
            let exponent = strikes.saturating_sub(1).min(5);
            Duration::from_secs(1u64 << exponent).min(MAX_COOLDOWN)
        });
        models.insert(
            upstream_model_id.to_owned(),
            Entry {
                until: now + delay,
                strikes,
            },
        );
        delay
    }

    pub fn clear(&self, upstream_id: &str, upstream_model_id: &str) {
        if let Ok(mut entries) = self.entries.lock() {
            let empty = entries.get_mut(upstream_id).is_some_and(|models| {
                models.remove(upstream_model_id);
                models.is_empty()
            });
            if empty {
                entries.remove(upstream_id);
            }
        }
    }

    /// Remaining cooldown for one upstream model. The caller takes the minimum
    /// across the candidates that are all cooling.
    pub fn earliest_for(&self, upstream_id: &str, upstream_model_id: &str) -> Option<Duration> {
        let now = Instant::now();
        let entries = self.entries.lock().ok()?;
        let entry = entries.get(upstream_id)?.get(upstream_model_id)?;
        (entry.until > now).then(|| entry.until.saturating_duration_since(now))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cooldown_is_per_upstream_and_upstream_model() {
        let limiter = RateLimiter::new();
        limiter.mark_429("a", "gpt", Some(Duration::from_secs(5)));
        assert!(limiter.cooling("a", "gpt"));
        assert!(!limiter.cooling("a", "other"));
        assert!(!limiter.cooling("b", "gpt"));
        limiter.clear("a", "gpt");
        assert!(!limiter.cooling("a", "gpt"));
    }

    #[test]
    fn missing_hint_uses_bounded_exponential_backoff() {
        let limiter = RateLimiter::new();
        let first = limiter.mark_429("a", "gpt", None);
        let second = limiter.mark_429("a", "gpt", None);
        assert_eq!(first, Duration::from_secs(1));
        assert_eq!(second, Duration::from_secs(2));
        assert!(
            limiter
                .earliest_for("a", "gpt")
                .is_some_and(|delay| delay <= Duration::from_secs(2))
        );
    }

    #[test]
    fn hint_is_capped_at_thirty_seconds() {
        let limiter = RateLimiter::new();
        let delay = limiter.mark_429("a", "gpt", Some(Duration::from_secs(600)));
        assert_eq!(delay, MAX_COOLDOWN);
    }

    #[test]
    fn expired_cooldown_restarts_the_strikes() {
        let limiter = RateLimiter::new();
        limiter.mark_429("a", "gpt", Some(Duration::ZERO));
        assert_eq!(limiter.mark_429("a", "gpt", None), Duration::from_secs(1));
    }
}
