# 上游出站代理池

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

> 单例 Xray 出站转换器、出站代理持久化与协议枚举、入站端口分配、`socks5h` 语义、用量归属和 `系统 -> 代理` 页面仍由 [`../egress-proxy/SPEC.md`](../egress-proxy/SPEC.md) 定义；代理订阅、批量导入与计划刷新由 [`../proxy-subscription/SPEC.md`](../proxy-subscription/SPEC.md) 定义。本文只定义上游绑定多条出站代理、池内成员选择、代理侧失败计数与冷却。

## Context and Scope

- Context: 上游与出站代理的基数原本由 `upstreams.egress_proxy_id` 这个可空外键决定，一条代理被禁用或隧道坏掉就让整个上游失去候选。代理订阅会带来大量节点，运维需要把单个上游的流量摊到多条代理上，并在某条隧道死掉时不影响上游整体可用。出站出口地址对上游风控敏感，因此不能在相邻请求之间随机漂移，也不能为此引入上游健康评分。
- In scope: 上游与出站代理的多对多绑定、`egress_selection` 的三种成员选择语义、代理侧失败的判定与连续计数、代理冷却、候选门控与成员摘除、请求内换成员、快照字段与能力协商、控制面自身出站的选择、live 视图与上游界面的池展示。
- Out of scope: 自动测速与按测速结果排序、权重、手工优先级、上游健康评分、链式代理、把直连作为池成员、跨 core 共享选择状态、按成员配置独立策略。

## Terms and Interfaces

- **Egress proxy pool**（出站代理池）：一个 **Upstream** 绑定的 **Egress proxy** 集合。空集合表示直连；直连不是成员，池非空的上游永不回退直连。
- **Egress selection**（出站代理选路）：`sticky`、`lru`、`load_balance` 三选一，决定从池中挑成员的策略与记忆作用域；缺省 `sticky`。
- **Proxy-side failure**（代理侧失败）：发出任何上游请求字节之前可归因于 **Egress proxy** 的失败，例如 SOCKS5 握手失败、`407`、建连超时与隧道重置。上游返回的 `4xx`/`5xx` 不是代理侧失败。
- **Proxy cooldown**（代理冷却）：池成员因连续代理侧失败而暂时退出选择窗口的实例本地状态；到期直接回池，不探测、不评分。
- **Selection scope**（选择作用域）：选择状态与粘性绑定的记忆键作用域。`sticky` 与 `lru` 用上游 ID，`load_balance` 用 **Affinity key**。
- Interfaces: 上游写入的 `egress_proxy_ids` 与 `egress_selection`、连接表 `upstream_egress_proxies`、core 快照的 `features.egress_proxy_pool`/`upstreams[].egress_proxy_ids`/`upstreams[].egress_selection`、转发前拒绝原因 `proxy_cooling`、live 载荷与上游界面的池成员状态。

## Requirements

### REQ-EGP-001

- 一个上游 MUST 可以绑定零到多条未退役 **Egress proxy**；绑定关系 MUST 由独立连接表表达，MUST NOT 由上游表上的单个外键字段表达。
- 空池（从未绑定成员）MUST 表示直连；因成员全部退役而变空的池不是直连，按 REQ-EGP-007 整条省略。直连 MUST NOT 作为池成员出现；池非空时该上游的所有下游请求 MUST 经池内按 `egress_selection` 选出的成员发送，MUST NOT 回退直连或使用池外代理。目录同步与连通性测试属于控制面的自身出站，按 REQ-EGP-008 使用池内第一个可用成员。
- 同一上游的池 MUST NOT 包含重复成员；同一出站代理 MAY 同时属于多个上游的池。
- 出站代理被任一上游池引用时删除 MUST 返回 `409`；禁用 MUST NOT 自动把成员从池中移除。
- Inputs: 上游写入载荷、出站代理表、绑定关系。
- Outputs: 上游池、可解释的 `409`、直连与代理的确定性区分。
- covers: `../../prd.md#fr-25-上游出站代理xray-单例`

### REQ-EGP-002

- `egress_selection` MUST 只接受 `sticky`、`lru`、`load_balance`，缺省 `sticky`；未知值 MUST 返回 `422` 并带字段路径。
- `sticky`：选择作用域为上游。首次选择后 MUST 一直使用该成员，直到该成员连续代理侧失败达到阈值，或该成员不再可用。
- `lru`：选择作用域为上游，每条请求 MUST 取池内最久未被使用的可用成员，并在该次请求内使用它。
- `load_balance`：选择作用域为 **Affinity key**。该作用域尚无选择时 MUST 取池内最久未被使用的可用成员并粘住；本作用域内后续请求 MUST 复用该成员，直到连续代理侧失败达到阈值或该成员不再可用。
- 三种策略挑起点时 MUST 按成员最近一次被使用的时间升序，时间并列 MUST 按稳定成员 ID 兜底；MUST NOT 读取配置顺序、权重、随机数、时钟抖动或健康评分，也 MUST NOT 引入手工优先级。
- 成员被实际用于一次上游尝试时 MUST 更新其最近使用时间；仅被跳过、处于冷却或不可用 MUST NOT 更新。
- Inputs: 上游 `egress_selection`、池成员、最近使用时间、选择作用域状态。
- Outputs: 一次请求选中的成员与可复述的选择原因。
- covers: `../../prd.md#fr-25-上游出站代理xray-单例`

### REQ-EGP-003

- 代理侧失败 MUST 只包括在发出任何上游请求字节之前可归因于出站代理的失败：SOCKS5 握手失败、代理返回 `407`、经代理建连超时、隧道建立后被代理重置。
- 上游返回的 `4xx`/`5xx`、响应提交后的流中断、上游内容错误 MUST NOT 计为代理侧失败；它们属于上游故障或 **Billing-uncertain failure**，换代理无益且会污染计数。
- 计数 MUST 按选择作用域与成员隔离；同一作用域某成员连续代理侧失败达到 2 次 MUST 触发换成员；该作用域一次完整成功 MUST 清零同一成员的计数。
- 计数与阈值 MUST NOT 改变 **Candidate** 资格、**Binding tier**、**Attempt budget**、模型权限、计费或用量归因。
- Inputs: 逐尝试的失败分类、选择作用域、成员身份。
- Outputs: 连续失败计数、换成员判定。
- covers: `../../prd.md#fr-8-提交前拦截与重试`

### REQ-EGP-004

- 触发换成员后，该成员 MUST 进入 **Proxy cooldown**：首次 60 秒，同一成员在上一次冷却结束后短时间内再次触发时 MUST 指数退避，封顶 300 秒。
- 冷却 MUST 是 core 本地状态，MUST NOT 落库、MUST NOT 进入快照、MUST NOT 跨 core 共享；进程重启或缓存淘汰后 MUST 按无冷却处理。
- 冷却到期后成员 MUST 直接回到选择窗口，MUST NOT 先做探测，MUST NOT 记录或暴露健康评分。
- 选择作用域内所有成员都在冷却时，请求 MUST NOT 排队等待，MUST 按池整体不可用处理。
- Inputs: 换成员判定、成员身份、当前时间。
- Outputs: 成员冷却窗口、冷却退出原因。
- covers: `../../prd.md#fr-25-上游出站代理xray-单例`

### REQ-EGP-005

- 池内至少一个成员 **Effective routing eligibility** 为真时，该上游 MUST 仍成为 **Candidate**，并 MUST 只在可用且不在冷却的成员中选路。
- 池内全部成员不可用时，该上游 MUST NOT 成为候选。成员全部在冷却时，该上游仍参与模型可见性，但请求前门控 MUST 以 `proxy_cooling` 排除它；若因此没有任何候选，请求 MUST 返回 `503 no_upstream_available`，MUST NOT 回退直连。
- 因冷却被跳过的成员与因全部成员冷却而无可用出口的上游 MUST 以 `proxy_cooling` 记录为转发前排除原因；禁用或退役导致的不可路由沿用 `proxy_unavailable`。MUST NOT 新增状态码族。
- 已退役或已删除的成员 MUST 从池中摘除并留下审计记录；池中仍有其他成员时上游 MUST 继续运行。全部成员都已退役时，上游 MUST 按快照省略规则整条省略（fail closed），MUST NOT 解释为空池直连，也 MUST NOT 因单个成员消失而清空其余成员。
- 严格上游出站策略对上游主机名的解析校验 MUST 在池内全部成员不可用时不跳过；只要还能经代理发出请求，MUST 沿用 `socks5h` 的远端解析语义。
- Inputs: 池成员的有效启用、冷却状态、快照能力、上游出站策略。
- Outputs: 候选集合、排除原因、`503`。
- covers: `../../prd.md#fr-25-上游出站代理xray-单例`

### REQ-EGP-006

- 一次请求 MUST 只使用一个池成员作为出口；MUST NOT 在同一请求内并行经多个成员发送同一请求。
- 已发出任何上游请求字节后的失败 MUST NOT 换成员、MUST NOT 换出口地址；这类失败沿用既有的终态与重试语义。
- 代理侧失败且尚未发出字节时，同一候选的下一次尝试 MAY 改用池内另一个可用成员；**Attempt budget** MUST 保持不变，MUST NOT 因换成员而扩预算。
- 换成员 MUST NOT 视为切换到其他 **Candidate**，MUST NOT 触发 **Failover rebinding**。
- Inputs: 逐尝试结果、候选、尝试预算。
- Outputs: 该请求的出口成员序列与终态归属。
- covers: `../../prd.md#fr-8-提交前拦截与重试`

### REQ-EGP-007

- 快照 MUST 新增能力标记 `egress_proxy_pool`。声明该能力的 core MUST 收到 `upstreams[].egress_proxy_ids`（数组）；池非空的上游 MUST 同时收到 `upstreams[].egress_selection`，从未绑定成员的直连上游 MUST 只携带空数组并省略策略字段（策略对空池没有意义）。因成员全部退役而变空的池 MUST 整条省略，MUST NOT 发布为空数组；“空数组”在线上只表示从未绑定的直连。携带 `egress_selection` 的上游 MUST 同时满足 `features.egress_proxy=true`、`features.egress_proxy_pool=true` 且 `egress_proxy_ids` 非空，否则 core MUST 返回 `422 validation_failed` 并指向 `upstreams[<index>].egress_selection`。
- 未声明该能力的 core MUST 只在池大小为 1 时收到等价的单值字段 `upstreams[].egress_proxy_id`；其快照 MUST NOT 携带非空 `egress_proxy_ids`，且 MUST NOT 携带 `egress_selection`（缺失，不是 `null`）。池大小大于 1 的上游 MUST 连同其关系被整条省略，MUST NOT 被降级为单代理或直连。
- `egress_proxy_ids` 非空时 MUST NOT 同时携带非空 `egress_proxy_id`；两种形状 MUST 互斥，违反时 core MUST 返回 `422 validation_failed` 并指向 `upstreams[<index>]`。
- `egress_proxy_ids` 非空时 MUST 逐项引用同一快照中的 `egress_proxies[]`，且 `features.egress_proxy` MUST 为真；`egress_proxies[]` MUST 覆盖池内全部成员，仍被绑定但不可用的成员 MUST 保留并置 `enabled=false`。
- 发给某个实例的 `upstreams[].egress_proxy_ids` 或 `upstreams[].egress_selection` 发生变化时 MUST 递增配置 revision，否则 core 会以 `409 stale_revision` 拒绝同一 revision 的新内容，变更永远无法下发。成员显示名、来源、测速值等不进入快照的属性变化 MUST NOT 递增。成员自身 `enabled` 与 `endpoint` 的推进规则见 [`../egress-proxy/SPEC.md`](../egress-proxy/SPEC.md) REQ-EGR-005。
- Inputs: 池绑定、上游策略、实例声明的能力、出站代理运行态。
- Outputs: 逐实例快照、`409 unsupported_feature`、能力门禁原因。
- covers: `../../protocol.md`

### REQ-EGP-008

- 控制面的自身出站（目录同步、上游连通性测试、出站代理自测）MUST 固定使用池内第一个可用成员；该「第一个」按稳定成员 ID 升序确定，MUST NOT 依赖池的配置顺序或数组顺序。控制面 MUST NOT 复制数据面的 `sticky`/`lru`/`load_balance` 状态或冷却状态。
- 控制面 MUST 在校验、日志与响应中带上实际使用的成员；池内没有可用成员时 MUST 以 `503 no_upstream_available` 失败，MUST NOT 回退直连。
- Inputs: 池绑定、成员有效启用。
- Outputs: 确定性的控制面出口、可追溯的成员身份。
- covers: `../../prd.md#fr-7-上游管理-api`

### REQ-EGP-009

- 逐尝试用量事实 MUST 继续记录产生终态那一次尝试的 `egress_mode` 与 `egress_proxy_id`；MUST NOT 新增按池聚合的用量维度或新的遥测标签。
- live 视图 MUST 展示上游的池成员及各自状态（可用、冷却中、已退役），MUST NOT 只展示单个代理名称。
- 上游编辑器 MUST 提供多选成员与 `egress_selection` 三选一；成员全部不可用时 MUST 显示不可用并保持绑定，MUST NOT 呈现为直连。
- 上游回收站 MUST 展示池内全部成员名称。
- Inputs: 池绑定、成员运行态、逐尝试事实。
- Outputs: 可解释的观测面与可操作的选择器。
- covers: `../../prd.md#fr-12-管理-web`

### REQ-EGP-010

- 迁移 MUST 把既有 `upstreams.egress_proxy_id` 的每条非空值写成一行池成员，并 MUST 删除该列；迁移后 MUST NOT 存在仍读取该列的代码路径。
- 池成员的端口 MUST 沿用既有 **Lazy port allocation**：成员首次被启用或被任一上游绑定时分配一次，之后的启停、加入或移出池 MUST NOT 重新分配；只有删除出站代理或绑定写入失败补偿释放才归还。
- 一次上游写入把 N 个新成员加入池时，MUST 在同一事务内完成全部成员的存在性校验与端口预留，任一失败 MUST 整体回滚且不改变原有池。
- 保存池成员或选择策略 MUST 写审计记录，包含上游、成员集合变化与策略变化。
- Inputs: 既有绑定列、上游写入事务、端口范围。
- Outputs: 迁移后的池、原子性保证、审计记录。
- covers: `../../prd.md#fr-25-上游出站代理xray-单例`

## Verification

### VER-EGP-001

- Method: `server/internal/store` 与 `server/internal/httpapi` 测试，以及真库往返。
- covers: `REQ-EGP-001`、`REQ-EGP-010`
- Pass condition: 上游可保存零、一、多个成员；重复成员返回 `422`；引用退役代理返回 `422` 字段路径；删除被引用的代理返回 `409` 并列出全部引用上游；迁移后原单值绑定成为一行池成员且列已删除；N 成员保存失败时池保持原状。

### VER-EGP-002

- Method: core 单元测试，注入可控时钟与假 SOCKS5 监听器。
- covers: `REQ-EGP-002`、`REQ-EGP-003`、`REQ-EGP-004`
- Pass condition: `sticky` 在多条请求间固定同一成员；`lru` 连续请求轮转并取最久未用成员；`load_balance` 同一亲和键固定成员而不同亲和键分到不同成员；连续 2 次代理侧失败触发换成员、1 次成功清零；上游 `500` 不改变计数；冷却 60 秒后成员回池，重复触发退避至 300 秒封顶。

### VER-EGP-003

- Method: `core/tests` 端到端，含停用成员与全池不可用场景。
- covers: `REQ-EGP-005`、`REQ-EGP-006`
- Pass condition: 池内一个成员禁用时请求从其余成员发出；全池不可用时返回 `503 no_upstream_available` 且直连目标零命中；代理侧失败后同一请求的下一次尝试改用另一成员且尝试次数不超过预算；提交后失败的请求不改变出口成员。

### VER-EGP-004

- Method: `server/internal/cores` 快照测试与校验负例。
- covers: `REQ-EGP-007`
- Pass condition: 声明 `egress_proxy_pool` 的实例收到数组与策略字段；未声明且池大小为 1 的实例收到单值字段；未声明且池大小大于 1 的上游被整条省略；同时携带两种形状的快照被拒绝并带字段路径；悬空成员引用被拒绝。

### VER-EGP-005

- Method: 控制面连通性测试与 live 载荷测试。
- covers: `REQ-EGP-008`、`REQ-EGP-009`
- Pass condition: 目录同步与 `/test` 使用池内第一个可用成员且响应带该成员；全池不可用时返回 `503` 且不发生直连；live 上游载荷含全部池成员及状态；回收站列出全部成员名称。

## Related ADRs

- [ADR 0053：上游绑定出站代理池并支持成员选择策略](../../adr/0053-upstream-egress-proxy-pool.md)

## Visual Evidence

- None

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
- [`../egress-proxy/SPEC.md`](../egress-proxy/SPEC.md)
- `../../prd.md`
- `../../protocol.md`
- `../../api.md`
- `../../../openapi.yaml`
