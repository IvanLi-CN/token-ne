# 路由轨迹与逐尝试观测

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: 网关当前每个请求只持久化一条终态用量记录；只有产生终态的那次尝试的上游、出口与尝试次数可见。请求详情、会话详情、上游记录与实时路由因此无法回答“试过哪些候选、为什么切走、哪些请求经过了这个上游”，转发前拒绝也完全不可见。实时路由的候选是按当前配置重算的，不是决策时快照。
- In scope: 每请求路由轨迹快照、逐尝试事实、转发前拒绝事实、请求/会话/上游/实时四个展示面、功能开关、存储与保留期边界、跨版本兼容。
- Out of scope: 改变终态记账口径（Token、费用、请求 KPI 仍只认终态事件）；请求/响应正文或请求头留证；历史配置回放与旧数据回填；账号池、权重或健康评分；独立拒绝页面；拒绝事实到具体上游的归属；跨 core 的轨迹拼接。

## Terms and Interfaces

- **Request** (请求): 一次下游调用，对应一条终态用量记录。
- **Attempt** (尝试): 一个 Request 内对某个 **Candidate** 发起的一次上游 HTTP 发送；一个 Request 可以有 1–10 次 Attempt。
- **Terminal attempt** (终态尝试): 产生下游响应的那次 Attempt；Token、费用、请求 KPI 与上游用量聚合只认它。
- **Route trace** (路由轨迹): 一个 Request 的解析、候选、排序、Attempt 序列与终态的只读因果视图；每个字段必须标明记录值、重算值或未记录。
- **Rejected request** (拒绝请求): 在任何 Attempt 之前被拒绝的下游调用；没有终态用量记录，不参与 Token、费用与请求 KPI。
- **Touched upstream** (经过上游): 至少收到一个 Request 的一次 Attempt 的上游；与 Terminal attempt 的上游区分。
- Interface: usage event v1 增加可选 `attempts[]` 与 `route_trace`，usage batch 增加可选顶层 `rejections[]`；core 在 `/meta` 的 `features` 中声明可选能力 `route_trace`，配置快照用 `features.route_trace` 布尔键标记启用。
- Interface: 标准功能 `routing.route_trace`，显示名“路由轨迹”，默认启用；关闭时停止新事实写入并隐藏轨迹读面。
- Interface: `GET /api/requests/{request_id}` 增加可空 `route_trace` 与 `attempts[]`。
- Interface: `GET /api/route-traces?upstream_id=<id>&scope=terminal|touched`；`touched` 行带 `relation`、`attempts_here`、`attempts_total` 与终态上游。
- Interface: `GET /api/route-rejections?window=...&reason=...&limit=...` 返回拒绝事实与聚合行。
- Interface: `live.routing` 决策摘要增加 `first_retry_error`、`candidate_count` 与轨迹来源；`live.upstream-detail` 增加 `touched_requests` 计数。
- Interface: 存储表 `request_routes`、`request_attempts`、`route_rejections`；默认保留期 30 天、30 天、7 天。
- Interface: `usage.rejection_budget_per_minute` 默认 60，burst 120；预算由 core 执行。
- Interface: 事件与实时载荷见 `./contracts/events.md`；HTTP 读面见 `./contracts/http-apis.md`；存储与保留期见 `./contracts/db.md`。

## Requirements

### REQ-TRACE-001 — 决策快照

- 系统 MUST 为每个进入转发的网关请求记录一份决策时快照：请求模型、解析后模型、命中的规则（规则 ID、作用域、position、exact/glob）、亲和选择（source、epoch、generation、目标上游、绑定来源、最近成功上游、hard、blocked）、首个候选的结构化选择依据（`code`、`selected_candidate_order`、`selected_upstream_id`、`tier`、`binding_source`、`binding_generation`、`recent_success`）、按顺序排列的候选（上游 ID、上游模型、档位、顺序、状态、`reason_code`）与被排除的绑定及原因。无亲和时按最近成功、档位、会话级确定性哈希与上游 ID 排序。
- 决策依据 MUST 使用封闭代码与字段表达；MUST NOT 用自然语言段落替代。UI MUST 显示 `resolution.decision.code`、选中候选、规则、亲和字段、`recent_success`、档位，以及每个候选的 `reason_code`。
- 候选、排除项和决策目标的上游名称 MUST 优先使用同请求的尝试数据，其次使用当前上游目录，最后回落到上游 ID 的前 8 位。目录名称仅用于展示，MUST NOT 写回决策快照。已有目录时 MUST NOT 发起补查或阻止未使用的目录被回收；没有目录时 MAY 按缺失 ID 批量读取名称，且 MUST NOT 跟随轨迹轮询重复查询未过期的名称或查无结果。
- 快照 MUST 来自决策时的 core 配置与亲和状态，MUST NOT 由控制面按之后的配置重算。
- 快照 MUST 有界：候选、排除项与最近成功上游各最多 8 条，字符串最多 64 个字符（请求/解析模型最多 256，上游模型最多 128），超出时截断并置 `truncated`。
- 未命中任何规则时 MUST 记录 `model_id` 回落；没有亲和键或亲和关闭时 `affinity` MUST 为 `null`，MUST NOT 伪造 `fresh`。
- Inputs: 请求模型、core 配置快照、名称路由结果、亲和选择、端点。
- Outputs: 可按 request_id 读取的决策时快照。
- covers: `../../prd.md#fr-6-上游候选与路由`, `../../prd.md#fr-28-实时管理界面`

### REQ-TRACE-002 — 逐尝试事实

- 系统 MUST 记录每个网关请求的每一次上游尝试，包括同一上游的重复尝试（生图重试）与收到响应前的失败尝试。
- 每条尝试 MUST 携带：从 1 开始的尝试序号、上游 ID、上游模型、出口方式与代理 ID、开始时间、已知时的 TTFB 与耗时、已知时的上游 HTTP 状态、失败时的网关错误分类与错误码、之后是否重试、是否为终态尝试。
- 尝试序列 MUST 连续无缺口；终态尝试的上游与出口 MUST 与终态用量记录一致，上游状态与改写后状态分别由尝试字段和既有终态字段表达。
- 每个请求的尝试 MUST 限制在 1–10 次；未知的耗时与状态 MUST 为 `null`，MUST NOT 写 0。
- Inputs: 候选循环、重试决策、终态事实。
- Outputs: 与请求和终态事件关联的有序尝试事实。
- covers: `../../prd.md#fr-6-上游候选与路由`, `../../prd.md#fr-28-实时管理界面`

### REQ-TRACE-003 — 终态记账不变

- 终态用量记录 MUST 仍然是 Token、费用、请求数、成功/失败率、延迟分位与模型/上游用量聚合的唯一来源。
- 尝试与轨迹事实 MUST NOT 计入请求数或用量，MUST NOT 携带 Token/费用字段，MUST NOT 被 KPI 聚合读取。
- 终态尝试的上游与出口 MUST 与终态用量记录逐字段一致；状态码改写仍由现有终态字段表达。不一致 MUST 在摄入时拒绝或作为数据错误暴露，MUST NOT 静默修正。
- Inputs: 尝试事实、终态事件。
- Outputs: 记账语义不变；尝试只在路由可观测面可见。
- covers: `../../prd.md#fr-6-上游候选与路由`, `../../prd.md#fr-28-实时管理界面`

### REQ-TRACE-004 — 转发前拒绝

- 系统 MUST 为任何上游尝试之前被拒绝的下游调用记录拒绝事实：未知或不可路由的模型（404）、下游 Key 模型白名单拒绝（403）、没有协议兼容上游（503）。
- 拒绝事实 MUST 携带：时间、core 实例、request_id、已认证时的下游 Key、reason、detail 与下游 HTTP 状态；请求模型（最多 256 字符）与端点在尚未解析或不可用时 MAY 为 `null`，不得伪造。
- 拒绝 MUST NOT 创建终态用量记录、Token/费用事实或请求列表行，MUST NOT 影响请求、成功/失败与错误率 KPI。例外：空候选池沿用既有 `local_error` 终态记录，同时记录一条拒绝事实用于可见性；该拒绝事实不改变记账与 KPI。
- reason MUST 使用封闭词表，未知 reason MUST NOT 落库；detail MAY 为 `null` 或最多 256 字符的短文本。
- 每个 core 实例 MUST 执行拒绝预算：默认每分钟 60 条、burst 120；超出后相同 `(minute, downstream_key, endpoint, http_status, reason)` MUST 聚合为一行并带 `count` 与 `sampled`；聚合桶不包含 `requested_model`，混合模型时该字段为 `null`。预算 MUST 可配置，控制面环境变量为 `REJECTION_BUDGET_PER_MINUTE` 与 `REJECTION_BURST`。
- Inputs: 转发前拒绝路径、请求元数据、拒绝预算。
- Outputs: 有界的拒绝事实与聚合行。
- covers: `../../prd.md#fr-6-上游候选与路由`, `../../prd.md#fr-28-实时管理界面`

### REQ-TRACE-005 — 请求详情轨迹

- 功能启用且请求有记录事实时，共享的请求详情抽屉 MUST 为每个网关来源请求渲染路由轨迹，成功请求也必须渲染。
- 轨迹 MUST 按因果顺序展示：解析（请求名 → 规则或模型 ID）、结构化决策依据、按顺序的候选及 `reason_code`、尝试序列及结构化重试字段、终态结果。
- 失败尝试 MUST 展示上游状态/错误与网关分类；终态尝试 MUST 额外展示下游结果。现有失败链 MUST 折叠进终态尝试，MUST NOT 作为第二个并列的因果视图。
- 轨迹 MUST 适配抽屉宽度使用纵向布局；在支持的抽屉宽度下 MUST NOT 需要横向滚动。
- 每个字段或分组 MUST 标明来源：记录值、重算值或未记录；重算候选 MUST NOT 被呈现为决策时事实。
- 决策依据 MUST 由 `resolution.decision` 与每个候选的 `reason_code` 组成；MUST NOT 用自然语言段落解释选择。重试依据 MUST 由 `http_status`、`error_class`、`retry` 与下一候选顺序组成；下一候选不在记录的 8 条候选内时 MUST 显示“未知/其他候选”，不得伪造顺序。MAY 附带由这些字段推导的 `retry_reason_code`，MUST NOT 用自然语言段落代替。
- Inputs: 请求详情 API、功能状态。
- Outputs: 可读、可访问、带文字/表格替代的轨迹。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-TRACE-006 — 会话详情轨迹

- 会话详情页 MUST 为可见请求提供逐请求轨迹列表，并复用同一轨迹组件；展开行 MUST 显示完整轨迹。
- 会话的切换时间线 MUST 来自记录的亲和事实与终态尝试；MUST NOT 把重算候选当作切换原因。
- 没有尝试事实的会话 MUST 保留现有亲和/工作集事实，并显示“未记录”的轨迹状态。
- Inputs: 会话亲和详情、作用域记录、尝试事实。
- Outputs: 逐请求轨迹与切换上下文。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-TRACE-007 — 上游记录口径

- 上游详情的 scoped 历史 MUST 提供 URL 可寻址的口径切换：“终态在此”（默认）与“经过此上游”；实时尾部 MUST 保持终态口径，并在“经过此上游”下明确标注。
- “终态在此” MUST 一行一个请求，只包含终态尝试命中该上游的请求。
- “经过此上游” MUST 一行一个请求，包含至少一次尝试命中该上游的请求，并按请求去重；每行 MUST 携带 `attempts_here`、`attempts_total`、`relation`（`terminal` / `failover_away` / `failover_in`）与终态上游。
- 轨迹区 MUST NOT 展示终态请求数与经过请求数的聚合计数；口径切换由标签表达。
- 对话与模型聚合 MUST 保持“落地”口径，只统计终态命中该上游的调用；MAY 展示 touched 计数或 chip，但 MUST NOT 把只尝试过的调用计入 Token、费用或延迟聚合。
- 记录行 MUST 复用共享的请求详情抽屉；打开转出请求时 MUST 展示完整尝试链与终态上游。
- Inputs: 尝试事实、终态事件、上游 ID。
- Outputs: 有作用域、去重的请求列表与不变的聚合语义。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-TRACE-008 — 实时路由与拒绝

- `routing.route_trace` 启用且有记录事实时，实时路由面板 MUST 使用记录的快照与尝试；只有功能启用且没有记录快照的决策（旧事件、旧 core，或当前 core 因 8 KiB 上限丢弃快照）才 MAY 使用重算候选，并 MUST 标注“重算”；功能关闭时 MUST 显示已关闭状态，MUST NOT 读取已存轨迹事实。
- `retry_reason` MUST 描述触发第一次重试的失败，而不是终态错误分类；发生重试并最终成功时 MUST 仍然有非空原因。
- 运行态视图 MUST 提供拒绝区，列出拒绝事实与聚合行的时间、reason/detail、下游 Key、请求模型、端点、`count` 与 `sampled`；单条拒绝 MAY 打开小型浮层。
- 本版本 MUST NOT 把拒绝归属到具体上游；拒绝区是全局的，不进入上游页。
- 实时列表载荷 MUST 保持摘要级；完整轨迹 MUST 按 request_id 按需获取，面板 MUST NOT 超过现有 256 KiB 单帧预算。
- Inputs: 终态事件、记录轨迹、拒绝事实、功能状态。
- Outputs: 真实且受帧预算约束的路由/拒绝视图。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-TRACE-009 — 功能开关

- `routing.route_trace` MUST 是代码注册的标准功能，显示名“路由轨迹”，默认启用，且不依赖其他功能。
- 启用时，声明 `route_trace` 能力的 core MUST 上报尝试与轨迹事实；控制面 MUST 接受并暴露它们。
- 关闭时，声明能力的 core MUST 停止写入新的尝试、轨迹与拒绝事实；控制面 MUST NOT 提供轨迹专用读面（会话轨迹、上游 `scope=touched`、拒绝区），并 MUST 在请求/会话/上游轨迹区显示稳定的“已关闭”说明。通用请求详情 MUST 保持可用，其轨迹字段 MUST 为空。
- 关闭期间已存事实 MUST 保留，重新启用后 MUST 恢复可见；关闭 MUST NOT 删除历史。
- 未声明 `route_trace` 能力的 core MUST 继续服务流量；控制面 MUST NOT 要求其事实，也 MUST NOT 向其发布该功能。
- 功能控件 MUST NOT 改变导航、路由、设置卡片或控件本身的存在性，遵守功能开关契约。
- Inputs: 功能状态、core 能力、已存事实。
- Outputs: 一个可见开关、确定的记录/读取行为与优雅降级。
- covers: `../../prd.md#fr-23-配置发布与兼容性`, `../../prd.md#fr-27-系统功能配置中心`

### REQ-TRACE-010 — 存储、保留期与容量

- 尝试、轨迹与拒绝事实 MUST 与终态用量记录分开存储；终态用量记录 MUST NOT 增加列表/KPI 查询必须读取的逐尝试大字段。
- 默认保留期：轨迹与尝试 30 天，拒绝 7 天。保留期 MUST 可配置，控制面环境变量为 `USAGE_RETENTION_DAYS` 与 `ROUTE_REJECTION_RETENTION_DAYS`，并按有界批量清理；尝试/轨迹 MUST 随终态用量记录或同一时间窗删除，MUST NOT 留下孤儿行。
- 摄入 MUST 批量且幂等：同一终态事件与尝试序号重复投递 MUST NOT 产生重复行。
- 索引 MUST 支撑 `(upstream_id, request_occurred_at DESC)` 的上游记录口径与 `(terminal_event_id, attempt_index)` 的请求/会话读取；上游列表与计数 MUST NOT 依赖扫描 JSONB 文档。
- 超过 50 万请求/天或新表超过 50 GB 时，部署 MUST 使用时间分区并 drop 旧分区，而不是逐行删除；尝试分区键 MUST 使用终态事件时间，保证同一请求链不跨分区；低于该阈值 MAY 使用有界删除。
- 拒绝事实 MUST 受每实例预算约束；拒绝风暴 MUST NOT 超过保留期清理或 spool 容量。
- Inputs: 摄入批次、保留期任务、请求量。
- Outputs: 有界增长、无记账污染、无孤儿事实。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-TRACE-011 — 兼容与迁移

- usage event 协议 MUST 只增加可选 `attempts[]`、`route_trace` 与 batch 顶层可选 `rejections[]`；旧 core 不带这些字段时 MUST 被接受，旧接收方 MUST 忽略未知字段，控制面 MUST 存 `null`/空事实，MUST NOT 伪造。
- 新 core 能力 `route_trace` MUST 通过 `/meta` 协商；控制面 MUST 只向声明能力的 core 期待这些字段，并 MUST 保持未声明 core 继续服务。
- 迁移 MUST 只增加表或列；MUST NOT 回填尝试或改写历史用量行。导入历史 MUST 保持无尝试事实，MUST NOT 被删除或重建。
- OpenAPI、`docs/api.md`、错误契约与 demo fixture MUST 在功能默认启用前同步新字段与端点。
- Inputs: 新旧 core、迁移、API 文档。
- Outputs: 滚动升级兼容与诚实的历史状态。
- covers: `../../prd.md#fr-23-配置发布与兼容性`

### REQ-TRACE-012 — 轨迹来源与可访问性

- 每个轨迹字段或分组 MUST 暴露来源：`recorded`、`recomputed` 或 `missing`。UI MUST 以文字与图标区分，MUST NOT 只靠颜色。
- 功能关闭时轨迹读面 MUST 显示“已关闭”；`trace_source` MAY 取 `closed`，它是请求级功能状态，不参与字段级 `recorded`/`recomputed`/`missing` 三态。
- 重算值 MAY 只出现在契约已允许的旧实时路由上下文；请求/会话/上游轨迹面 MUST 使用记录事实或显示未记录。
- 轨迹 MUST 提供文字/表格替代与键盘访问；状态 MUST 由文字/图标表达，MUST NOT 只靠颜色。
- 动效 MUST 只用于状态切换，并 MUST 遵守 `prefers-reduced-motion`。
- Inputs: 轨迹视图模型、功能状态、可访问性设置。
- Outputs: 诚实、可访问的轨迹面。
- covers: `../../prd.md#fr-28-实时管理界面`

## Verification

### VER-TRACE-001

- Method: core 路由测试与摄入契约测试覆盖上游作用域规则、全局规则、模型 ID 回落、策略拒绝、代理不可用、协议降级；构造 9 个候选与 9 个排除项检查截断。
- covers: `REQ-TRACE-001`
- Pass condition: 快照与 core 决策一致；后续配置变更不改变已存快照；候选/排除项与 `truncated` 符合上限。

### VER-TRACE-002

- Method: core 转发测试覆盖一次成功、两次 failover、三次尝试、生图同一上游重试、连接失败与首字节超时。
- covers: `REQ-TRACE-002`
- Pass condition: 尝试序号连续；每次尝试的上游/状态/错误/重试标记正确；终态尝试与用量事件逐字段一致；未知耗时为 `null`。

### VER-TRACE-003

- Method: 摄入与分析查询测试在存在尝试/轨迹行时运行总览、统计、请求列表、模型/上游聚合与费用查询。
- covers: `REQ-TRACE-003`
- Pass condition: 所有 KPI/Token/费用/请求数与无尝试行时一致；尝试行不带 Token/费用；终态不一致被拒绝或报错。

### VER-TRACE-004

- Method: core 与摄入测试覆盖 404、403、503 `no_compatible_upstream`；构造每分钟超过预算的拒绝流；检查封闭词表。
- covers: `REQ-TRACE-004`
- Pass condition: 三类拒绝都产生拒绝事实且不产生用量事件；超出预算后聚合行带 `count`/`sampled`；未知 reason/detail 被拒绝。

### VER-TRACE-005

- Method: Web 组件测试与 Playwright 覆盖成功请求、失败请求、旧 core、导入历史、无事实请求；检查纵向布局、失败链折叠、来源标记与表格替代。
- covers: `REQ-TRACE-005`
- Pass condition: 成功/失败请求都有轨迹；决策依据以 `reason_code` 与结构化字段呈现且无自然语言理由段落；失败链只出现在终态尝试内；旧/导入显示“未记录”；抽屉内无横向滚动；键盘可访问。

### VER-TRACE-006

- Method: 会话详情组件测试与 Playwright 构造有/无切换、有/无尝试事实的会话。
- covers: `REQ-TRACE-006`
- Pass condition: 逐请求轨迹可展开；切换时间线来自记录事实；无事实时显示“未记录”且不伪造候选。

### VER-TRACE-007

- Method: 上游详情 API/UI 测试构造终态命中、先失败后转出、先他处后转入三类请求；检查 URL 口径、去重与聚合，并断言轨迹区不展示聚合计数。
- covers: `REQ-TRACE-007`
- Pass condition: 两个口径返回不同集合且可 URL 恢复；“经过”按请求去重；`relation`/`attempts_here`/`attempts_total` 正确；轨迹区不展示聚合计数；Token/费用/延迟聚合仍只含终态命中调用。

### VER-TRACE-008

- Method: 实时路由/拒绝组件测试与帧预算测试；构造成功重试、旧 core 重算候选、拒绝聚合行与 100 条决策。
- covers: `REQ-TRACE-008`
- Pass condition: 记录快照优先且重算有标注；成功重试的 `retry_reason` 非空且指向触发失败；拒绝区显示聚合与样本；列表帧不超过 256 KiB。

### VER-TRACE-009

- Method: 功能开关、core 能力与 API 测试覆盖默认启用、关闭、重新启用、未声明能力的 core。
- covers: `REQ-TRACE-009`
- Pass condition: 默认启用；关闭后 core 停止新事实且轨迹专用读面不可用；通用请求详情仍可用且轨迹字段为空；重新启用恢复历史；未声明 core 不受影响；控件存在性不变。

### VER-TRACE-010

- Method: 迁移、摄入幂等、保留期与查询计划测试；构造重复批次、30/7 天过期行与上游口径查询。
- covers: `REQ-TRACE-010`
- Pass condition: 重复批次不产生重复行；保留期删除无孤儿；上游口径使用索引且不扫 JSONB；超过阈值时分区/drop 方案可执行。

### VER-TRACE-011

- Method: 跨版本摄入测试、能力协商测试、迁移检查与文档/OpenAPI/demo 同步检查。
- covers: `REQ-TRACE-011`
- Pass condition: 旧 core 事件被接受且事实为空；未声明能力的 core 继续服务；迁移不回填；文档与 demo 覆盖新字段/端点。

### VER-TRACE-012

- Method: 可访问性与来源标记测试覆盖 recorded/recomputed/missing 三态、键盘路径、表格替代与减少动效。
- covers: `REQ-TRACE-012`
- Pass condition: 三态在文字与图标上可区分；键盘可操作；有表格替代；减少动效下无动画。

## Related ADRs

- [`../../adr/0003-core-config-and-usage-boundary.md`](../../adr/0003-core-config-and-usage-boundary.md)
- [`../../adr/0004-postgres-facts-prometheus-metrics.md`](../../adr/0004-postgres-facts-prometheus-metrics.md)
- [`../../adr/0021-feature-switches-are-product-capabilities.md`](../../adr/0021-feature-switches-are-product-capabilities.md)
- [`../../adr/0024-latency-field-scope.md`](../../adr/0024-latency-field-scope.md)
- [`../../adr/0033-feature-lifecycle-and-typed-controls.md`](../../adr/0033-feature-lifecycle-and-typed-controls.md)

## Visual Evidence

- ![会话路由轨迹显示未尝试候选的上游名称](./assets/route-trace-candidate-names.png)

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
- `./contracts/events.md`
- `./contracts/http-apis.md`
- `./contracts/db.md`
