# 代理订阅、批量导入与计划刷新主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整取舍保留在 `docs/adr/`。规范正文以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 2026-12-01 新建立 topic，生命周期 `active`；控制面、导入、订阅刷新、全局计划任务和 UI 已实现，仅真实 XP/Xray/Compose 端到端验证待部署环境。
- 主题扩展 [`../egress-proxy/SPEC.md`](../egress-proxy/SPEC.md)：复用 `egress_proxies` 作为订阅节点和手工节点的唯一出站代理模型；修订端口分配、传输枚举和管理界面位置。
- 现有手工出站代理的协议、Xray 对账、core 快照和用量归属保持不变。`inbound_port` 变为可空是管理 API/OpenAPI 的破坏性变更：从未分配过端口的出站代理在新契约下没有端口；端口一旦分配，停用或解绑后仍保留。
- 订阅 URL 被视为凭据，按现有 `MASTER_KEY` AES-256-GCM 方案加密。最初与代理凭据一样只写不读；2026-12-01 按 owner 要求改为列表/详情只显示 scheme、host、端口和星号，管理员可在行内显式回显或复制完整 URL，完整值只由独立回显端点返回并写审计。
- 不改变“代理不可用时请求失败、不回退直连或改用其他出站代理”的核心合同；订阅刷新只维护节点库存，不改变上游绑定语义。

## Replacements / Background

- 早期方案是照搬 codex-vibe-monitor：设置里保存 `proxyUrls[]` 和 `subscriptionUrls[]`，节点只在运行时内存中派生。该方案与 token-ne 的稳定入站端口、Xray 对账、上游绑定和用量归属不兼容，被否决。
- 第二个候选是新建 `proxy_nodes` 表，与 `egress_proxies` 分离。它会产生两套节点模型、两套绑定路径和两套测试；被否决，改为在出站代理上增加来源与身份字段。
- 端口最初在创建出站代理时分配，保证快照始终有端点。批量订阅会让停用库存耗尽 1000 个默认端口，因此改为“首次启用或绑定时分配”；绑定时分配保证被绑定但停用的出站代理仍能出现在核心快照中。
- XP 当前新建 VLESS 默认 XHTTP/XMUX，SS2022 默认带 Mihomo SMux。XHTTP/XMUX 必须进入 Xray outbound；SMux 是 Mihomo 客户端本地策略，Xray 客户端不消费，因此只解析并忽略。
- token-ne 没有通用计划任务。对比过只做订阅专用 goroutine、外部 cron 和 API 进程内通用调度器；选择最小通用骨架，因为订阅刷新需要持久化计划、租约、退避、运行历史和并发保护。
- 最初计划任务只支持固定间隔，任务页只读。2026-12-01 owner 要求计划触发使用 crontab、订阅和任务页都能配置同一频率，并且任务页同时展示任务列表与执行记录。实现改为五段 UTC cron 为唯一事实，`interval_seconds` 仅作兼容/退避投影；订阅请求不再接收频率字段；所有频率调整统一走计划任务。2026-12-01 进一步纠正：订阅更新是唯一全局任务，不允许按订阅拆分行；计划或全局手动执行刷新全部启用订阅并只写一条聚合记录，订阅行立即刷新复用同一租约但只刷新该订阅。

## Related Changes

- 设计讨论：2026-12-01，三轮设计树确认数据模型、刷新语义、导入边界、安全边界、计划任务和 XHTTP 范围。
- 相关 ADR：[0026](../../adr/0026-proxy-subscription-inventory-reuses-egress-profiles.md)、[0027](../../adr/0027-scheduled-tasks-in-api-process.md)、[0028](../../adr/0028-scheduled-task-cron.md)。
