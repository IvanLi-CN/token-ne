//! 出站代理池：成员解析、选择状态与每档案 SOCKS5h 客户端。
//!
//! 冻结合同要求远端 DNS：core 只把上游主机名交给 Xray，绝不本地预解析；
//! 池非空时永不回退直连，单个成员不可用只让它退出选择窗口。
mod pool;
pub use pool::EgressSelector;
pub(crate) use pool::balance_scope;

use crate::config::{Config, EgressProxy, Upstream};
use std::time::Duration;

/// 该上游绑定的池成员，按快照顺序，包含被禁用的成员：资格由
/// [`routable`] 与 [`EgressSelector`] 判断，解析只负责把 id 换成档案。
///
/// `egress_proxies` 是快照的完整函数：未列出的档案等于没有上游绑定它。
/// 未声明出站能力的快照不产生成员，避免把绑定按直连路由。
pub fn members<'a>(config: &'a Config, upstream: &Upstream) -> Vec<&'a EgressProxy> {
    if !config.features.egress_proxy {
        return Vec::new();
    }
    let ids = upstream.egress_pool();
    let mut members = Vec::with_capacity(ids.len());
    for id in ids {
        if let Some(proxy) = config.egress_proxies.iter().find(|proxy| proxy.id == id) {
            members.push(proxy);
        }
    }
    members
}

/// 上游是否具备候选资格：池空时直连；池非空时至少一个成员启用。
///
/// 冷却不是资格问题：全部成员都在冷却的候选仍然参与路由，随后由选路门控以
/// `proxy_cooling` 说明跳过原因。
pub fn routable(config: &Config, upstream: &Upstream) -> bool {
    if upstream.egress_proxy_ids.is_empty() && upstream.egress_proxy_id.is_none() {
        return true;
    }
    members(config, upstream).iter().any(|proxy| proxy.enabled)
}

/// 构造 SOCKS5h 客户端：不注册 `resolve_to_addrs`，主机名在隧道内交给 Xray。
///
/// `connect_timeout` 是连接器最外层超时，覆盖到 Xray 的 TCP 连接、SOCKS5 握手
/// 以及经隧道完成的上游 TLS 握手。
pub fn proxied_client(
    endpoint: &str,
    connect: Duration,
) -> Result<reqwest::Client, reqwest::Error> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .proxy(reqwest::Proxy::all(endpoint)?)
        .connect_timeout(connect)
        .build()
}
