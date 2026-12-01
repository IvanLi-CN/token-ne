# 代理订阅、批量导入与计划刷新

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.
>
> This topic amends the transport set, inbound-port allocation and admin surface of [`../egress-proxy/SPEC.md`](../egress-proxy/SPEC.md). The profile/Xray runtime contract there stays authoritative except where this file states an explicit amendment.

## Context and Scope

- Context: XP 的订阅入口可以输出 Raw URI、Base64 和 Clash YAML 三种格式；token-ne 现有的出站代理档案只能由管理员逐条创建，上游只能绑定单条档案，管理界面在 Upstreams 页，且控制面没有计划任务。管理员需要把 XP 的节点和订阅导入 token-ne，并让订阅按计划自动更新，而不是手工复制节点。
- In scope: `系统 -> 代理` 页面、手工批量导入节点、代理订阅的增删改查、三种格式的抓取与解析、订阅刷新差异应用、XHTTP/XMUX 传输、延迟端口分配、通用计划任务骨架、权限/审计/指标/限额与 demo 覆盖。
- Out of scope: 自动测速与选路、节点池负载均衡、故障转移、按请求切换代理、代理链、UDP 中继、完整 Mihomo 主配置（`proxy-groups`、`rules`、`proxy-providers`）、sing-box 或其他订阅格式、cron 表达式、订阅抓取自定义 Header、SS2022 SMux 本地客户端策略、多租户代理授权。
- Related: [`../egress-proxy/SPEC.md`](../egress-proxy/SPEC.md)、[`../feature-switches/SPEC.md`](../feature-switches/SPEC.md)、[`../model-upstream-management/SPEC.md`](../model-upstream-management/SPEC.md)。

## Terms and Interfaces

- **Proxy subscription**（代理订阅）：管理员保存的一条订阅 URL，它按间隔被控制面抓取并解析成**Subscription node**；URL 本身是凭据。
- **Subscription node**（订阅节点）：订阅响应中的一个节点。它被物化为一条 **Egress proxy profile**，来源为 `subscription`；连接字段只由刷新写入，不提供逐条编辑。
- **Manual proxy node**（手工节点）：管理员粘贴导入或逐条创建的节点，来源为 `manual`；连接字段可编辑。
- **Node identity**（节点身份）：订阅节点的身份是 `subscription_id + 规范化显示名`；手工节点的身份是规范化端点与凭据哈希（协议、服务器、端口、传输/TLS、凭据）。身份用于刷新时原地更新，不足以用显示名稳定识别的手工节点不会被错误合并。
- **Source state**（来源状态）：订阅节点在最近一次成功刷新中的状态，`active` 表示仍出现在订阅中，`missing` 表示已消失但档案行和上游绑定仍保留。手工节点恒为 `active`。
- **Refresh run**（刷新批次）：一次抓取、解析、差异计算和事务应用的记录，包含触发方式、结果、节点计数和错误。
- **Scheduled task**（计划任务）：持久化的按间隔重复执行的任务定义与运行状态；首个版本只注册 `proxy.subscription.refresh`。
- **Lazy port allocation**（延迟端口分配）：档案首次被启用或被上游绑定时，才从配置的端口范围分配内部 SOCKS5 入站端口；此后启停不重新分配，删除才释放。
- Interfaces: `GET/POST /api/proxy-subscriptions`、`GET/PUT/DELETE /api/proxy-subscriptions/{id}`、`POST /api/proxy-subscriptions/{id}/refresh`、`GET /api/proxy-subscriptions/{id}/runs`、`POST /api/proxy-subscriptions/validate`、`POST /api/proxy-imports/preview`、`POST /api/proxy-imports`、扩展后的 `GET/POST /api/egress-proxies` 与 `GET/PUT/DELETE /api/egress-proxies/{id}`、`scheduled_tasks` / `scheduled_task_runs` / `proxy_subscriptions` 表、`/system/proxy` 页面、Upstreams 的 `egress_proxy_id` 绑定选择器。

## Requirements

### REQ-PRX-001 — 复用代理档案并区分来源

- 订阅节点和手工节点 MUST 都物化为 `egress_proxies` 行，MUST NOT 引入第二套节点表或第二套上游绑定路径。
- `egress_proxies` MUST 增加 `source`（`manual`/`subscription`）、`subscription_id`、`node_key`、`source_name`、`source_state`、`last_seen_at`。`source_name` 是订阅中的原始显示名；`name` 是控制面显示名，订阅节点默认使用 `<subscription.name> / <source_name>`。
- `source = subscription` 时 `subscription_id` MUST 非空；`source = manual` 时 `subscription_id` MUST 为空。`(subscription_id, node_key)` 在订阅节点范围内 MUST 唯一。
- 导入和刷新新增的档案 MUST 默认停用。管理员显式启用的订阅节点才进入 Xray 运行态。
- 订阅节点的连接字段（协议、服务器、端口、凭据、传输/TLS）MUST 只由刷新写入；管理员 MAY 修改本地显示名、启用状态，MAY 测试，MUST NOT 单条删除。修改连接字段 MUST 返回 `422 egress_profile_read_only`，单条删除 MUST 返回 `409 egress_profile_managed`，`source_state=missing` 时启用 MUST 返回 `409 egress_profile_missing`。手工节点保持现有完整 CRUD。
- `node_key` MUST 非空。订阅节点的 `node_key` 是规范化显示名；手工节点的 `node_key` 是协议、服务器、端口、传输/TLS 与凭据的规范化哈希。手工 CRUD 命中同一 `node_key` MUST 返回 `409 egress_profile_duplicate`；批量导入内命中同一身份 MUST 标记 `duplicate` 并跳过。
- 档案被删除时 MUST 释放其端口；订阅节点只能随订阅删除而被删除，且删除订阅前 MUST 保证其没有节点被上游绑定。
- Inputs: 批量导入结果、订阅刷新结果、管理员编辑请求。
- Outputs: 来源可解释、绑定路径唯一、刷新可原地更新的一条档案。

### REQ-PRX-002 — 延迟端口分配

- `egress_proxies.inbound_port` MUST 允许为空，表示“尚未启用或绑定，未占用端口”。
- 档案首次被启用或被上游绑定时 MUST 在单个事务内分配端口；分配 MUST 串行化，两个并发请求 MUST NOT 取得同一端口。端口范围耗尽 MUST 返回 `409 egress_port_exhausted`，且 MUST NOT 留下半启用档案。
- 分配后的端口 MUST 在停用、重新启用和订阅刷新期间保持不变；只有删除档案才释放。
- 已存在的档案迁移后 MUST 保留原端口；被绑定但未启用的档案 MUST 已经拥有端口，保证核心快照仍能携带内部 SOCKS5 端点。
- 订阅批量导入和刷新新增节点 MUST NOT 预占端口；从未分配过端口的节点不进入 Xray，也不消耗端口范围；端口一旦分配，停用或解绑后仍保留，只有删除才释放。
- `inbound_port` 由必填变为可空是管理 API/OpenAPI 的破坏性变更，MUST 提升主版本并更新 OpenAPI、客户端和发布说明。
- Inputs: 启用请求、上游绑定写入、导入、刷新、删除。
- Outputs: 端口只被运行或可绑定的档案占用；批量库存不会耗尽端口范围。
- covers: 修订 `../egress-proxy/SPEC.md#REQ-EGR-003`。

### REQ-PRX-003 — 手工批量导入

- 系统 MUST 接受一次粘贴的 Raw URI 多行、Base64 整段和 Clash YAML；单条节点就是只有一行的批量导入。
- 解析 MUST 支持现有协议：HTTP CONNECT、SOCKS5（含 `socks5h` 别名）、Shadowsocks、VMess、VLESS、Trojan；Clash YAML MUST 只读取 `proxies` 数组，MUST 忽略 `proxy-groups`、`rules`、`proxy-providers`、`smux`、`dialer-proxy` 和其他顶层键。
- 导入 MUST 先预览，再提交：预览返回每个条目的行号、显示名、协议、服务器、端口、传输/TLS 摘要、`has_credentials`、`valid`/`error`；MUST NOT 返回密码、UUID、完整分享链接或完整订阅 URL。
- 提交 MUST 采用部分成功：有效条目创建为来源 `manual`、默认停用的档案；无效条目返回逐条错误；重复身份跳过并标记 `duplicate`。没有有效条目时 MUST 返回 `422 proxy_import_empty`，且不写入任何行。
- 手工节点身份 MUST 使用规范化端点与凭据哈希（协议、小写主机、端口、传输/TLS 规范 JSON、凭据）；同一身份重复粘贴 MUST 去重，不同凭据视为不同节点。
- 网络连通性 MUST NOT 作为导入门槛；测试是独立操作，MUST 并发上限 5，单节点测试复用现有 `POST /api/egress-proxies/{id}/test` 语义。
- 单次导入 MUST 限制 500 条、请求体 2 MiB；超过条数 MUST 返回 `422 proxy_import_too_many`，超过体积 MUST 返回 `413 payload_too_large`，不得截断后静默导入。
- Inputs: 粘贴文本、格式自动识别、预览/提交请求。
- Outputs: 逐条结果、部分成功、不会泄露凭据。

### REQ-PRX-004 — 订阅增删改查与凭据边界

- `proxy_subscriptions` MUST 持久化 `id`、`name`、加密后的 URL、URL 指纹、刷新间隔、启用状态、最近刷新/成功时间、连续失败次数和最近错误；下一次运行时间由对应的**Scheduled task** 持有，响应可联表返回。
- 订阅 URL MUST 使用 `MASTER_KEY` 做 AES-256-GCM 加密；API 响应 MUST 只返回脱敏 URL 和 `has_url`，MUST NOT 返回明文或密文。日志、审计、指标和错误消息 MUST NOT 包含 URL、token、查询串或路径中的凭据。
- 同一 URL 指纹在活动订阅中 MUST 唯一；重复创建返回 `409 proxy_subscription_url_exists`。
- 刷新间隔 MUST 在 300 秒到 7 天之间，默认 3600 秒；创建、更新和刷新 MUST 计算下一次计划时间并写入计划任务。
- 停用订阅 MUST 停止计划刷新并保留全部节点和绑定；手动刷新仍可用。删除订阅时若其任一节点被上游绑定 MUST 返回 `409 proxy_subscription_bound`；无绑定时 MUST 删除订阅、计划任务和其节点。
- 手动刷新 MUST 通过 `POST /api/proxy-subscriptions/{id}/refresh` 执行，整体预算 60 秒；已有刷新在途时 MUST 返回 `409 proxy_subscription_running`。手动刷新与计划刷新共用同一租约。
- Inputs: 订阅 CRUD、URL、间隔、启停、手动刷新。
- Outputs: 可计划、可脱敏展示、不会泄漏订阅凭据的订阅记录。

### REQ-PRX-005 — 抓取与格式解析

- 抓取 MUST 只接受 `http`/`https`；默认只允许 `https`，仅当 `ALLOW_PRIVATE_UPSTREAMS=true` 时允许 `http`、loopback 和私网地址。
- 抓取 MUST 使用 10 秒超时、最多 3 次重定向、2 MiB 响应体上限、仅接受 2xx；每次重定向后的目标 MUST 重新满足协议和地址策略；MUST NOT 转发自定义 Header。
- 格式识别顺序 MUST 为：出现 `proxies:` 或可解析的 YAML mapping 时按 Clash；出现 `://` 行时按 Raw；否则按 Base64 解码后再按 Raw。Base64 MUST 支持标准/URL-safe 和有无 padding。
- 订阅响应中没有任何可解析节点时 MUST 视为刷新失败，保留上一次成功快照，不把“空订阅”解释为删除全部节点。单次解析结果超过 1000 个节点时 MUST 整次失败并保留上次快照，返回 `422 proxy_subscription_too_many_nodes`，不得截断后应用前 1000 条。
- 解析 MUST 保留 XP 当前默认传输：VLESS `type=xhttp`/`net=xhttp`、`path`、`host`、`mode` 和 `extra`（含 `xmux`）；Raw URI 的 `extra` MUST 只 percent-decode 一次；Clash 的 `xhttp-opts` MUST 映射到同一传输字段。`alpn` MUST 保留用于身份和 TLS/XHTTP 映射。
- SS2022 Clash 条目中的 `smux` MUST 被解析并忽略；它是 Mihomo 客户端策略，不是 Xray 客户端字段，MUST NOT 写入档案，也 MUST NOT 导致条目被拒绝。
- 显示名 MUST 取自 Raw URI 的 `#name` 或 Clash 的 `name`；空名 MUST 使用 `protocol://server:port` 作为回退。同一订阅内规范化显示名重复的节点 MUST 逐条拒绝并标记 `duplicate_name`，不得静默加后缀。
- Inputs: 订阅 URL 或粘贴文本。
- Outputs: 规范化节点列表、逐条安全错误、可重放的刷新结果。

### REQ-PRX-006 — 刷新差异与绑定语义

- 一次成功刷新 MUST 在一个事务内应用差异，并记录新增、更新、消失、忽略和总发现数。
- 新节点 MUST 创建为来源 `subscription`、`source_state=active`、默认停用、无端口；不得自动启用。
- 已存在节点 MUST 原地更新服务器、端口、凭据、传输和 TLS；保留管理员本地显示名、启用状态和上游绑定。连接字段变化且档案已启用时 MUST 进入现有 staged swap；档案停用时只更新数据库。
- 本次未出现的节点 MUST 标记 `source_state=missing`、停用并移出 Xray；档案行和上游绑定 MUST 保留，不自动删除。被绑定节点消失后上游没有候选，请求 MUST 失败，MUST NOT 回退直连。`source_state=missing` 时管理员启用 MUST 被拒绝（`409 egress_profile_missing`），避免节点重现后绕过“保持停用”的约束。
- 重新出现的节点 MUST 清除 `source_state=missing`，但 MUST 保持停用；管理员重新启用后才恢复运行态。
- 凭据轮换 MUST 被视为同一节点的更新，不得删除并重建档案，从而保留绑定和用量归因。
- 刷新失败（抓取失败、解析零节点、事务失败）MUST 保留上一次成功快照、节点、绑定和端口，只更新错误与计划；不得部分应用。
- 单个订阅失败 MUST NOT 阻塞其他订阅；每个订阅独立记录最近结果。
- Inputs: 上次成功快照、本次解析结果、现有档案、绑定关系。
- Outputs: 原子、可解释、绝不静默改路由的差异。

### REQ-PRX-007 — XHTTP/XMUX 传输

- `transport.network` MUST 增加 `xhttp`；`transport` MUST 增加 `mode` 和 `extra`。`mode` 取值 MUST 限于 `auto`、`packet-up`、`stream-up`、`stream-one`，缺省为 `auto`。
- `xhttp` MUST 只对 VLESS 开放；其他协议使用 `xhttp` MUST 返回 `422 transport.network`。
- XHTTP MUST 支持 `host`、`path` 和 `extra`；`extra` MUST 是 JSON object，只接受 XP 会输出的字段集，至少包括 `xmux` 及其 `max-connections`、`max-concurrency`、`c-max-reuse-times`、`h-max-request-times`、`h-max-reusable-secs`、`h-keep-alive-period`；未知字段 MUST 返回 `422`，不得透传后静默忽略。
- XHTTP+REALITY MUST 被允许，并 MUST 允许携带 `alpn`；Xray 的 REALITY 配置没有 ALPN 字段时，`alpn` MUST 保留在规范化节点/身份中，但 MUST NOT 被塞入不支持的 `realitySettings` 字段。非 XHTTP 的 REALITY 仍按现有契约拒绝 `alpn`。传输行为 MUST 由 `xhttpSettings` 和现有 TLS/REALITY 映射决定。
- XHTTP 档案的 VLESS `flow` MUST 为空；带 `flow` 的 XHTTP 条目 MUST 返回 `422`，不得降级为 Vision/TCP。
- Xray outbound MUST 使用 `network: "xhttp"` 与 `xhttpSettings`；`extra` 的传递与顶层字段优先级 MUST 遵循 Xray 的 SplitHTTP 语义。导入、刷新、测试和运行时 MUST 共用同一个 outbound 构造器。
- Inputs: Raw/Clash 节点、档案编辑器、Xray 配置构造。
- Outputs: XP 默认 VLESS XHTTP 节点可导入、可测试、可绑定。

### REQ-PRX-008 — 通用计划任务骨架

- 控制面 MUST 提供持久化的计划任务定义与运行记录；首个版本 MUST 只注册 `proxy.subscription.refresh`，每个订阅对应一条任务行，任务 key 必须能定位到订阅。
- `scheduled_tasks` MUST 至少包含任务 key、kind、subject、间隔、启用状态、下一次运行时间、租约、最近开始/结束时间、最近状态、最近错误和连续失败次数；`scheduled_task_runs` MUST 记录触发方式（`scheduled`/`manual`）、状态、开始/结束时间、摘要和错误。
- API 进程 MUST 每 30 秒检查一次到期任务；任务 MUST 通过数据库租约或等价机制保证同一任务不会并发执行；进程崩溃后租约过期必须允许重试。
- 计划刷新 MUST 为每个订阅独立调度：默认 3600 秒，最小 300 秒，最大 7 天；成功后的下一次运行 MUST 加入 0–10% 抖动。计划任务 MUST NOT 使用 cron 表达式。停用任务 MUST 清空 `next_run_at`，响应为 `null`；重新启用时重新计算。
- 失败后退避 MUST 为 30 秒 → 2 分钟 → 10 分钟，并以订阅间隔为上限；连续失败次数和最近错误 MUST 可见。下一次成功 MUST 清零连续失败次数。
- 停用订阅 MUST 停用其任务，但手动刷新仍可用；删除订阅 MUST 删除其任务。手动刷新 MUST 使用同一租约，并记录 `manual` 运行。
- 订阅的 `interval_seconds` 是管理入口的事实；任务行的间隔 MUST 在同一事务内镜像它，不得出现两套可独立编辑的间隔。
- 运行记录 MUST 保留 30 天；`GET /api/proxy-subscriptions/{id}/runs` MUST 返回按时间倒序的记录，默认 20 条、最多 100 条；页面 MUST 显示最近 20 次运行。手动刷新响应 MUST 返回本次运行和更新后的订阅。清理 MUST 有界，不得阻塞调度。
- 关闭控制面时 MUST 停止领取新任务并取消在途刷新；在途运行 MUST 标记为取消或失败，不得伪装为成功。
- Inputs: 订阅、间隔、启停、进程生命周期。
- Outputs: 单实例安全、可恢复、有历史可查的计划刷新。

### REQ-PRX-009 — 管理界面与入口

- 主导航的系统子导航 MUST 增加一级项 `代理`，路径 `/system/proxy`；页面 MUST 包含连续的「订阅」与「代理档案」两个锚点区域。
- `代理` 页 MUST 提供订阅列表（名称、脱敏 URL、间隔、启停、最近/下次刷新、最近结果、节点数、立即刷新、删除）和订阅创建/编辑抽屉。URL MUST 只写不读，编辑时留空表示保留原 URL。订阅行 MUST 可展开查看最近 20 次运行（触发方式、状态、耗时、节点计数和错误分类）；运行记录保留 30 天。
- `代理` 页 MUST 提供档案列表（来源、名称、协议、服务器、启用状态、有效启用、运行态、端口、绑定上游、最近测试）和操作：创建手工档案、批量导入节点、测试、启用/停用、编辑本地别名、删除手工档案。订阅节点 MUST 显示 `subscription` 来源和只读连接字段。
- 批量导入 MUST 使用两阶段对话框：粘贴/预览/提交；预览逐条显示有效性和安全摘要，提交显示新增、跳过、拒绝计数。MUST NOT 显示密码、UUID 或完整链接。
- 上游编辑页 MUST 保留 `egress_proxy_id` 绑定选择器，列出所有档案；订阅节点不可用时 MUST 显示「不可用」和原因，MUST NOT 显示为直连。Upstreams 页 MUST NOT 再承载完整代理档案管理区域，只提供绑定和跳转到 `/system/proxy` 的链接。
- `系统 -> 代理` 入口 MUST 始终存在，不受功能开关影响；功能开关 MUST NOT 隐藏导航、路由或页面。Xray overlay 未部署时页面仍可用，但启用档案 MUST 因网络门禁失败并返回结构化错误。
- Web demo MUST 覆盖新页面、订阅列表、导入预览和只读订阅节点状态，使用合成数据；不得出现真实订阅 URL、token、节点凭据或代理地址。
- Inputs: 订阅/档案 API、导入预览 API、上游绑定。
- Outputs: 唯一、可操作、不会误导的代理配置入口。

### REQ-PRX-010 — 安全、审计与可观测性

- 订阅 URL、节点凭据和完整分享链接 MUST NOT 出现在 API 响应（预览除外，但预览也不含凭据）、日志、审计、指标标签或浏览器持久化状态中。
- 创建、修改、删除订阅，手动刷新，批量导入和档案启停 MUST 写审计；审计只记录 ID、名称、计数、结果和错误分类，不记录 URL 或凭据。
- 指标 MUST 至少覆盖订阅刷新次数/成功/失败/耗时、发现/新增/更新/消失节点数、抓取失败分类、计划任务租约冲突和端口分配失败；标签 MUST 有界，不得使用 URL、token 或节点凭据。
- 刷新错误 MUST 区分至少：URL 非法（`422 proxy_subscription_url_invalid`）、连接/TLS/非 2xx（`502 proxy_subscription_fetch_failed`）、超时（`504 proxy_subscription_fetch_timeout`）、重定向过多（`502 proxy_subscription_redirect_limit`）、响应过大（`413 payload_too_large`）、格式无法识别（`422 proxy_subscription_parse_failed`）、零节点（`422 proxy_subscription_empty`）、超过节点上限（`422 proxy_subscription_too_many_nodes`）、数据库应用失败（`500 proxy_subscription_apply_failed`）、租约冲突（`409 proxy_subscription_running`）。部分节点解析失败在运行摘要中报告，不单独映射错误码。
- Inputs: CRUD、刷新、导入、启停、调度器。
- Outputs: 可排障但不泄露凭据的审计与指标。

## Verification

### VER-PRX-001

- Method: 用 Raw、Base64、Clash 三种 fixture 和 XP 当前 VLESS XHTTP/SS2022 形态执行预览与提交；覆盖重复身份、空名、重名、无效协议、超限输入，以及既有手工档案的 `node_key` 回填。
- covers: `REQ-PRX-001`, `REQ-PRX-003`, `REQ-PRX-005`, `REQ-PRX-007`
- Pass condition: 三种格式都能解析；有效条目被创建为停用档案；无效条目逐条报告；重复身份不重复创建，不同凭据视为不同节点；既有手工行回填后可被唯一索引约束；响应、日志和事件中没有密码、UUID 或完整链接。

### VER-PRX-002

- Method: 并发启用/绑定同一批无端口档案；检查端口分配、停用后保留、删除后回收、范围耗尽。
- covers: `REQ-PRX-002`
- Pass condition: 每个并发请求最多取得一个唯一端口；耗尽返回 409 且无半启用行；停用和重新启用复用原端口；删除后可被重新分配。

### VER-PRX-003

- Method: 用假订阅服务器依次返回新增、凭据轮换、节点缺失、节点重现、抓取失败、空响应和部分无效节点。
- covers: `REQ-PRX-004`, `REQ-PRX-006`
- Pass condition: 新增停用；轮换原地更新且保留绑定；缺失停用并保留行/绑定；重现保持停用；失败保留上次快照；事务失败不留下部分更新；被绑定节点缺失后上游无候选且无直连。

### VER-PRX-004

- Method: 计划任务集成测试：到期领取、租约冲突、进程崩溃后过期重试、停用订阅、删除订阅、手动刷新、`next_run_at` 禁用时为空、运行记录接口、30 天清理；使用可控时钟。
- covers: `REQ-PRX-008`
- Pass condition: 同一任务不并发执行；失败按 30s/2m/10m 退避且不超过间隔；成功加入抖动并清零失败；停用时 `next_run_at=null`；手动刷新记录 `manual` 并返回运行与订阅；运行接口返回最近记录；删除订阅清理任务；运行记录按 30 天有界保留。

### VER-PRX-005

- Method: 用 Xray `infra/conf` 装载由 XHTTP fixture 生成的 outbound；覆盖 `type=xhttp`/`net=xhttp`、四种 mode、`extra.xmux`、REALITY、SS2022 `smux` 忽略和带 `flow` 的拒绝路径。
- covers: `REQ-PRX-005`, `REQ-PRX-007`
- Pass condition: 生成的 `xhttpSettings` 字段与 Xray 语义一致；REALITY+XHTTP 可装载；`smux` 不进入档案且不导致拒绝；带 `flow` 的 XHTTP 返回 422；非 VLESS 的 xhttp 返回 422。

### VER-PRX-006

- Method: Web 组件与路由测试覆盖 `/system/proxy`、订阅抽屉、导入预览/提交、只读订阅节点、缺失节点徽标、Upstreams 绑定与旧区域移除；demo mock 覆盖新 API。
- covers: `REQ-PRX-001`, `REQ-PRX-009`
- Pass condition: 系统子导航只有一个“代理”入口；页面可完成订阅和导入流程；订阅节点连接字段不可编辑；上游绑定不可用时显示不可用；demo 无真实 URL/凭据且未覆盖的 API fail-closed。

### VER-PRX-007

- Method: 安全测试：脱敏响应、日志/审计/指标扫描、http/私网限制、重定向策略、响应体上限、超时、并发刷新冲突。
- covers: `REQ-PRX-004`, `REQ-PRX-005`, `REQ-PRX-010`
- Pass condition: URL 和凭据不出现在任何允许检查的表面；默认拒绝 http/私网；开启 `ALLOW_PRIVATE_UPSTREAMS` 后仅允许声明范围；重定向仍受同一策略；超限和超时返回稳定错误码。

## Related ADRs

- [ADR 0021：代理订阅库存复用出站代理档案并延迟分配端口](../../adr/0021-proxy-subscription-inventory-reuses-egress-profiles.md)
- [ADR 0022：计划任务在 API 进程内用数据库租约调度](../../adr/0022-scheduled-tasks-in-api-process.md)
