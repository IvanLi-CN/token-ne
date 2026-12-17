# 上游出站代理池：生命周期与背景

## 状态

- 2026-12-16：新建主题 spec，`Lifecycle=active`，实现未开始。
- 2026-12-17：实现完成并经三轮评审修复；选择状态键定为 `(上游, 亲和键)`，冷却只由计时结束，整池冷却的 503 在路由 trace 中记录 `proxy_cooling`。
- 2026-12-17：第四轮评审修复：`lru` 与无亲和键的 `load_balance` 在请求内原地重试时锁定已选成员，不再在发出字节后换出口；文档统一池集合变化递增 revision 与空池策略字段的口径。
- 2026-12-17：第五轮评审修复：`strikes` 同样受 `MAX_SCOPES` 限制；快照与 schema 拒绝空池携带 `egress_selection`；文档统一「空数组只表示从未绑定、全退役池整条省略」与第一个可用成员的 ID 升序定义。

## 与既有主题的关系

- 本文不取代 [`../egress-proxy/SPEC.md`](../egress-proxy/SPEC.md)：Xray 单例、协议与传输枚举、入站端口、`socks5h` 语义、用量归属、`系统 -> 代理` 页面仍由该文定义。本文只把该文的单代理绑定、候选门控与界面绑定条款改为池语义。
- [`../proxy-subscription/SPEC.md`](../proxy-subscription/SPEC.md) 的节点物化与 `Node identity` 不受影响：池只是绑定关系的基数变化，不引入第二套节点模型。
- [`../conversation-affinity/SPEC.md`](../conversation-affinity/SPEC.md) 提供 `load_balance` 所需的 **Affinity key**；代理选择不写亲和绑定，也不改变亲和路由。

## 关键取舍

- 决策与备选见 [ADR 0053](../../adr/0053-upstream-egress-proxy-pool.md)。
- 选择状态留在 core 本地，与 **Candidate fault** 同构，不落库、不跨 core 共享、重启丢失。多 core 部署下同一会话可能在重启或跨实例时换一次出口地址，这是显式接受的残余风险。
- `lru` 下同一会话的相邻请求可能来自不同出口地址；这是该预设的定义行为，不是缺陷。
- 放弃手工优先级，因为三个预设都不需要人工顺序，而顺序会让 LRU 名不副实。
