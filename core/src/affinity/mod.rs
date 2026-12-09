pub use model::{AffinityKey, Binding, Resolution, Selection, Source};
pub use rank::{key_from, rank, rank_with_preferences};
pub use runtime::AffinityRuntime;

use std::time::Duration;

mod cache;
mod model;
mod rank;
mod runtime;
mod snapshot;

const EMPTY_TTL: Duration = Duration::from_secs(60);
const ERROR_TTL: Duration = Duration::from_secs(5);
/// How long a failed candidate stays demoted after an upstream fault.
/// The mark is core-local, per affinity key and cleared by a complete success.
const FAULT_TTL: Duration = Duration::from_secs(30);
const CACHE_LIMIT: usize = 10_000;
const CACHE_BYTES: usize = 16 * 1024 * 1024;
const OBSERVE_QUEUE_EVENTS: usize = 4096;
const OBSERVE_QUEUE_BYTES: usize = 4 * 1024 * 1024;

#[cfg(test)]
mod tests;
