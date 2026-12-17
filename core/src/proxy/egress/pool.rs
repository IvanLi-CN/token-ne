//! 出站代理池的成员选择：sticky / lru / load_balance。
//!
//! 状态只活在进程内：不进快照、不落库，重启即失效。失败计数按
//! `(作用域, 成员)` 隔离，一个会话把成员用坏不连坐别的会话；冷却按成员全局
//! 生效，成员一旦冷却，任何作用域都不再选它。

use crate::config::{EgressProxy, EgressSelection};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

/// 首次触发冷却的时长；重复触发按倍数退避到 [`MAX_COOLDOWN`]。
const COOLDOWN: Duration = Duration::from_secs(60);
const MAX_COOLDOWN: Duration = Duration::from_secs(300);
/// 连续代理侧失败达到这个次数才换成员：单次握手失败可能只是抖动。
const STRIKES: u32 = 2;
/// 冷却结束后再保留打击次数这么久，让下一次退避继续加深。
const STRIKES_MEMORY: Duration = MAX_COOLDOWN;
/// 连续失败计数这么久没有新失败就作废，不能永久占位。
const STRIKES_IDLE: Duration = Duration::from_secs(600);
/// 亲和键作用域的上界；超过后逐键淘汰最久未用的绑定，避免无界增长。
const MAX_SCOPES: usize = 8192;

#[derive(Clone, Copy)]
struct Cooldown {
    until: Instant,
    strikes: u32,
}

#[derive(Clone, Copy)]
struct Strikes {
    count: u32,
    last: Instant,
}

#[derive(Default)]
struct Inner {
    /// 成员 id → 最近一次被选中的时间；只用来排序，不参与资格。
    used: HashMap<String, Instant>,
    /// 上游 id → 粘住的成员与最后一次使用时间（用于逐键淘汰）。
    sticky: HashMap<String, (String, Instant)>,
    /// 亲和键 → 粘住的成员与最后一次使用时间（用于逐键淘汰）。
    balanced: HashMap<String, (String, Instant)>,
    /// 作用域 → 成员 → 连续代理侧失败次数。
    strikes: HashMap<String, HashMap<String, Strikes>>,
    /// 成员 id → 冷却。
    cooldown: HashMap<String, Cooldown>,
}

impl Inner {
    fn cooling(&self, proxy_id: &str, now: Instant) -> bool {
        self.cooldown
            .get(proxy_id)
            .is_some_and(|entry| entry.until > now)
    }

    /// 惰性清理：冷却记忆与会话计数都只为一小段窗口服务。
    fn sweep(&mut self, now: Instant) {
        self.cooldown
            .retain(|_, entry| now.saturating_duration_since(entry.until) < STRIKES_MEMORY);
        self.strikes.retain(|_, members| {
            members.retain(|_, strikes| now.saturating_duration_since(strikes.last) < STRIKES_IDLE);
            !members.is_empty()
        });
    }

    /// 60 → 120 → 240 → 300 秒封顶。保留打击次数让下一次触发继续加深。
    fn cool(&mut self, proxy_id: &str, now: Instant) {
        let strikes = self
            .cooldown
            .get(proxy_id)
            .map_or(1, |entry| entry.strikes.saturating_add(1));
        let factor = 1u32 << strikes.saturating_sub(1).min(3);
        let delay = COOLDOWN.saturating_mul(factor).min(MAX_COOLDOWN);
        self.cooldown.insert(
            proxy_id.to_owned(),
            Cooldown {
                until: now + delay,
                strikes,
            },
        );
    }
}

fn usable(inner: &Inner, proxy: &EgressProxy, now: Instant) -> bool {
    proxy.enabled && !inner.cooling(&proxy.id, now)
}

/// Drop the least recently used entry once a bounded map is full, so a long
/// process never accumulates scopes or members from old config revisions.
fn evict_oldest<V>(map: &mut HashMap<String, V>, last: impl Fn(&V) -> Instant, incoming: &str) {
    if map.len() >= MAX_SCOPES
        && !map.contains_key(incoming)
        && let Some(oldest) = map
            .iter()
            .min_by_key(|(_, value)| last(value))
            .map(|(key, _)| key.clone())
    {
        map.remove(&oldest);
    }
}

/// load_balance 的作用域键：`(上游 id, 亲和键)`。上游参与组合，换候选时
/// 不同上游的同名亲和键不会互相覆盖绑定、把会话出口抖走。
pub(crate) fn balance_scope(upstream_id: &str, affinity_key: &str) -> String {
    format!("{upstream_id}|{affinity_key}")
}

#[derive(Default)]
pub struct EgressSelector {
    inner: Mutex<Inner>,
}

impl EgressSelector {
    pub fn new() -> Self {
        Self::default()
    }

    /// 池里是否已无成员可用：没有启用的成员，或启用成员全部在冷却。
    ///
    /// 空池不属于本判定：空池就是直连，调用方只在池非空时使用它。
    pub fn exhausted(&self, members: &[&EgressProxy]) -> bool {
        let now = Instant::now();
        let Ok(inner) = self.inner.lock() else {
            return !members.iter().any(|proxy| proxy.enabled);
        };
        !members.iter().any(|proxy| usable(&inner, proxy, now))
    }

    /// 一个已选定的成员此刻是否仍可用（启用且不在冷却）。
    ///
    /// 请求内重试据此判断能否沿用上一次尝试的成员；冷却或禁用后返回
    /// false，让调用方重新选路。
    pub fn ready(&self, proxy: &EgressProxy) -> bool {
        let now = Instant::now();
        let Ok(inner) = self.inner.lock() else {
            return proxy.enabled;
        };
        usable(&inner, proxy, now)
    }

    /// 按策略挑一个成员。作用域是上游 id（sticky/lru）或亲和键
    /// （load_balance）；缺少作用域时退化为最久未用，因为粘住没有可粘的键。
    ///
    /// 选中的成员立即记入使用时序与粘住记忆：失败后由
    /// [`Self::record_failure`] 把它推出窗口，而不是让下一次选择再踩一次。
    pub fn pick<'a>(
        &self,
        selection: EgressSelection,
        scope: Option<&str>,
        members: &[&'a EgressProxy],
    ) -> Option<&'a EgressProxy> {
        let now = Instant::now();
        let Ok(mut inner) = self.inner.lock() else {
            return members.iter().copied().find(|proxy| proxy.enabled);
        };
        inner.sweep(now);
        let remembered = match (selection, scope) {
            (EgressSelection::Sticky, Some(scope)) => inner.sticky.get(scope).map(|(id, _)| id),
            (EgressSelection::LoadBalance, Some(scope)) => {
                inner.balanced.get(scope).map(|(id, _)| id)
            }
            _ => None,
        }
        .and_then(|id| members.iter().position(|proxy| proxy.id == **id));
        let picked = match remembered.filter(|index| usable(&inner, members[*index], now)) {
            Some(index) => members[index],
            // 平手按 id 定序：首次请求与并发请求看到同一个顺序。
            None => members
                .iter()
                .copied()
                .filter(|proxy| usable(&inner, proxy, now))
                .min_by_key(|proxy| (inner.used.get(&proxy.id).copied(), proxy.id.as_str()))?,
        };
        evict_oldest(&mut inner.used, |at| *at, &picked.id);
        inner.used.insert(picked.id.clone(), now);
        match (selection, scope) {
            (EgressSelection::Sticky, Some(scope)) => {
                evict_oldest(&mut inner.sticky, |(_, at)| *at, scope);
                inner
                    .sticky
                    .insert(scope.to_owned(), (picked.id.clone(), now));
            }
            (EgressSelection::LoadBalance, Some(scope)) => {
                // 逐键淘汰最久未用的绑定：整表清空会让其他会话的出口一起漂移。
                evict_oldest(&mut inner.balanced, |(_, at)| *at, scope);
                inner
                    .balanced
                    .insert(scope.to_owned(), (picked.id.clone(), now));
            }
            _ => {}
        }
        Some(picked)
    }

    /// 记一次代理侧失败，返回该成员是否刚被冷却（调用方换成员）。
    ///
    /// 阈值达成后整个作用域的连续失败链作废：换了成员就不是连续失败了。
    pub fn record_failure(&self, scope: &str, proxy_id: &str) -> bool {
        let now = Instant::now();
        let Ok(mut inner) = self.inner.lock() else {
            return false;
        };
        let count = {
            if !inner.strikes.contains_key(scope) {
                evict_oldest(
                    &mut inner.strikes,
                    |members| {
                        members
                            .values()
                            .map(|strikes| strikes.last)
                            .max()
                            .unwrap_or(now)
                    },
                    scope,
                );
            }
            let strikes = inner
                .strikes
                .entry(scope.to_owned())
                .or_default()
                .entry(proxy_id.to_owned())
                .or_insert(Strikes {
                    count: 0,
                    last: now,
                });
            if now.saturating_duration_since(strikes.last) >= STRIKES_IDLE {
                strikes.count = 0;
            }
            strikes.count += 1;
            strikes.last = now;
            strikes.count
        };
        if count < STRIKES {
            return false;
        }
        inner.strikes.remove(scope);
        inner.cool(proxy_id, now);
        true
    }

    /// 一次完整成功清零该 (作用域, 成员) 的连续失败计数。
    ///
    /// 冷却交给计时到期：在途成功不得提前解冻或抹掉退避阶梯，否则持续坏掉的
    /// 成员每逢并发请求成功就能重新从 60 秒开始。
    pub fn record_success(&self, scope: &str, proxy_id: &str) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        if let Some(members) = inner.strikes.get_mut(scope) {
            members.remove(proxy_id);
        }
        if inner
            .strikes
            .get(scope)
            .is_some_and(|members| members.is_empty())
        {
            inner.strikes.remove(scope);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proxy(id: &str, enabled: bool) -> EgressProxy {
        EgressProxy {
            id: id.to_owned(),
            endpoint: "socks5h://127.0.0.1:1080".to_owned(),
            enabled,
        }
    }

    fn pool(proxies: &[EgressProxy]) -> Vec<&EgressProxy> {
        proxies.iter().collect()
    }

    #[test]
    fn sticky_keeps_the_selected_member() {
        let proxies = [proxy("a", true), proxy("b", true)];
        let members = pool(&proxies);
        let selector = EgressSelector::new();
        let first = selector
            .pick(EgressSelection::Sticky, Some("up"), &members)
            .expect("member")
            .id
            .clone();
        for _ in 0..4 {
            let picked = selector
                .pick(EgressSelection::Sticky, Some("up"), &members)
                .expect("member");
            assert_eq!(picked.id, first);
        }
    }

    #[test]
    fn sticky_scopes_do_not_share_a_member() {
        let proxies = [proxy("a", true), proxy("b", true)];
        let members = pool(&proxies);
        let selector = EgressSelector::new();
        // 两个作用域各自粘住，互不改写。
        for scope in ["one", "two"] {
            selector
                .pick(EgressSelection::Sticky, Some(scope), &members)
                .expect("member");
        }
        assert_eq!(selector.inner.lock().unwrap().sticky.len(), 2);
    }

    #[test]
    fn lru_rotates_through_members() {
        let proxies = [proxy("a", true), proxy("b", true)];
        let members = pool(&proxies);
        let selector = EgressSelector::new();
        let first = selector
            .pick(EgressSelection::Lru, Some("up"), &members)
            .expect("member")
            .id
            .clone();
        let second = selector
            .pick(EgressSelection::Lru, Some("up"), &members)
            .expect("member")
            .id
            .clone();
        assert_ne!(first, second);
    }

    #[test]
    fn load_balance_records_a_binding_per_affinity_key() {
        let proxies = [proxy("a", true), proxy("b", true)];
        let members = pool(&proxies);
        let selector = EgressSelector::new();
        let first = selector
            .pick(EgressSelection::LoadBalance, Some("k1"), &members)
            .expect("member")
            .id
            .clone();
        assert_eq!(
            selector
                .pick(EgressSelection::LoadBalance, Some("k1"), &members)
                .expect("member")
                .id,
            first
        );
        assert_ne!(
            selector
                .pick(EgressSelection::LoadBalance, Some("k2"), &members)
                .expect("member")
                .id,
            first
        );
    }

    #[test]
    fn load_balance_scopes_differ_per_upstream() {
        // 两个上游共享亲和键、池子部分重叠：任一上游的重新选择不得把
        // 另一个上游的粘住成员改写掉。
        let all = [proxy("a1", true), proxy("a2", true), proxy("a3", true)];
        let pool_a = vec![&all[0], &all[1]];
        let pool_b = vec![&all[1], &all[2]];
        let selector = EgressSelector::new();
        let key_a = balance_scope("up-a", "k");
        let key_b = balance_scope("up-b", "k");
        let first_a = selector
            .pick(EgressSelection::LoadBalance, Some(&key_a), &pool_a)
            .expect("member")
            .id
            .clone();
        let _ = selector
            .pick(EgressSelection::LoadBalance, Some(&key_b), &pool_b)
            .expect("member");
        assert_eq!(
            selector
                .pick(EgressSelection::LoadBalance, Some(&key_a), &pool_a)
                .expect("member")
                .id,
            first_a
        );
    }

    #[test]
    fn load_balance_without_a_key_falls_back_to_lru() {
        let proxies = [proxy("a", true), proxy("b", true)];
        let members = pool(&proxies);
        let selector = EgressSelector::new();
        let first = selector
            .pick(EgressSelection::LoadBalance, None, &members)
            .expect("member")
            .id
            .clone();
        let second = selector
            .pick(EgressSelection::LoadBalance, None, &members)
            .expect("member")
            .id
            .clone();
        assert_ne!(first, second);
        assert!(selector.inner.lock().unwrap().balanced.is_empty());
    }

    #[test]
    fn disabled_members_are_never_picked() {
        let proxies = [proxy("a", false), proxy("b", true)];
        let members = pool(&proxies);
        let selector = EgressSelector::new();
        assert!(!selector.exhausted(&members));
        assert_eq!(
            selector
                .pick(EgressSelection::Sticky, Some("up"), &members)
                .expect("member")
                .id,
            "b"
        );
        let only_disabled = [proxy("a", false)];
        assert!(selector.exhausted(&pool(&only_disabled)));
        assert!(
            selector
                .pick(EgressSelection::Sticky, Some("up"), &pool(&only_disabled))
                .is_none()
        );
    }

    #[test]
    fn two_consecutive_failures_cool_the_member() {
        let proxies = [proxy("a", true), proxy("b", true)];
        let members = pool(&proxies);
        let selector = EgressSelector::new();
        assert!(!selector.record_failure("up", "a"));
        assert!(selector.record_failure("up", "a"));
        // 冷却后不再被选中，池里还有成员，因此仍不是穷尽。
        assert_eq!(
            selector
                .pick(EgressSelection::Sticky, Some("up"), &members)
                .expect("member")
                .id,
            "b"
        );
        assert!(!selector.exhausted(&members));
    }

    #[test]
    fn a_success_breaks_the_consecutive_chain() {
        let selector = EgressSelector::new();
        assert!(!selector.record_failure("up", "a"));
        selector.record_success("up", "a");
        assert!(!selector.record_failure("up", "a"));
        assert!(!selector.inner.lock().unwrap().cooling("a", Instant::now()));
    }

    #[test]
    fn failure_scopes_are_isolated() {
        let selector = EgressSelector::new();
        assert!(!selector.record_failure("one", "a"));
        // 另一个作用域的首败不能借上一个作用域的计数触发冷却。
        assert!(!selector.record_failure("two", "a"));
    }

    #[test]
    fn a_success_does_not_end_a_cooldown() {
        let proxies = [proxy("a", true)];
        let selector = EgressSelector::new();
        assert!(!selector.record_failure("up", "a"));
        assert!(selector.record_failure("up", "a"));
        // 已发出请求的在途成功不能提前解冻成员，也不能抹掉退避阶梯。
        selector.record_success("up", "a");
        let inner = selector.inner.lock().unwrap();
        assert!(inner.cooling("a", Instant::now()));
        assert_eq!(inner.cooldown["a"].strikes, 1);
        drop(inner);
        assert!(selector.exhausted(&pool(&proxies)));
    }

    #[test]
    fn load_balance_evicts_one_key_at_the_cap() {
        let proxies = [proxy("a", true), proxy("b", true)];
        let members = pool(&proxies);
        let selector = EgressSelector::new();
        for i in 0..MAX_SCOPES + 4 {
            let key = format!("k{i}");
            selector.pick(EgressSelection::LoadBalance, Some(&key), &members);
        }
        let inner = selector.inner.lock().unwrap();
        // 超出上限只逐键淘汰，表大小受限且最新的键仍存在。
        assert_eq!(inner.balanced.len(), MAX_SCOPES);
        assert!(inner.balanced.contains_key(&format!("k{}", MAX_SCOPES + 3)));
    }

    #[test]
    fn sticky_scopes_stay_bounded() {
        let proxies = [proxy("a", true)];
        let members = pool(&proxies);
        let selector = EgressSelector::new();
        for i in 0..MAX_SCOPES + 4 {
            selector.pick(EgressSelection::Sticky, Some(&format!("s{i}")), &members);
        }
        let inner = selector.inner.lock().unwrap();
        assert_eq!(inner.sticky.len(), MAX_SCOPES);
        assert!(inner.sticky.contains_key(&format!("s{}", MAX_SCOPES + 3)));
    }

    #[test]
    fn cooldown_ends_without_a_probe() {
        let proxies = [proxy("a", true)];
        let members = pool(&proxies);
        let selector = EgressSelector::new();
        selector.inner.lock().unwrap().cooldown.insert(
            "a".to_owned(),
            Cooldown {
                until: Instant::now(),
                strikes: 1,
            },
        );
        assert!(!selector.exhausted(&members));
        assert_eq!(
            selector
                .pick(EgressSelection::Sticky, Some("up"), &members)
                .expect("member")
                .id,
            "a"
        );
    }

    #[test]
    fn cooldown_ladder_caps_at_five_minutes() {
        let selector = EgressSelector::new();
        let now = Instant::now();
        for expected in [60, 120, 240, 300, 300] {
            let mut inner = selector.inner.lock().unwrap();
            inner.cool("a", now);
            assert_eq!(
                inner.cooldown["a"].until.saturating_duration_since(now),
                Duration::from_secs(expected)
            );
        }
    }
}
