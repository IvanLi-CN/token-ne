# 代理订阅、批量导入与计划刷新主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整取舍保留在 `docs/adr/`。规范正文以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 2026-12-01 新建立 topic，生命周期 `active`，状态为设计已冻结、未实现。
- 主题扩展 [`../egress-proxy/SPEC.md`](../egress-proxy/SPEC.md)：复用 `egress_proxies` 作为订阅节点和手工节点的唯一档案模型；修订端口分配、传输枚举和管理界面位置。
- 现有手工档案的协议、Xray 对账、core 快照和用量归属保持不变。`inbound_port` 变为可空是管理 API/OpenAPI 的兼容性变更：从未分配过端口的档案在新契约下没有端口；端口一旦分配，停用或解绑后仍保留。
- 订阅 URL 被视为凭据，按现有 `MASTER_KEY` AES-256-GCM 方案加密；与代理凭据一样只写不读。参考项目直接保存并回显 URL 的做法不采用。
- 不改变“代理不可用时请求失败、不回退直连或改用其他档案”的核心合同；订阅刷新只维护节点库存，不改变上游绑定语义。

## Replacements / Background

- 早期方案是照搬 codex-vibe-monitor：设置里保存 `proxyUrls[]` 和 `subscriptionUrls[]`，节点只在运行时内存中派生。该方案与 token-ne 的稳定入站端口、Xray 对账、上游绑定和用量归属不兼容，被否决。
- 第二个候选是新建 `proxy_nodes` 表，与 `egress_proxies` 分离。它会产生两套节点模型、两套绑定路径和两套测试；被否决，改为在档案上增加来源与身份字段。
- 端口最初在创建档案时分配，保证快照始终有端点。批量订阅会让停用库存耗尽 1000 个默认端口，因此改为“首次启用或绑定时分配”；绑定时分配保证被绑定但停用的档案仍能出现在核心快照中。
- XP 当前新建 VLESS 默认 XHTTP/XMUX，SS2022 默认带 Mihomo SMux。XHTTP/XMUX 必须进入 Xray outbound；SMux 是 Mihomo 客户端本地策略，Xray 客户端不消费，因此只解析并忽略。
- token-ne 没有通用计划任务。对比过只做订阅专用 goroutine、外部 cron 和 API 进程内通用调度器；选择最小通用骨架，因为订阅刷新需要持久化间隔、租约、退避、运行历史和并发保护，但首个版本不需要 cron 或独立 worker 服务。

## Related Changes

- 设计讨论：2026-12-01，三轮设计树确认数据模型、刷新语义、导入边界、安全边界、计划任务和 XHTTP 范围。
- 相关 ADR：[0021](../../adr/0021-proxy-subscription-inventory-reuses-egress-profiles.md)、[0022](../../adr/0022-scheduled-tasks-in-api-process.md)。
