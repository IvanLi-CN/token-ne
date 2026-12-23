# 实时管理界面

> 本文件是主题的长期需求契约。实现覆盖、交付进度写在 `IMPLEMENTATION.md`；生命周期与变更背景写在 `HISTORY.md`。

## Context and Scope

- Context: 控制面已有个请求终态落库的用量事实，但总览与统计都以 60 秒轮询读取聚合结果，且核心只暴露 `inflight` 计数。owner 需要一套 cvm 级完整的实时界面：看见正在发生的请求、当前消费速率、模型与上游表现、工作集、错误原因和系统新鲜度，并以 SSE 保证浏览器侧时效；同时需要用统一的时间窗口查看会话、上游与模型在原始保留期内的统计。
- In scope: 实时工作区（总览、会话、记录、分析、运行态与上游的实时面板）；单一认证 SSE 通道；core 在途请求活跃快照；控制面 500ms 差量聚合；可选 `prompt_cache_key` 元数据；Dashboard + Live 的全部可迁移能力（KPI、趋势、在途时间线、热图、模型性能、工作集、实时记录、错误原因、路由尝试、出站代理运行态、数据新鲜度）；时间窗口选择器（`5m/1h/24h/48h/1w/All`）与用量 rollup 的实时统计读面；断线恢复、陈旧与离线状态；限流与容量边界；demo 与测试证据。
- Out of scope: 请求/响应正文留证与正文面板、Prompt 内容检索、会话回放、可搜索的会话历史页与无锚点的跨会话列表（持久会话列表与检索由 [`../conversation-persistence/SPEC.md`](../conversation-persistence/SPEC.md) 拥有）、账号池管理、Xray 节点管理、cvm 专有的账号池与代理解析实体页、分析页与请求记录的历史检索与长期分析（本主题只消费用量 rollup 提供的小时聚合）、告警与通知、多租户与 RBAC、PWA 与移动端原生安装。
- Out of scope（续）: cvm 的开发者性能诊断浮层、账号池分组/配额/健康评分、PWA 离线壳；这些不属于 token-ne 的产品能力。

## Terms and Interfaces

- `Live view`（实时视图）：**Live workspace** 中的一个实时页面或实时范围；不再是一个独立的 `/live` 单页或二级视图容器。
- `In-flight request`（在途请求）：已进入 **Core**、尚未到达终态的下游请求；注册发生在认证与路由之后，本地拒绝不属于在途请求。
- `Active snapshot`（活跃快照）：某个 **Core** 当前在途请求的有界只读列表；属于瞬时观测，不持久化。
- `Live records`（实时记录）：**Records** 页的实时模式，默认展示在途请求与最近 5 分钟终态记录；与 `Request log` 共用列语义，但不做历史区间分析。
- `Terminal record`（终态记录）：已落库的终态用量行；在 `Live records` 中作为非在途行出现，既可能是网关事件，也可能是导入用量桶。
- `Terminal-only mode`（仅终态模式）：`Live records` 只显示终态记录并隐藏在途请求的状态；由任一仅终态筛选条件（结果分类或 HTTP 状态）隐式触发，没有独立开关。
- `Paused live records`（暂停实时记录）：`Live records` 的视图状态，冻结行集合但不冻结已有行的状态更新；仅因视图筛选不可见的行不标记“状态未知”。
- `Working set`（工作集）：在途请求与最近 5 分钟完成事件的集合；会话页列表成员仍只来自工作集，上游详情页的对话/模型列表成员由所选 **Live statistics window** 内有落地调用的会话/模型并合并工作集内仍绑定该上游的会话组成。
- `Live conversation`（实时会话）：共享同一 `(downstream_key_id, prompt_cache_key)` 的请求聚合；列表成员来自 **Working set**，统计范围由 **Live statistics window** 决定；不是持久化会话实体。
- `Live statistics window`（实时统计窗口）：**Live window selector** 选中的时间范围（`5m/1h/24h/48h/1w/All`）；只决定统计读数、终态调用记录范围以及上游详情成员中的所选窗口部分，不改变在途、5m 准实时读数或 **Working set** 成员。
- `Live window selector`（实时窗口选择器）：选择 **Live statistics window** 的控件；**Live workspace** 使用一个全局选择器，会话详情、上游 live 卡片与上游详情各有独立选择器。
- `Live call list`（调用记录）：会话/上游卡片与详情 scoped 尾部按调用开始时间倒序合并的 **In-flight request** 与 **Terminal record** 列表；在途行不占终态条数上限，不做在途优先。
- `Pending terminal`（等待终态）：**In-flight request** 从 **Active snapshot** 消失但 **Terminal record** 尚未到达时的短暂状态；保留最后已知阶段，随后才变为 **Unknown state**。
- `Unknown state`（状态未知）：在途记录消失且宽限内没有终态记录时的状态；不是活跃请求，不计入在途数。
- `Usage rollup`（用量汇总）：按小时聚合的用量事实，完整小时始终用于长期统计，并在原始保留期外保留历史；定义见 [`../usage-rollup/SPEC.md`](../usage-rollup/SPEC.md)。
- `Affinity summary`（亲和摘要）：**Live conversation** 每个模型的 **Effective affinity target**、绑定来源与 **Affinity switch** 瞬态；只来自 5 分钟工作集快照与当前绑定快照，不包含历史会话。
- `Effective affinity target`（有效亲和目标）：该会话模型绑定优先的展示目标；精确桶优先，否则 fallback，否则“待分配”。它是展示与亲和统计口径，不是本次尝试的实际上游。
- `Affinity switch`（亲和切换）：自动精确桶的目标与最近一次实际尝试的上游不一致，且 **Affinity source** 为 `temporary_failover`、`fault_failover` 或 `tier_preference` 的瞬态；下一次终态尝试回到精确桶目标（故障接管或档位偏好切换则为新绑定目标）时结束。
- `Data freshness`（数据新鲜度）：事件发生到出现在 **Live workspace** 页面之间的时效；以最后事件时间、摄入延迟和连接状态表达。
- `Live channel`（实时通道）：已认证的单一 SSE 连接，按 topic 下发 snapshot、replay 与 live 更新。
- Interfaces: `GET /api/events`（SSE）、`GET /internal/v1/live`（core 活跃快照）、`usage_events.prompt_cache_key`、`/live/sessions`、`/live/records`、`/live/analytics`、`/live/operations`、`/`（总览实时范围）、`/upstreams?presentation=live`（上游实时展示形式）前端路由（页面归属见 [`../navigation-ia/SPEC.md`](../navigation-ia/SPEC.md)）、`/live/conversations/:downstreamKeyId/:encodedPromptCacheKey`、`/upstreams/:id/:tab`、`GET /api/affinity-bindings/{downstream_key_id}/{encodedPromptCacheKey}`（含可选 `window` 与所选窗口 usage 统计）、`GET /api/affinity-bindings/{downstream_key_id}/{encodedPromptCacheKey}/requests`、各 live topic 的 `window` 参数（`5m/1h/24h/48h/1w/all`）、用量 rollup 读面、`live.upstream-detail`（上游详情的对话/模型页与 3×4 批量指标）、`live.conversations` 与 `live.upstreams` 的亲和摘要字段、demo runtime 的 `/api/events` mock。

## Requirements

### REQ-LIVE-001

- 一级导航、页面归属、URL 与合并边界 MUST 遵循 [`../navigation-ia/SPEC.md`](../navigation-ia/SPEC.md)；本规范不再定义 `/live` 单页与 `view` 查询参数。
- 实时工作区 MUST 复用共享 layout 与单一 **Live channel**；切换一级导航 MUST NOT 重建连接或丢失在途快照。
- 总览、会话、记录、分析、运行态与上游的实时面板 MUST 继续满足本规范下述 topic、时效、降级、暂停、插入与可访问性要求。
- Inputs: 一级导航、路由表、共享实时工作区、视口宽度。
- Outputs: 稳定的实时数据行为与可达的实时页面。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-002

- 浏览器 MUST 只通过单一 `GET /api/events` 建立 **Live channel**；请求 MUST 携带 `topics`（base64url 编码的 JSON 数组）与可选 `resume` 游标，MUST 使用当前管理员会话 Cookie 认证。
- 连接 MUST 返回 `text/event-stream`，并在订阅时先发送 snapshot，再发送 replay 与 live；delta 帧 MUST 携带可恢复的 `cursor`。每帧 MUST 至少包含 `type`（`snapshot|replay|live|unavailable`）、`topic`、`cursor` 与 `payload`。
- 服务端 MUST 每 15 秒发送注释心跳；MUST NOT 让反向代理缓冲事件流。
- 单个 topic 失败 MUST 以 `unavailable` 帧表达，MUST NOT 关闭整条连接或让其他 topic 停止更新。
- 事件与快照 MUST NOT 包含请求/响应正文、Authorization、上游密钥或下游 Key 明文。
- Inputs: 已认证会话、topic 列表、resume 游标。
- Outputs: 可解析的 SSE 流与按 topic 独立的错误帧。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-003

- 每个 topic MUST 保留 60 秒、最多 512 条事件、最多 1MB 的内存 replay 环；服务端 MUST 对每个 topic 维护单调游标。
- `resume` 命中 replay 时 MUST 只补发缺口；游标过期、缺口超过 1MB 或解析失败时 MUST 回退为完整 snapshot，MUST NOT 静默丢帧后继续增量。
- 客户端 MUST 以 2s→30s 指数退避重连；连续断线 10 分钟后 MUST 停止自动重连并提供手动重连入口。
- 超过 10 秒没有收到该 topic 的帧 MUST 标记为 stale；超过 2 分钟 MUST 显示 offline 横幅与断线时长。恢复后 MUST 先应用 snapshot，再恢复 live。
- 最后一次成功 snapshot MUST 可带缓存时间展示；MUST 明确标记为“上次快照/离线”，MUST NOT 冒充实时数据。
- offline 横幅 MUST 显示尝试次数、断线原因、订阅 topic、resume 游标、最后消息年龄与当前结果，并提供手动重连与自动重连倒计时。
- Inputs: replay 环、游标、网络状态、心跳。
- Outputs: 可核验的补发、快照回退与 stale/offline 状态。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-004

- 每个 **Core** MUST 维护有界**Active snapshot**，最多 200 条；超出时 MUST 计数溢出并保留最近 200 条，MUST NOT 阻塞请求处理。
- 每条在途记录 MUST 至少含：`request_id`、`instance_id`、`downstream_key_id`、可选 `prompt_cache_key`、`requested_model`、`resolved_model`、`upstream_id`、`upstream_model`、`phase`（`queued|requesting|responding`）、`started_at`、`ttft_ms`、`attempt_count`、请求/响应字节数、`egress_mode`、`egress_proxy_id`、最近错误分类、当前的 `affinity_source`、首次尝试的 `affinity_upstream_id` 与 `affinity_previous_upstream_id`（无亲和时为 `null`）。`affinity_source` 必须在首次尝试失败后更新为 `temporary_failover`，才能让切换态在终态前可见。
- Core MUST 暴露 `GET /internal/v1/live` 返回该快照与溢出计数，使用现有控制面 Token 认证；MUST NOT 写 spool、MUST NOT 持久化。
- 控制面 MUST 每 500ms 拉取每个可达实例，按 `request_id` 差量生成 live 更新；快照中消失且没有终态事件的记录 MUST 标记“状态未知”5 秒后移除。
- 控制面 MUST NOT 读取 spool 文件来补齐在途状态。
- Inputs: core 活跃登记表、控制面轮询、用量终态事件。
- Outputs: 去重后的在途列表、阶段变化与溢出计数。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-005

- 时效 MUST 满足：新请求出现在 **Live view** 的 p95 ≤1 秒；阶段与 TTFT 变化 p95 ≤1 秒；终态记录进入列表的 p95 ≤5 秒。
- 页面 MUST 展示最后事件时间、控制面摄入延迟、core 心跳年龄与当前连接状态；任一指标超出阈值 MUST 显示 stale。
- 无法证明时效时 MUST 显示“未知”，MUST NOT 用本地时钟伪造更新时间。
- Inputs: 请求开始/阶段/终态事件、心跳、摄入延迟。
- Outputs: 可度量的时效读数与 stale 判定。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-006

- Core MUST 从请求中采集可选 `prompt_cache_key`；显式键均无有效值时 MUST 回退请求头 `x-session-id`。使用量事实一并落库；该字段 MUST 只作为元数据，用于 **Live conversation** 聚合与会话亲和键，MUST NOT 携带或推导正文。
- Core MUST 去除首尾空白、把空字符串归一化为 `null`、把超过 256 字符的值截断到 256 字符；同一归一化值用于 **Live conversation** 与 **Affinity key**。控制面 MUST NOT 仅因该字段拒绝整条用量事件，也 MUST NOT 让它参与费用或权限计算。
- **Live conversation** 的键 MUST 为 `(downstream_key_id, prompt_cache_key)`；显式键与 `x-session-id` 均缺失或归一化为空的请求 MUST NOT 进入 `live.conversations` 会话列表，也 MUST NOT 被合并。这些单请求仍通过 `live.active` 与 `live.records` 展示。
- 会话键同时作为持久会话实体的键；持久化、增量计数与历史列表由 [`../conversation-persistence/SPEC.md`](../conversation-persistence/SPEC.md) 拥有，本条只约束本主题工作集视图的键与归一化。
- **Working set** MUST 覆盖在途请求与最近 5 分钟完成事件；本主题的实时视图 MUST NOT 提供可搜索的独立会话历史页或无锚点的跨会话列表（持久会话列表与历史检索由 [`../conversation-persistence/SPEC.md`](../conversation-persistence/SPEC.md) 拥有）。会话/上游详情页的 scoped 调用记录 MUST 只针对单一已寻址实体，且 MUST NOT 成为历史会话检索入口；上游详情的对话/模型列表 MUST 锚定该上游，成员由所选 **Live statistics window** 内有落地调用的会话/模型并合并工作集内仍绑定该上游的会话组成（默认 `24h`），MUST NOT 跨上游汇总。
- 会话聚合 MUST NOT 跨越下游 Key，MUST NOT 把不同 `prompt_cache_key` 合并。
- Inputs: 请求字段、`x-session-id`、用量事件、`downstream_key_id`。
- Outputs: 只包含真实 key 的实时会话卡片；单请求只出现在在途与记录视图。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-007

- KPI MUST 展示所选 **Live statistics window** 的请求数、成功数、失败数、成功率、总 Token、各 token 维度、费用、已知/未知成本计数、平均 TTFT、P50/P95 TTFT、P50/P95 延迟与平均尝试次数；TPM（最近 60 秒）、每分钟花费（最近 60 秒）、在途数、排队数与并行会话数 MUST 保持实时/1m，不受窗口影响。KPI 标题 MUST 显示所选窗口，MUST NOT 固定为“今日”。
- 每个 KPI MUST 提供与前一等长窗口的比较；`All` 无历史基线时 MUST 显示“基线未知”，基线无数据时 MUST 显示占位符，MUST NOT 显示 0% 或伪造增长。
- 未知成本 MUST 显示为“—”并附未知请求计数，MUST NOT 折算为 0；未知延迟或 TTFT 同理。
- 时间范围 MUST 支持 `5m`、`1h`、`24h`、`48h`、`1w`、`All`，由 **Live window selector** 控制，实时工作区默认 `24h`；切换窗口 MUST 同步 KPI 与活动图。长窗口与 `All` MUST 使用用量 rollup 读取，MUST NOT 扫描全部原始事件。
- 1d 序列按部署业务时区切分；滚动窗口相对当前时刻。`live.summary` MUST 返回生效的 IANA `timezone` 与窗口边界，前端 MUST NOT 自行计算日界。热图使用独立固定时间序列，不受业务时区日界影响。
- 费用与 Token KPI MUST 提供构成 tooltip：缓存读、缓存写、文本输入、文本输出、推理、音频与按模型构成；tooltip 的未知值 MUST 与主读数一致。
- Inputs: 用量 rollup 与原始用量聚合、60 秒滚动窗口、基线窗口、**Live window selector**。
- Outputs: 可核对的首屏 KPI 与比较值。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-008

- 活动图 MUST 支持请求量、Token、费用、网络上传/下载五类指标；网络 MUST 以字节速率展示并给出累计字节。
- 活动图时间范围 MUST 跟随 **Live window selector**，并 MUST 按窗口自动分桶：`5m→1m`、`1h→5m`、`24h/48h→1h`、`1w→6h`、`All→1d`；活动图 MUST NOT 再提供独立的 `5m/15m/1h` 粒度控件（在途时间线的 `5m/15m/1h` 缩放不受影响）。
- 请求量指标 MUST 提供在途时间线：按模型或会话分泳道，横轴为时间，显示并发调用数、TTFT 与 `queued|requesting|responding|success|failed|interrupted` 状态；MUST 支持缩短/延长窗口与前后平移；在途时间线属于 5m 准实时视图，不受 **Live window selector** 影响。
- 页面 MUST 提供 24 小时 × 10 分钟与 7 天 × 1 小时两张热图，指标可切换请求量/Token/费用；热图 MUST 使用独立的固定时间序列订阅，不受 **Live window selector** 影响。
- 图表 MUST 提供文字摘要或表格替代；颜色 MUST NOT 是唯一状态来源。
- Inputs: 时间序列 topic、活跃快照、历史终态事件、用量 rollup、**Live window selector**。
- Outputs: 趋势图、在途时间线、热图与可访问的替代读数。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-009

- 实时记录的终态行 MUST 支持 20/50/100 条三档，默认 50；新的终态记录 MUST 追加并显示新增计数；在途行、仅终态筛选与暂停语义由 REQ-LIVE-031 定义。
- 列表 MUST 支持模型、解析后模型、上游、下游 Key、结果分类、HTTP 状态与来源筛选；条件与历史请求记录共享同一 URL 状态（见 `../record-filters/SPEC.md`）；筛选变化 MUST 立即重新订阅或重新查询，MUST NOT 再提供「应用筛选」按钮；来源文本防抖 300ms 并支持回车立即生效。
- 模型、上游、下游 Key、结果分类与 HTTP 状态 MUST 为可搜索的多选下拉，解析后模型 MUST 为可搜索的单选下拉；搜索 MUST 匹配上游名称或记录 ID、Key 名称或记录 ID 或 key 值（模型按模型 ID），并 MUST 提交所选记录的 ID 而不是输入文本；多选同字段为 OR、跨字段为 AND。
- 点击终态行 MUST 打开详情抽屉，显示端点、请求/解析/上游模型、上游、尝试次数、TTFT、总耗时、上游 TTFB、token 维度、费用、结果分类、错误分类/码、状态码改写、字节数与出站方式。
- 详情 MUST NOT 显示请求/响应正文或请求头；MUST 提供跳转到记录页历史模式的入口（`/live/records?mode=history&request=<request_id>`）。
- 实时记录区 MUST 提供终态记录序列的请求量/Token/费用迷你趋势；图表口径 MUST 与活动图一致，样式遵循 `../../../DESIGN.md` 的趋势图几何。
- Inputs: 用量终态事件、活跃快照、请求明细接口、筛选条件。
- Outputs: 可暂停的实时列表与元数据详情。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-010

- **Working set** MUST 以卡片展示：会话键、所选 **Live statistics window** 的请求数（总数/成功/失败；只算终态，`请求数 = 成功 + 失败`；失败数大于 0 时警示）、Token 总量与 **Cache hit rate**（paired 口径，未知显示 `—`）、费用（未知 `—`）、右上角在途数（排除 `unknown`，tooltip 阶段明细）及结果状态图标（tooltip 带成功/失败数）；在途 MUST NOT 计入 Token 或费用。MUST NOT 在主信息行展示下游 Key 与模型列表，下游 Key 与模型明细 MUST 在亲和 popover 与详情页可读。
- 会话卡片的调用记录 MUST 按 REQ-LIVE-033 合并全部匹配在途行与所选窗口内最近 3 条终态行，按调用开始时间倒序；在途行不占终态条数上限，总行数可超过 3；在途行字段与 `等待终态/状态未知` 语义遵循 REQ-LIVE-033。MUST NOT 使用固定“最近调用槽”或给在途行预留/优先位置。
- 每个涉及模型 MUST 有一个亲和 chip；chip 可见文本 MUST 只显示该模型的 **Effective affinity target** 上游名（重复上游名 MUST 允许），**Affinity switch** 瞬态例外：切换中的 chip MUST 显示 `old → new`，`fault_failover` 显示 `绑定失效 → new`，MUST NOT 只显示新目标而隐去切换；chip MUST 按模型名升序排列，可访问描述（`sr-only` + `aria-describedby`）MUST 带模型名，chip MUST NOT 设置原生 `title`。状态优先级：亲和快照为 `null` 时显示“未知”；`affinity` 为空数组时显示“无亲和信息”；无精确桶且无 fallback 时显示“待分配”；`effective_upstream_name` 为 `null`、目标不可路由或已归档时显示“不可用”，MUST NOT 冒充普通上游名。
- 会话卡片元数据区 MUST 支持指针悬浮、点击与键盘激活显示 popover；popover MUST 每模型一行，显示模型名、有效目标与 **Affinity switch**；切换 MUST 显示 `old → new`，MUST NOT 在 popover 内使用 chip；目标不可用 MUST 在 popover 说明“不可用”及实际去向（如有切换）。
- **Affinity switch** MUST 只在自动精确桶的目标与最近一次实际尝试不一致且来源为 `temporary_failover`、`fault_failover` 或 `tier_preference` 时显示；`temporary_failover` MUST 在下一次回到精确桶目标的终态尝试后结束，`tier_preference` MUST 在绑定替换完成或下一次回到新绑定目标的终态尝试后结束，`fault_failover` MUST 在绑定替换完成或下一次回到新绑定目标的终态尝试后结束；前端 MAY 保持最短 3 秒可见以避免闪烁；`fault_failover` MUST 使用“绑定失效 → new”的警示语义，MUST NOT 冒充正常切换；`tier_preference` 使用普通 `old → new` 切换语义；fallback 与 `manual_seed` 是硬约束，MUST NOT 显示切换。
- 整卡点击 MUST 打开会话详情页；卡片内“更多”按钮 MUST 保留为快捷操作入口，至少提供“亲和”和“复制会话键”。`downstream_key_id` 或 `prompt_cache_key` 缺失的会话 MUST NOT 导航、MUST 禁用“亲和”入口，MUST NOT 生成 `/null` 链接。
- 会话卡片 MUST 支持按最近调用、费用、Token、创建时间排序；最近调用按实时最近活动（窗口内 `last_at` 与在途 `started_at` 的较大值），费用与 Token 按所选 **Live statistics window** 统计，创建时间按最早终态；分页 MUST 为 20 条，加载更多上限 100；长列表 MUST 使用虚拟列表，MUST NOT 一次性挂载全部卡片。
- 无会话时 MUST 说明原因；统计尚未就绪时 MUST 显示 pending，MUST NOT 显示空卡片或零值。
- 会话 MUST 只来自 **Working set**；离开窗口后 MUST 从实时视图移除，MUST NOT 保留为历史列表；统计窗口不改变成员范围。
- 本条的「只来自 **Working set**」只约束本主题的实时范围；持久会话列表与历史检索由 [`../conversation-persistence/SPEC.md`](../conversation-persistence/SPEC.md) 拥有，实时视图本身仍只表达工作集。
- Inputs: 活跃快照、最近完成事件、`prompt_cache_key`、当前亲和绑定快照、用量 rollup、**Live window selector**。
- Outputs: 可排序、带每模型亲和 chip 的实时会话卡片。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-011

- 模型性能 MUST 固定统计最近 5 分钟，不受 **Live window selector** 影响；MUST 按解析后模型分组，只统计成功且 token 用量可用的请求；MUST NOT 输出无法解释的零值。
- 每个模型 MUST 显示 TPM、流式占比、平均总耗时、平均 TTFT、墙钟总时长、累计时长与并行度；平均总耗时使用 `avg_response_ms` 字段（其值为 `duration_ms` 的平均值），不表示仅末次尝试首 Token 到终态的响应时间；墙钟为全局活跃时间并集，跨模型重叠时各行之和 MAY 超过全局值，界面 MUST 说明。
- MUST 支持简单/详细两种模式与按指标排序；无样本时 MUST 显示不可用，MUST NOT 伪造性能。
- Inputs: 终态事件、活跃快照、模型分组。
- Outputs: 模型性能表与口径说明。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-012

- 错误面板 MUST 固定统计最近 5 分钟，不受 **Live window selector** 影响；MUST 显示 Top8 错误原因与其他合计，并支持 service/client/abort/all 四种范围。
- 范围 MUST 由 `outcome`、`error_class` 与是否提交前失败推导；MUST NOT 把客户端断开计为服务错误。
- MUST 显示可操作失败率：服务侧失败数除以全部失败数；分母为零时显示“—”。
- MUST 显示尝试次数与状态码改写计数；错误消息 MUST 保持截断，MUST NOT 展示正文。
- Inputs: 终态事件、错误分类、尝试次数。
- Outputs: 可切换范围的错误分布与可操作失败率。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-013

- 路由视图 MUST 按解析后模型展示候选上游、实际选中上游、尝试序号、重试原因、状态码改写与出站方式。
- MUST 提供 `5m/1h/24h/48h/1w/All` 窗口与最多 100 条决策记录；`All` 只覆盖原始保留期内的事件（默认 30 天），不建逐条事件 rollup；记录快照中的候选状态只有可用与协议降级（`protocol_demoted`），被排除的绑定以 `excluded.reason` 在请求详情展示；重算候选仍可显示禁用与代理不可用。
- 路由视图 MUST NOT 引入账号池、权重或健康评分语义；`routing.route_trace` 启用且决策带有记录快照时，候选、排除原因与尝试链 MUST 使用记录事实；`routing.route_trace` 关闭时，轨迹专用读面 MUST 显示已关闭状态，MUST NOT 读取已存轨迹事实；仅当功能启用且决策没有记录快照（旧事件、旧 core）时才 MAY 使用按当前配置重算的候选，重算候选 MUST 按上游 ID 与上游模型 ID 稳定升序展示，并 MUST 标注“重算”，MUST NOT 被宣称成决策时快照。契约见 [`../route-trace/SPEC.md`](../route-trace/SPEC.md)。
- 点击决策 MUST 打开路由决策抽屉；抽屉 MUST 保留候选、尝试与重试上下文，并提供 `/live/records?mode=history&request=<request_id>` 入口。
- Inputs: 活跃快照的尝试状态、终态事件的尝试字段、`downstream_key_id`、`affinity_source`、`affinity_epoch`、`affinity_generation`、`affinity_upstream_id`、已持久化的 `prompt_cache_key`（与亲和键同一归一化值）、解析后模型、当前绑定、上游与代理资格。
- Outputs: 模型/上游泳道时间线与决策记录列表。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-014

- 出站代理运行态 MUST 显示可操作/绑定的出站代理的运行态（`pending|swapping|ready|degraded|disabled`）、有效启用状态、绑定上游数、最近测试结果、最近错误与 5m/1h/24h 直连/代理请求数。
- 出站代理不可用时 MUST 明确显示受影响上游没有候选；MUST NOT 显示为直连或隐藏绑定。
- 面板 MUST NOT 提供 Xray 节点管理、订阅导入或测速操作；管理入口属于 `系统 -> 代理`，上游设置分区只保留绑定选择器与跳转链接。
- 每个展示的出站代理 MUST 提供 5m/1h/24h/7d 直连/代理请求趋势；无数据时 MUST 显示空态，MUST NOT 绘制零值趋势。面板最多展示 200 条，并按 degraded、bound、有效启用、其余 profile 的顺序稳定选择；序列化后 MUST 不超过实时单帧字节预算，超出时丢弃末尾档案并返回 `truncated` 计数。
- Inputs: 出站代理与运行态、用量归属、测试结果。
- Outputs: 可定位退化出站代理的运行态面板。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-015

- 页面 MUST 提供数据新鲜度条：最后事件时间、摄入延迟、spool 未确认事件数/字节/最早未确认时间、各 core 心跳年龄、配置 revision 与在途计数、SSE 连接状态、跳过帧与活跃快照溢出计数。
- 任一实例不可达或字段缺失 MUST 显示“未知”并附年龄，MUST NOT 用旧值冒充当前值。
- 新鲜度条 MUST 链接到 Cores 与记录页历史模式（`/live/records?mode=history`），便于继续排障。
- Inputs: `/api/cores`、spool 摘要、摄入指标、Live channel 状态。
- Outputs: 可解释的数据新鲜度与系统运行态。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-016

- 每个数据区域 MUST 具备加载、空、错误与重试状态；MUST NOT 用整页 spinner 覆盖已可用区域。
- 空态 MUST 说明“当前范围没有请求”或“尚未收到事件”，并提供下一步；MUST NOT 绘制伪造的零值图。
- 部分 topic 不可用 MUST 只影响对应区域，并显示错误摘要与重试；其他区域继续更新。
- 会话失效 MUST 显示登录失效说明；MUST NOT 静默重试到无限。
- Inputs: topic 状态、查询错误、认证状态。
- Outputs: 分区的可恢复状态。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-017

- 控制面 MUST 对 live 更新做合并：活跃快照 250ms、网络速率 1s、终态总量 2s、亲和快照发布窗口 2s；同一 topic 的帧 MUST 有界，单帧载荷 MUST 不超过 256KB。
- core 的用量 spool 上报在空闲时 MUST 以不超过 500ms 的等待重试，或由 spool 追加唤醒，MUST NOT 固定睡眠 2s。
- MUST 限制每条连接的 topic 数与并发连接数；超限 MUST 返回结构化错误或 `unavailable`，MUST NOT 拖垮控制面。
- 每个 topic MUST 记录丢弃/跳过帧计数并在新鲜度条可见；MUST NOT 静默丢弃。
- 记录、会话、时间线与决策列表 MUST 使用硬上限；MUST NOT 返回无界数组。
- Inputs: 合并窗口、连接数、topic 载荷、列表请求。
- Outputs: 有界内存、可观测丢弃与稳定的连接。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-018

- 所有交互 MUST 可键盘完成；焦点 MUST 可见；暂停、重连、排序、筛选与抽屉 MUST 有可读标签。
- 连接状态与新增记录数量 MUST 通过 `aria-live` 播报；阶段变化 MUST NOT 播报；图表 MUST 有文字摘要或表格替代。
- `prefers-reduced-motion: reduce` MUST 停用非必要动画与自动滚动；MUST NOT 依赖 hover 表达状态。
- 状态 MUST 同时使用文字或形状，MUST NOT 只用颜色。
- Inputs: 键盘、读屏、减少动态效果偏好。
- Outputs: 可访问的实时工作区页面与连接反馈。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-019

- **Live channel** MUST 只接受当前管理员会话；MUST NOT 在 URL、查询参数或日志中出现 API Key、上游密钥或会话令牌。
- 事件、快照、缓存与 demo 数据 MUST NOT 包含正文、请求头、凭据或真实上游地址。
- 未认证或会话过期时 MUST 返回 401，前端 MUST 显示登录失效并停止自动重连。
- 实时视图 MUST NOT 改变管理面既有鉴权、审计或 CSRF 边界。
- Inputs: 会话 Cookie、SSE 请求、demo 身份。
- Outputs: 仅授权可见的实时数据。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-020

- Web demo MUST 提供实时工作区场景与预设：默认活跃、无请求、stale、offline、topic 不可用、多会话、core 不可达、代理退化。
- mock MUST 在首次渲染前安装 `/api/events` 拦截，未覆盖的 topic MUST fail-closed，MUST NOT 回退真实网络。
- MUST 覆盖连接/重连、暂停、筛选、空/陈旧/离线、会话展开与抽屉；MUST 产出真实页面快照证据。
- demo 数据 MUST 为合成数据，MUST NOT 含真实凭据、上游、管理员或用量。
- Inputs: demo runtime、场景/预设、URL 状态。
- Outputs: 可审阅的实时工作区证据与稳定的 mock。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-021

- 在途状态、replay 环与 SSE 广播 MUST 只存在于控制面内存；MUST NOT 为实时视图新增实时表或写入 spool。
- 控制面重启后 MUST 从各 core 活跃快照与已落库终态事件重建首屏；重启期间丢失的瞬时状态 MUST 显示为未知，MUST NOT 伪造。
- 本主题 MUST NOT 新增自己的持久化字段（既有 `usage_events.prompt_cache_key` 除外）；MUST NOT 为实时视图新增长期表或写入 spool。本主题 MAY 读取 conversation-affinity 拥有的 `usage_events.affinity_*` 列与亲和相关表，并 MAY 读取 usage-rollup 主题定义的会话/上游/模型小时汇总与直方图；这些汇总只保存聚合用量，不保存瞬时在途状态。
- 持久会话实体与 `live.sessions` 话题由 [`../conversation-persistence/SPEC.md`](../conversation-persistence/SPEC.md) 拥有，不属于本主题；本条约束的是本主题不得为工作集视图新增长期表或写 spool。
- Inputs: 控制面进程、core 快照、数据库、usage rollup。
- Outputs: 无长期实时表、可重建的实时视图与可跨保留期读取的统计汇总。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-022

- 多 core 时，控制面 MUST 合并所有实例的在途记录，按 `request_id` 去重，并保留 `instance_id`。
- 不可达实例 MUST 显示“未知”与其最后心跳年龄；MUST NOT 把其历史在途记录继续计为活跃。
- 在途、排队与并行会话 MUST 分别计数，MUST NOT 把同一请求重复计入多个实例。
- Inputs: 每实例活跃快照、心跳、实例列表。
- Outputs: 去重的全局在途视图与实例维度。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-023

- Core MUST 在 `/internal/v1/meta` 声明实时快照能力与版本；控制面 MUST 只向声明该能力的实例请求 `/internal/v1/live`。
- 未声明能力的旧 core MUST 继续服务既有流量与用量上报；运行态页 MUST 对该实例显示“不支持在途快照”，MUST NOT 阻止升级或改变权重。
- 新 core 的实时快照 MUST NOT 改变配置 revision、spool 语义或终态用量合同。
- Inputs: core 能力声明、滚动升级。
- Outputs: 兼容旧 core 的实时视图与安全升级。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-024

- 本主题 MUST NOT 采集、存储或展示请求/响应正文与请求头；详情抽屉只能展示元数据。
- 正文留证 MUST 作为独立主题与 ADR 处理，MUST NOT 夹带进实时工作区验收。
- `usage_events`、spool、`/api/requests/{id}` 与 SSE MUST 保持正文缺席。
- Inputs: 请求处理路径、用量事件、前端详情。
- Outputs: 无正文的实时排障面与明确边界。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-025

- 上游界面的实时展示形式 MUST 只按上游展示启用状态、出站代理运行态、所选 **Live statistics window** 的累计统计、右上角实时读数与调用记录；会话页 MUST NOT 承载上游视图，`work_set=upstreams` MUST 重定向到 `/upstreams?presentation=live`。已启用绑定模型数、最近 5m/1h 计数、最后错误、最近测试状态/时间与 **Affinity summary**（对话数、模型列表、每模型有效目标）MUST NOT 在实时卡片上显示，由上游详情页承载；`live.upstreams` 仍按下方契约下发这些字段。
- 上游卡片主体累计区 MUST 展示所选窗口的请求数（总数/成功/失败）、Token 总量与 **Cache hit rate**（paired 口径，未知 `—`）、成本（含失败成本，未知 `—`）与固定 5m 的 TTFT 平均/TTFB；右上角 MUST 展示在途总数（排除 `unknown`，tooltip 阶段明细）、tpm 与 $/分；调用记录 MUST 按 REQ-LIVE-033 合并全部匹配在途行与所选窗口内最近 4 条终态行，按调用开始时间倒序，不做在途优先。MUST NOT 在累计区或“最近调用”标题行展示在途阶段计数或重复的成功/失败段；活跃快照溢出时在途计数 MUST 标为部分下界，MUST NOT 静默少算。
- 上游卡片 MAY 使用 `live.upstreams` 的 `usage`/`inflight`/`recent` 与 `live.active`；`usage` 缺失、`recent` 缺失或被帧预算丢弃时 MUST 显示“未知/不可用”，MUST NOT 显示为零或“没有调用”；MUST NOT 引入账号池、分组、配额窗口、健康评分或自动轮换语义。
- `live.upstreams` 的亲和对话数 MUST 在 5 分钟工作集快照内按“至少一个模型的有效目标是该上游”的会话去重计数；同一会话 MAY 同时计入多个上游；fallback 算有效目标；无精确桶且无 fallback 的会话 MUST NOT 计入任何上游；模型列表 MUST 取这些会话涉及模型的去重集合，每模型 MUST 带该模型的有效目标与计入会话数（`affinity_targets`）。
- 点击上游卡片 MUST 打开上游详情页，MUST NOT 再把实时记录就地筛选到该上游；详情页负责对话、模型、记录、路由与设置五个分区。
- 不可用字段 MUST 显示“未知”并附年龄，MUST NOT 显示为零或直连。
- 上游视图 MUST NOT 引入账号池、分组、配额窗口、健康评分或自动轮换字段；MUST 显示手工 **Upstream tier** 与限流冷却剩余时间。
- Inputs: 上游配置、代理运行态、活跃快照、终态事件、测试结果、5 分钟亲和快照、用量 rollup、**Live window selector**。
- Outputs: 可定位的上游状态卡片与上游详情入口。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-026

- 控制面 MUST 在不超过 2s 的发布窗口内生成一份 5 分钟工作集亲和快照，包含每个会话模型的 **Effective affinity target**、绑定来源、绑定代次与 **Affinity switch**；同一发布窗口内所有会话卡片与上游卡片 MUST 读取同一份快照，并携带 `captured_at`。
- 亲和快照 MUST 只覆盖当前 **Working set** 中的会话；MUST NOT 把已离开工作集的会话、历史绑定或历史调用带入卡片计数与模型列表。
- `live.conversations` MUST 携带每模型亲和摘要与 `prompt_cache_key`；`live.upstreams` MUST 携带亲和对话数、模型列表与每模型有效目标；前端 MUST NOT 为每张卡片单独请求亲和接口。只要会话有归一化 `prompt_cache_key` 与下游 Key，就必须提供详情链接。
- 快照 MUST 由同一 hub tick 在全量工作集上计算一次，再做列表分页；上游计数 MUST NOT 依赖会话 topic 的 `limit` 或 `sort`；两个 topic MUST 发布同一 `captured_at`。时间戳不一致时前端 MUST 显示“未知”或对齐后再展示，MUST NOT 混用两次 tick 的数字。
- 绑定变更 MUST 通过现有 observe/invalidate 路径推进快照；快照缺失或控制面不可用时 MUST 显示“未知”，MUST NOT 回退到历史绑定或伪造零值。
- **Affinity switch** MUST 由最近一次终态或在途尝试的 `affinity_source`、`affinity_upstream_id`、`affinity_previous_upstream_id` 与该次尝试实际的 `upstream_id` 推导：`temporary_failover` 的 `from` 为 `affinity_upstream_id`、`to` 为实际上游；`tier_preference` 的 `from` 为本次绑定目标（若仍可读）、`to` 为实际上游；`fault_failover` 的 `from` 为 `affinity_previous_upstream_id`、`to` 为实际上游。旧目标 MUST 来自事件字段或短时切换状态，MUST NOT 依赖已被覆盖的绑定行。
- Inputs: 全量 5 分钟工作集聚合、`conversation_affinity_bindings`/`conversation_affinity_fallbacks` 当前快照、最近终态/在途尝试的 `affinity_source`、`affinity_upstream_id`、`affinity_previous_upstream_id` 与实际上游 `upstream_id`、SSE tick、不超过 2s 的发布窗口。
- Outputs: 同一 tick 内一致的会话/上游亲和摘要。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-027

- 会话详情 MUST 是可由 URL 直接打开的页面，路径 `/live/conversations/:downstreamKeyId/:encodedPromptCacheKey`；`encodedPromptCacheKey` 是归一化原始值的**双层** URL 编码：React Router 匹配前会解一层并把残留的 `%2F` 还原为 `/`，因此页面再解一层，含字面 `%F` 转义的键才不会被解析成另一个会话。URL 含原始 key 是本方案接受的取舍，因此详情页 MUST 禁止向外发送 Referer（`Referrer-Policy: no-referrer` 或等价策略），访问日志 MUST 脱敏。归一化键为 `.` 或 `..` 时 WHATWG URL 会折叠该段，页面 MUST 不生成该会话的链接并显示不可深链状态。
- 会话详情 MUST 提供独立 **Live window selector**，默认 `All`；统计块（所选窗口的请求/成功/失败、Token 总量与 **Cache hit rate**、成本、首末调用、模型集合）MUST 跟随所选窗口，并通过用量 rollup 读取；其 URL 参数为 `conv_window`，不读写实时工作区的 `window`。
- 详情页 MUST 展示该 **Affinity key** 的 fallback（目标、来源、更新时间）、每个模型精确桶（目标、来源、generation、`last_used_at`）、**Binding epoch**、当前 **Effective affinity target** 与 **Affinity switch**；无 epoch 行或未绑定时 MUST 显示“待分配”，MUST NOT 当作无效链接。
- 详情页 MUST 提供 scoped 调用记录历史部分，时间倒序；首屏 50 条，游标加载更早；排序 MUST 为 `occurred_at DESC, event_id DESC`，游标 MUST 编码两者；历史查询 MUST 直接按 URL 中的 `(downstream_key_id, prompt_cache_key)` 过滤，不经过任何映射。
- 实时尾部 MUST 由页面订阅 `live.records`（带 `filters.downstream_key` 缩减后用自身 URL 里的 `prompt_cache_key` 本地匹配）并合并 `live.active` 的匹配在途行；按 REQ-LIVE-033 排序与去重，在途行不占终态上限；100 条终态上限截断时 MUST 显示“可能不完整”，MUST NOT 声称完整。
- 详情页 MUST 保留绑定、清除 fallback 与完整 reset 操作，并且 MUST 能在直接打开含编码原始 key 的 URL 时完成；写操作直接使用 `/api/affinity-bindings/{downstream_key_id}/{encodedPromptCacheKey}` 系列接口，其中 `encodedPromptCacheKey` 是归一化原始值的**一次** URL 编码（管理 API 路径段只解一层，与页面的双层编码不同）。`routing.conversation_affinity` 关闭时 MUST 只读并禁用写操作，与服务端 `403 feature_disabled` 一致。
- 详情页头部 MUST 标注该会话是否仍在 **Working set**；离开工作集后 MUST NOT 继续展示实时卡片统计（5m 工作集统计），但 MUST 继续展示所选 **Live statistics window** 的统计（通过用量 rollup），MUST NOT 隐藏统计；离开工作集后的历史调用视图由 [`../conversation-persistence/SPEC.md`](../conversation-persistence/SPEC.md) 的持久会话详情提供，MAY 按本条的记录视图读取历史调用。
- 持久会话详情（含离开工作集后的历史视角）由 [`../conversation-persistence/SPEC.md`](../conversation-persistence/SPEC.md) 拥有；本条约束的是实时详情页的实时统计、所选窗口统计与 URL 原始键保护。
- Inputs: 含编码原始 key 的路由、亲和详情 API、用量记录查询、SSE 终态事件、`live.active`、用量 rollup、**Live window selector**。
- Outputs: 可深链、可刷新、可后退恢复的会话详情页。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-028

- 上游详情 MUST 是可由 URL 直接打开的页面，路径 `/upstreams/:id/:tab`，并 MUST 支持“对话 / 模型 / 记录 / 路由 / 设置”五个 URL 可寻址的分区；裸 `/upstreams/:id` MUST 重定向到 `conversations`，旧 `/live/upstreams/:id?section=` MUST 重定向到对应分区，设置分区与旧 `/upstreams/:id/edit` 的重定向由 [`../navigation-ia/SPEC.md`](../navigation-ia/SPEC.md) 约束。
- 对话与模型列表 MUST 锚定该上游，成员由所选 **Live statistics window** 内有落地调用的会话/模型并合并工作集内仍绑定该上游的会话组成（默认 `24h`），来自用量 rollup 与原始事件；对话列表 MUST 一行一个会话并在模型列展示该会话涉及模型；模型列表 MUST 一行一个模型；两者 MUST 使用虚拟列表，并各自独立游标分页（topic 参数 `section=conversations|models`，`limit` 20/50/100）。
- 对话行的模型列 MUST 合并工作集快照与所选窗口内该会话落地到该上游的模型，不得只取其中一侧；`downstream_key_id` 可空（仅 prompt-key 的会话在原始保留期内可进入列表，因无亲和键不提供详情链接），原始事件分支不得丢弃这类会话。
- 上游详情 MUST 提供独立 **Live window selector**，默认 `24h`；切换窗口 MUST 更新表格成员、行统计与指标矩阵的“所选窗口”列。
- 对话/模型行的聚合与指标 MUST 只统计实际落到该上游的调用（`usage_events.upstream_id = :id`），MUST NOT 统计该会话切换到其他上游的调用；绑定到该上游但本窗口没有实际调用的会话 MAY 出现，指标 MUST 显示 0 或“—”，MUST NOT 伪造用量。`touched_requests` 是只读请求计数，可包含在本上游尝试后转出的请求；它 MUST NOT 计入 `requests`、Token、费用或延迟聚合，MUST NOT 改变落地口径。
- 对话/模型行 MUST 展示所选窗口的请求数（对话行含成功/失败）、Token 总量与 **Cache hit rate**（paired 口径，未知 `—`）、成本与最近调用；对话行 MAY 展示所选窗口首末调用。
- 每个对话/模型 MUST 展示固定 5m 列与所选窗口列的平均值/P95（TTFT、上游 TTFB、总耗时）；`m5`/`5m` 指标读取原始事件；所选窗口由早于 `RollupCutoff` 的小时用量 rollup 直方图与保留分界后的原始行合并计算（起点早于分界时从起点所在小时开始），`All` 也精确；指标矩阵 MUST 保留固定 5m 列，原 `today` 列改为“所选窗口”列；选 `5m` 时只显示一列。
- 指标布局 MUST 主次分明：总耗时为主，TTFT 次之，上游 TTFB 为辅；MUST NOT 用同权重的大数字堆叠。
- 记录区 MUST 提供该上游的 scoped 历史 + 实时尾部记录，时间倒序，首屏 50 条，游标加载更早；实时尾部 MUST 合并 `live.active` 的在途行并按 REQ-LIVE-033 排序，在途行不占终态上限；MUST 复用实时记录的列表行与详情抽屉。
- 当 `routing.route_trace` 启用时，上游详情 MUST 提供独立的“路由轨迹”区，支持“终态在此 / 经过此上游”两个 URL 可寻址口径；经过口径按请求去重并带 `attempts_here`/`attempts_total`/`relation`；路由轨迹区与记录区的历史部分 MUST 保持终态口径，实时尾部按 REQ-LIVE-033 合并在途行；对话/模型聚合仍只统计实际落到该上游的调用。契约见 [`../route-trace/SPEC.md`](../route-trace/SPEC.md)。
- 每个对话/模型的指标 MUST 经 `live.upstream-detail` 批量返回，MUST NOT 按行触发单独查询；该上游的记录查询 MUST 有 `(upstream_id, occurred_at DESC, event_id DESC)` 或等价索引支撑，MUST NOT 复用会话键索引作为替代。
- Inputs: 用量 rollup、`live.upstream-detail` 批量指标、`usage_events` 聚合、上游记录查询、SSE 终态事件、`live.active`、**Live window selector**。
- Outputs: 可深链的上游详情页与可对账的对话/模型/记录视图。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-029

- 所有可从 Live 页面打开的可分享界面 MUST 由 URL 唯一指定：会话详情、上游详情、记录详情、亲和操作弹窗、筛选与排序；刷新、前进/后退与直接粘贴 URL MUST 恢复同一界面。
- 详情页 MUST 使用路径路由；记录详情与亲和操作 MAY 使用嵌套路由或查询参数；MUST NOT 只存在于组件本地状态。
- “更多”菜单的“亲和”快捷操作 MUST 导航到可寻址的亲和界面，MUST NOT 打开不可深链的临时弹窗。
- 无效或已不存在的会话键/上游 ID MUST 显示明确的不可用状态，MUST NOT 静默回退到列表或伪造数据。
- Inputs: 前端路由、查询参数、管理 API。
- Outputs: 可深链、可恢复的 Live 交互状态。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-030

- 实时记录表 MUST 随页面自然撑高，MUST NOT 使用内部纵向滚动容器；所有可能超过 50 行的 Live 列表（含实时记录表）MUST 使用虚拟列表或窗口化渲染，MUST NOT 一次性挂载全部行；实时记录表的行数受 20/50/100 与在途 100 条上限约束，窗口化 MUST 基于页面滚动并保持整表总高度等于全部行。
- 虚拟列表 MUST 保持键盘可达、可见焦点、`aria` 行语义与滚动锚点；实时插入头部时 MUST NOT 把正在阅读的用户拉回顶部。
- 行高变化 MUST 可测量或使用稳定估算；MUST NOT 因虚拟化截断 tooltip、展开行或详情入口。
- Inputs: 列表数据、视口尺寸、实时插入。
- Outputs: 有界 DOM 的长列表与稳定的滚动/焦点行为。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-031

- 实时记录 MUST 在同一张表中展示**在途请求**与**终态记录**，并按**收到请求时间**倒序合并排序：在途行使用 `started_at`，终态行使用 `occurred_at - duration_ms`（`duration_ms` 缺失或为 0 时回退 `occurred_at`）；时间列 MUST 显示该收到时间。在途行与终态行 MUST 按 `request_id` 去重，终态记录优先。
- 在途请求 MUST 只来自通过认证与路由、进入转发的请求；401/429/404 等本地拒绝 MUST NOT 出现在实时记录，它们也不产生终态用量事件。
- 实时记录 MUST NOT 提供独立的「仅终态」开关或 `terminal_only` 查询参数；只显示终态行 MUST 只由仅终态筛选条件隐式触发（结果分类或 HTTP 状态只匹配终态记录，设置后立即隐藏全部在途行）。概览的实时记录预览 MUST 保持只显示终态行；会话详情与上游详情的 scoped 记录 MUST 按 REQ-LIVE-033 合并 `live.active` 在途行与终态行。
- 在途行 MUST 显示收到时间（`started_at`）、阶段（`排队中|请求上游|响应中|等待终态|状态未知`）、尝试次数、已知 TTFT、实时已耗时、`gateway` 来源与下游 Key 名称/ID；Token 与费用 MUST 显示 `—`；MUST NOT 显示请求或响应正文。
- 筛选 MUST 同时作用于在途行与终态行：模型、解析后模型、上游、下游 Key 与来源按在途行字段匹配；结果分类与 HTTP 状态 MUST 只匹配终态记录，任一存在时 MUST 隐藏在途行并在界面上说明，清空后 MUST 恢复在途行。
- 20/50/100 MUST 只限制终态行；在途行 MUST 最多显示 100 条最新记录，并显示在途总数（含 hub `overflow`）与未显示数；在途与终态总计 MUST 有界；实时记录表 MUST 随页面自然撑高，MUST NOT 使用内部纵向滚动容器。某条在途行对应的终态记录因终态上限不可见时，该在途行在 5s 宽限后移出列表；暂停期间不按此规则移除，恢复后重新按上限裁剪；MUST NOT 额外补取。
- 暂停 MUST 冻结行集合但 MUST NOT 冻结已有行的状态更新：暂停后 MUST NOT 出现新行；已有在途行 MUST 继续更新阶段与已耗时，终态到达时 MUST 原地更新为终态行；消失且无终态的行 MUST 先显示**等待终态**，随后显示**状态未知**并保留到恢复。暂停期间设置任一仅终态筛选条件（结果分类或 HTTP 状态） MUST 立即隐藏冻结的在途行，MUST NOT 把仅因筛选不可见的行标成“状态未知”；清除筛选后，仍在冻结集合中的行恢复显示。暂停计数 MUST 按唯一 `request_id`（导入桶按 `event_id`）计 1，冻结行的状态更新 MUST NOT 计数。恢复后 MUST 回到实时合并列表。
- 点击在途行 MUST 打开轻量在途抽屉，显示请求 ID、实例、下游 Key、模型、上游、阶段、开始/已耗时、TTFT、尝试次数、请求/响应字节、出站方式与错误分类；抽屉 MUST 随活跃快照更新；hub 标记 `unknown` 时 MUST 在前 1s 显示**等待终态**并保留最后阶段，之后显示**状态未知**，已耗时为 `—`；终态后已耗时 MUST 使用终态记录的 `duration_ms`，MUST NOT 继续按活跃快照增长，并 MUST 提供跳转到共享请求详情；终态交接后关闭抽屉 MUST 将焦点恢复到当前行或记录区。抽屉 MUST NOT 显示正文或请求头。
- `aria-live` 对新行 MUST 只播报数量，MUST NOT 播报阶段变化；新增身份 MUST 从未过滤的活跃与终态集合计算，视图筛选导致行重新出现 MUST NOT 计为新增；连接状态仍按 REQ-LIVE-018 播报；迷你趋势 MUST 继续只统计终态记录。
- 本需求 MUST NOT 新增服务端 topic 或持久化字段；Web MUST 组合 `live.active` 与 `live.records`；筛选参数扩展见 `../record-filters/SPEC.md`。
- Inputs: 活跃快照、用量终态事件、筛选条件（含结果分类与 HTTP 状态）。
- Outputs: 默认含在途行的实时记录列表、仅终态筛选触发的仅终态视图、在途抽屉与稳定的暂停语义。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-032

- 实时记录的新行 MUST 以有界节拍逐条插入：同一批到达的多条新行 MUST NOT 在同一帧全部出现；首行 MAY 立即进入，后续行 MUST 按稳定间隔放行。积压 MUST 有上限；超过上限或最旧待放行行等待超过约 1 秒时 MUST 一次性补齐，MUST NOT 让可见列表无限滞后于数据。
- 插入 MUST 使用先快后慢的入场动效，并推动其下已显示的行同步下移；动效 MUST 只改变 `transform`/`opacity`，MUST NOT 改变行高或虚拟列表的估算高度。`prefers-reduced-motion` 下 MUST NOT 播放动效。
- 在途行变为终态行时 MUST 原地更新同一行：保持行 key、位置与 DOM，只更新字段，MUST NOT 保留旧行占位后替换，MUST NOT 播放入场动效；终态到达后 MUST NOT 因 received time 毫秒差跳位。已显示的在途行以原 `started_at` 位置为准，新进入列表的行仍按 REQ-LIVE-033 的调用开始时间排序。
- 首次快照、筛选、条数、暂停恢复与重连快照 MUST 立即采纳当前行集合，MUST NOT 逐条播放插入动效。暂停 MUST 冻结已放行行集合与待放行队列；恢复后 MUST 回到实时流。
- 已显示行中身份未变的阶段、已耗时与终态字段 MUST 立即更新；在途转终态 MUST 按上一段原地更新，插入阻尼只作用于新行；插入阻尼 MUST NOT 改变新增计数、`aria-live` 播报、在途总数或暂停计数语义。
- 实时记录的列宽 MUST 保持稳定：新行导致的内容变宽 MAY 立即生效，变窄 MUST 延迟约 1.5 秒后再以短过渡完成；MUST NOT 因每帧新行重新分配全部列宽。在途/终态内容差异大的列 MUST 有宽度下限；列宽总和超出容器时 MAY 横向滚动，MUST NOT 通过压缩列宽裁切内容。
- Live view 的计时字段 MUST 共用同一个约 500ms 的渲染节拍：已耗时、年龄、倒计时与窗口读数 MUST 在该节拍上一起更新；SSE 帧到达 MUST NOT 单独推进 `now`。节拍 MUST 对齐墙钟边界并自校正；stale/offline 阈值不变。
- 本需求 MUST NOT 新增服务端 topic、持久化字段或 wire 契约变更。
- Inputs: 合并后的在途与终态行、筛选/暂停状态、`prefers-reduced-motion`、墙钟。
- Outputs: 有界、稳定、可被 reduced-motion 关闭的插入动效与统一计时节拍。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-033

- 会话卡片、上游卡片、会话详情与上游详情的调用记录 MUST 使用同一合并规则：数据源为 `live.active` 与终态记录（会话/上游卡片取所选 **Live statistics window** 内最近 3/4 条终态；会话详情与上游详情的 scoped 尾部按 REQ-LIVE-027/028 取历史首屏 50 条终态与实时尾部 100 条终态上限）；同一 `request_id` 去重，终态优先。
- 在途行 MUST 全部纳入，MUST NOT 占用终态条数上限，总行数 MAY 超过 3/4/50/100；在途数量受活跃快照 200 条与 hub 溢出上限约束，列表 MUST 使用有界渲染/虚拟化，MUST NOT 无限挂载。
- 排序 MUST 只按调用开始时间倒序：在途行使用 `started_at`，终态行使用 `occurred_at - duration_ms`（`duration_ms` 缺失或为 0 时回退 `occurred_at`）；MUST NOT 做在途优先、置顶、预留槽或按收到时间优先；时间相同 MUST 按稳定 identity 排序。
- 在途行 MUST 显示阶段（排队中|请求上游|响应中|等待终态|状态未知）、实时已耗时、模型、下游 Key（会话）或上游（上游）、请求 ID、已知 TTFT 与尝试次数；Token 与费用 MUST 显示 `—`。`unknown:true` 的前 1s MUST 显示等待终态并保留最后阶段，随后显示状态未知；`unknown` 不计入在途数。
- 尚未分配 `upstream_id` 的排队请求 MUST NOT 归属任何上游卡片，路由确定后出现；无 `prompt_cache_key` 的请求 MUST NOT 进入会话卡片或会话详情尾部。
- Inputs: `live.active`、终态记录、**Live statistics window**、`request_id`。
- Outputs: 按调用开始时间倒序、始终包含在途行的调用记录。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-034

- **Live window selector** MUST 提供 `5m`、`1h`、`24h`、`48h`、`1w`、`All` 六个窗口；**Live workspace** MUST 使用一个全局选择器，默认 `24h`，接管 KPI、活动、会话卡片、路由与拒绝；会话详情 MUST 有独立选择器默认 `All`；上游 live 卡片页与上游详情 MUST 各有独立选择器默认 `24h`。
- 选择器 MUST 只调整对应界面的统计窗口、终态调用记录范围与上游详情成员中的所选窗口部分；在途行、5m 准实时读数（tpm、$/分、TTFT/TTFB 5m 平均、在途数）、**Working set** 成员、亲和摘要、模型性能、错误面板、24h/7d 热图、实时记录、出站代理/核心/新鲜度当前态 MUST 不受选择器影响。
- KPI MUST 显示所选窗口的统计与前一等长窗口对比；`All` 无基线时 MUST 显示“基线未知”；KPI 标题 MUST 显示所选窗口而非固定“今日”；TPM、$/分、在途/排队/并行会话 MUST 保持实时/1m。
- 活动图 MUST 跟随所选窗口并自动分桶（`5m→1m`、`1h→5m`、`24h/48h→1h`、`1w→6h`、`All→1d`）；MUST 移除活动图原 `5m/15m/1h` 粒度控件，在途时间线的 `5m/15m/1h` 缩放保留；热图 MUST 使用独立固定时间序列。
- 路由与拒绝 MUST 跟随所选窗口；`All` 只覆盖原始保留期（路由事件默认 30 天、拒绝记录默认 7 天），MUST NOT 为逐条事件新建 rollup。
- 上游详情 MUST 保留固定 `5m` 指标列，原 `today` 列改为“所选窗口”列；选 `5m` 时只显示一列；会话详情与上游卡片的统计、上游详情表格的行统计与所选窗口成员 MUST 跟随各自选择器，会话页 **Working set** 成员保持不变。
- 选择器状态 MUST 写入 URL，刷新/前进/后退 MUST 恢复；窗口值 MUST 在对应接口与 topic 参数中显式传递，MUST NOT 由前端自行按当前时刻切分统计。
- Inputs: URL 状态、**Live window selector**、用量 rollup 与原始用量、路由/拒绝数据。
- Outputs: 各界面一致的窗口化统计与固定的准实时读数。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-LIVE-035

- 会话、上游与模型的统计 MUST 由 usage-rollup 主题定义的 gateway 小时汇总读取：早于 `RollupCutoff` 的小时读汇总（窗口起点早于分界时从起点所在小时开始），保留分界及之后的小时与 `5m` 读原始事件，`All` 读全部保留汇总加保留分界后的原始事件；脏小时由回填重算；保留期 MUST 跟随 `USAGE_ROLLUP_RETENTION_DAYS`（默认永久）。
- 汇总 MUST 包含会话（`(downstream_key_id, prompt_cache_key, upstream_id)`，`upstream_id` 可空）、上游与模型（`(upstream_id, model)`）三个维度，保存请求/成功/失败、Token 与 paired 计数、成本、首末时间与 duration/TTFT/TTFB 固定对数桶直方图；百分位 MUST 按最近秩从合并直方图计算，`All` 延迟 MUST 精确到桶上界。
- 会话卡片、会话详情、上游卡片、上游详情表格与指标矩阵 MUST 读取这些汇总；KPI 与活动 MUST 使用既有 `usage_rollup_hourly` 与全局延迟直方图；5m 读数 MUST 继续读原始事件。
- 导入历史 MUST 不进入 gateway 汇总；会话汇总 MUST 不包含无 `prompt_cache_key` 的请求；逐条终态调用 MUST 仍来自原始 `usage_events`，超过原始保留期后无法逐条显示。
- 汇总表 MUST 不属于实时视图持久化：在途状态 MUST 仍只存在控制面内存；REQ-LIVE-021 的实时持久化限制 MUST 按此例外解释。
- Inputs: `usage_events`、用量 rollup、**Live statistics window**。
- Outputs: 跨原始保留期的会话/上游/模型统计与延迟分位数。
- covers: `../../prd.md#fr-28-实时管理界面`

## Verification

### VER-LIVE-001

- Method: 导航与路由测试由 [`../navigation-ia/SPEC.md`](../navigation-ia/SPEC.md) 的 VER-NAV-001 覆盖；本节验证共享实时工作区在跨一级导航切换时保持单一 SSE 连接与在途快照。
- covers: `REQ-LIVE-001`
- Pass condition: 连接计数不增加、在途行不丢失、返回页面后筛选/滚动可恢复。

### VER-LIVE-002

- Method: 认证 SSE 集成测试，订阅两个 topic，注入一个失败 topic，断言 snapshot→replay→live 顺序、心跳、独立 `unavailable` 与 `text/event-stream`。
- covers: `REQ-LIVE-002`
- Pass condition: 单连接多 topic 正常，失败 topic 不影响其他 topic。

### VER-LIVE-003

- Method: 断开后按 cursor 重连；制造 replay 缺口与超过 10 秒无帧；推进到 2 分钟。
- covers: `REQ-LIVE-003`
- Pass condition: 缺口回 snapshot、退避符合 2s→30s、stale/offline 横幅出现且缓存快照带时间。

### VER-LIVE-004

- Method: core 快照契约测试，装入 201 条在途记录并模拟实例重启；控制面记录差量与未知超时。
- covers: `REQ-LIVE-004`
- Pass condition: 上限 200、溢出计数递增、消失记录 5 秒后移除、无 spool 读写。

### VER-LIVE-005

- Method: 注入请求开始/阶段/终态时间戳，测量浏览器渲染时刻；断开摄入延迟指标。
- covers: `REQ-LIVE-005`
- Pass condition: p95 满足 1s/1s/5s；不可测时显示未知而非旧时间。

### VER-LIVE-006

- Method: 发送带/不带 `prompt_cache_key` 的并发请求，覆盖同一 Key 的不同下游 Key；切换上游详情窗口，断言对话/模型列表成员随所选窗口锚定该上游。
- covers: `REQ-LIVE-006`
- Pass condition: 同键同 Key 聚合、跨 Key 不聚合、空串归一化为 null、超长截断、无键请求不进入会话列表且只在在途/记录出现；上游详情成员按窗口锚定上游且不跨上游汇总；正文缺席且事件不因该字段被拒绝。

### VER-LIVE-007

- Method: 固定夹具核对 KPI 与聚合端点逐项相等；覆盖 `5m/1h/24h/48h/1w/All` 窗口与前一等长窗口对比，构造 `All` 无基线、未知成本、无 TTFT 样本；断言长窗口/`All` 使用用量 rollup 且不扫描全部原始事件。
- covers: `REQ-LIVE-007`
- Pass condition: 各窗口数值一致，`All` 无基线显示“基线未知”，未知显示“—”，基线缺失不显示 0%；切换窗口同步 KPI 与活动图；TPM、$/分与在途数保持实时/1m。

### VER-LIVE-008

- Method: 切换五类活动指标、切换全局窗口核对自动分桶与 KPI 同步、拖动在途时间线窗口、切换两张热图指标并断言热图不受全局选择器影响，读取图表替代表格。
- covers: `REQ-LIVE-008`
- Pass condition: 每个指标有可读图形与文字替代，状态不只靠颜色；活动桶符合窗口映射，活动图原粒度控件移除；热图与在途时间线保持固定准实时语义。

### VER-LIVE-009

- Method: 20/50/100 三档订阅、暂停期间产生新事件、恢复后计数、筛选与详情抽屉。
- covers: `REQ-LIVE-009`
- Pass condition: 档位生效、暂停不丢计数、筛选立即重订阅；模型/上游按选项选择并按记录 ID 提交，下游 Key 在面板内按 key 值搜索，解析后模型复用同一组件与选项；关闭后重开回到完整列表由共享组件与设置页测试覆盖；详情无正文。

### VER-LIVE-010

- Method: 构造多会话工作集，验证所选窗口统计（请求总数/成功/失败、Token/缓存率 paired、成本）、右上角在途数、调用记录（在途行全部纳入、按开始时间倒序、无在途优先、终态上限 3、总行数可超过 3）、每模型 chip（含重复上游名、`待分配`、可访问描述带模型名、无原生 `title`）、popover、切换瞬态、整卡导航、更多菜单、四种排序与加载更多至上限；构造超过 50 个会话检查虚拟列表。
- covers: `REQ-LIVE-010`
- Pass condition: 统计与窗口一致、缓存率缺配对显示“—”、在途不计入 Token/成本、调用记录始终含在途行且只按开始时间倒序、无在途优先、终态上限 3；chip 顺序与模型名一致、重复上游名可区分、`待分配` 有文字且可无障碍读取、切换只在自动 failover 出现、卡片可导航、排序正确、上限 100、离开窗口即移除、DOM 行数有界。

### VER-LIVE-011

- Method: 构造成功/失败/未知 token 的模型样本，切换简单/详细与排序；切换全局窗口断言模型性能仍固定 5 分钟。
- covers: `REQ-LIVE-011`
- Pass condition: 只统计成功且用量可用的请求；无样本显示不可用；墙钟说明可见；全局窗口变化不影响模型性能数据。

### VER-LIVE-012

- Method: 构造 service/client/abort 三类失败，切换四种范围并核对 Top8 与可操作失败率；切换全局窗口断言错误面板仍固定 5 分钟。
- covers: `REQ-LIVE-012`
- Pass condition: 分类与分母正确，客户端断开不计服务错误；全局窗口变化不影响错误面板数据。

### VER-LIVE-013

- Method: 构造多候选、重试、状态码改写、代理不可用与 `protocol_demoted` 的决策；构造有记录快照与无记录快照的决策，断言 `trace_source` 与“重算”标注；构造重算候选，断言按上游 ID 与上游模型 ID 稳定升序；构造无快照且不重算的决策，断言 `trace_source=missing`、`candidates=[]` 与“未记录”展示；关闭 `routing.route_trace`，分别构造一条有已存快照和一条功能关闭期间产生的无快照决策，断言两者都显示已关闭、`trace_source=closed`、`candidates=[]` 且不读取已存事实；切换 `5m/1h/24h/48h/1w/All` 窗口，断言 `All` 只读原始保留期且不建逐条事件 rollup；点击决策断言抽屉保留候选上下文（含「候选上游」分区），且入口指向 `/live/records?mode=history&request=<request_id>`。
- covers: `REQ-LIVE-013`
- Pass condition: 泳道与记录顺序符合 FR-6；窗口选项生效且 `All` 受原始保留期限制；候选状态、`trace_source`、重算标注与稳定顺序正确；`missing` 状态显示空候选与“未记录”；功能关闭时无论是否有快照，`trace_source=closed`、显示已关闭且候选为空；无账号池字段；决策抽屉与深链入口符合契约。

### VER-LIVE-014

- Method: 将一个出站代理置为 `degraded` 并重载面板；核对绑定上游与直连/代理计数。
- covers: `REQ-LIVE-014`
- Pass condition: 显示不可用与受影响上游，拒绝直连回退，无节点管理操作。

### VER-LIVE-015

- Method: 模拟核心心跳缺失、spool 非零、摄入延迟与连接断开。
- covers: `REQ-LIVE-015`
- Pass condition: 每项有明确读数或未知+年龄，链接可达 Cores 与记录页历史模式。

### VER-LIVE-016

- Method: 逐区域注入 loading/empty/error/unavailable/401，验证其他区域继续更新。
- covers: `REQ-LIVE-016`
- Pass condition: 无整页 spinner、无伪造零值、错误可重试、会话失效停止重连。

### VER-LIVE-017

- Method: 高频产生事件与连接，断言合并窗口、单帧上限、topic/连接上限与丢弃计数。
- covers: `REQ-LIVE-017`
- Pass condition: 有界内存与载荷，超限有结构化反馈，丢弃计数可见。

### VER-LIVE-018

- Method: 键盘走查、读屏断言、`prefers-reduced-motion` 与颜色对比检查。
- covers: `REQ-LIVE-018`
- Pass condition: 全流程键盘可达，状态有文字/形状，减少动态效果生效。

### VER-LIVE-019

- Method: 未认证/过期会话请求 SSE；搜索事件、缓存与 demo 载荷中的敏感字段。
- covers: `REQ-LIVE-019`
- Pass condition: 401 并停止重连；无正文、密钥或真实地址。

### VER-LIVE-020

- Method: 在 demo 中依次切换八个实时场景/预设，刷新带状态的 URL，运行 Playwright 主路径。
- covers: `REQ-LIVE-020`
- Pass condition: 场景可复现、fail-closed、证据快照与实际页面一致。

### VER-LIVE-021

- Method: 重启控制面，核对首屏从 core 快照与数据库重建；检查迁移只新增 usage rollup 表与可空列，断言没有实时表、在途状态不落库。
- covers: `REQ-LIVE-021`
- Pass condition: 无实时表、usage rollup 只含聚合用量、瞬时状态显示未知、既有聚合不受影响。

### VER-LIVE-022

- Method: 两个 core 实例上报重叠与不重叠的 `request_id`，停掉其中一个。
- covers: `REQ-LIVE-022`
- Pass condition: 去重、实例标签、未知年龄正确，计数不重复。

### VER-LIVE-023

- Method: 混合新旧 core 的滚动升级，旧 core 无实时能力。
- covers: `REQ-LIVE-023`
- Pass condition: 旧 core 继续服务与上报；运行态页显示不支持；权重与 revision 不变。

### VER-LIVE-024

- Method: 检查 SSE 载荷、详情抽屉、`usage_events`、spool 与请求详情接口。
- covers: `REQ-LIVE-024`
- Pass condition: 正文与请求头在所有路径缺席；正文留证未被夹带。

### VER-LIVE-025

- Method: 打开 `/upstreams?presentation=live`；构造启用、禁用与代理退化的上游；构造同一会话多模型绑到不同上游；构造仅有 fallback 的会话与完全未绑定的会话；切换上游卡片窗口（默认 24h），验证主体累计区为所选窗口、右上角在途总数/tpm/$/分、调用记录包含全部在途且按开始时间倒序、终态上限 4、无累计在途阶段计数或重复成功/失败段；点击卡片打开上游详情页。另打开 `/live/sessions`，断言不再出现上游子视图；访问旧 `work_set=upstreams`，断言重定向到 `/upstreams?presentation=live`。
- covers: `REQ-LIVE-025`
- Pass condition: 卡片累计统计随窗口变化，右上角与调用记录含实时数据，在途不占终态上限且无在途优先；亲和对话数按会话去重且允许跨上游重叠、fallback-only 计入、未绑定不计入、模型列表去重、点击进入详情页而非就地筛选、未知不显示为零，且无账号池字段；会话页无上游子视图，旧 `work_set=upstreams` 正确重定向。

### VER-LIVE-026

- Method: 构造 5 分钟工作集与工作集外绑定，断言会话/上游卡片来自同一 `captured_at` 快照且不随会话 topic 的 `limit`/`sort` 变化；断言亲和快照发布窗口 ≤2s；推进 tick 后核对计数与模型列表收敛；注入快照不可用，核对显示“未知”。
- covers: `REQ-LIVE-026`
- Pass condition: 同一发布窗口（≤2s）一致、分页不影响上游计数、工作集外会话不进入计数/模型列表、快照缺失显示未知且不回退历史或伪造零值。

### VER-LIVE-027

- Method: 直接打开含编码原始 key 的 URL，断言详情渲染与刷新恢复；覆盖无 epoch 行、仅 fallback、全失败从未 observe、已离开工作集的会话；切换 `5m/1h/24h/48h/1w/All` 窗口（默认 `All`），断言离开工作集后仍显示所选窗口统计；在深链上完成绑定/清除/reset；注入历史记录与实时尾部（含 `live.active` 在途行），验证 50 条首屏、游标加载、同时间戳 tiebreaker、倒序、在途不占终态上限与按开始时间倒序；构造另一下游 Key 复用同一 `prompt_cache_key`；单独验证 `downstream_key_id` 为 null 的会话卡片无链接、无“亲和”入口。
- covers: `REQ-LIVE-027`
- Pass condition: 含原始 key 的 URL 可直达、全失败会话可打开、无 epoch 行显示待分配而非 404、深链写操作可用、跨 Key 记录不串入、记录顺序与分页不丢不重、窗口统计与调用尾部含在途、离开工作集后统计仍可见、null key 会话不生成链接、`Referrer-Policy` 生效。

### VER-LIVE-028

- Method: 构造绑定到该上游但调用切走的会话，断言对话/模型指标只计实际 `upstream_id` 调用；切换上游详情窗口（默认 24h）验证表格成员、行统计、缓存率与指标矩阵（固定 5m 列 + 所选窗口列，选 5m 单列）；`All` 下验证直方图延迟精确；验证实时尾部合并在途行；统计查询数量，确认无按行 N+1。
- covers: `REQ-LIVE-028`
- Pass condition: 对话/模型/记录三块视图对账、切走调用不计入、成员与统计随窗口变化、缓存率 paired 缺失显示“—”、矩阵 5m + 所选窗口且 `All` 延迟精确、实时尾部含在途、主次层级可见、指标批量聚合且无按行查询。

### VER-LIVE-029

- Method: 逐项打开详情、记录、亲和弹窗与筛选，复制 URL 后在新会话打开；使用前进/后退恢复。
- covers: `REQ-LIVE-029`
- Pass condition: 所有可分享界面可恢复，无效会话键/上游 ID 显示明确不可用状态。

### VER-LIVE-030

- Method: 构造 100+ 会话/记录/模型/路由决策/代理/上游卡片，检查 DOM 行数、键盘导航、实时头部插入与滚动锚点。
- covers: `REQ-LIVE-030`
- Pass condition: 实时记录表随页面撑高、无内部纵向滚动容器且按页面窗口挂载 DOM 行、总高度等于全部行；其余超过 50 行的 Live 列表窗口化且 DOM 行数有界；所有列表焦点不丢失、阅读位置不被实时插入拉回、tooltip 与展开行不被截断。

### VER-LIVE-031

- Method: 注入 `live.active` 与 `live.records` 帧，覆盖在途出现、阶段变化、终态原地更新、5s 未知宽限、筛选、结果分类或 HTTP 状态筛选隐式仅终态、20/50/100 与在途 100 条上限、暂停冻结行集合但更新已有行、暂停期间设置仅终态筛选条件、暂停计数去重、筛选隐藏后重新出现、在途抽屉的 unknown 前 1s 等待终态与之后状态未知、终态耗时、终态交接焦点与终态跳转；断言概览预览只显示终态，会话/上游 scoped 记录包含在途行。
- covers: `REQ-LIVE-031`
- Pass condition: 默认列表按收到请求时间（在途 `started_at`、终态 `occurred_at - duration_ms`）倒序合并且时间列显示收到时间；终态按 `request_id` 原地更新且不闪烁/不跳位；结果分类或 HTTP 状态筛选强制仅终态；上限与溢出计数正确且总数=显示+未显示；暂停不新增行但已有行继续更新；暂停期间设置仅终态筛选条件立即隐藏在途行且不显示“状态未知”；筛选隐藏后重新出现的行不触发新增播报，新增行 `aria-live` 只播报数量；在途抽屉在 hub `unknown` 前 1s 显示等待终态并保留最后阶段，之后显示状态未知且已耗时为 `—`，终态后使用终态耗时；终态交接后关闭抽屉焦点仍落在可聚焦元素；概览预览只显示终态，会话/上游 scoped 记录含在途且按开始时间倒序；恢复后回到实时列表；无正文/请求头。

### VER-LIVE-032

- Method: 注入同一帧多条新行、在途转终态、筛选/条数/仅终态条件切换、暂停/恢复、滚动位置与 reduced-motion；用可控时钟推进 500ms 节拍并核对帧到达与计时字段的顺序；断言在途转终态原地更新同一行，无占位替换、无入场动效、不跳位。
- covers: `REQ-LIVE-032`
- Pass condition: 新行逐条出现且首行立即出现；积压有界并在上限/等待上限后补齐；在途转终态原地更新、无占位替换、无入场动效、不跳位；页面滚动补偿不叠加位移动画；筛选/暂停/重连不逐条播动画；已显示行内容即时更新且计数/播报语义不变；列宽只在内容变宽或延迟变窄后变化并带过渡；500ms 节拍推进所有计时字段，SSE 帧不推进 `now`；reduced-motion 下无动画；无服务端契约变化。

### VER-LIVE-033

- Method: 构造会话/上游卡片与两个详情 scoped 尾部的在途 + 终态样本，覆盖多并发在途、同 `request_id` 终态、无上游排队、无 `prompt_cache_key`、`unknown` 前 1s/之后与终态到达；断言在途不占终态上限、排序仅按开始时间、无在途优先/预留槽、列表有界渲染。
- covers: `REQ-LIVE-033`
- Pass condition: 所有调用记录始终包含匹配在途行；排序严格按 `started_at` / `occurred_at - duration_ms` 倒序；同 `request_id` 终态优先；在途不占 3/4/50/100 终态上限；无上游排队不归属上游卡片；无键请求不进入会话卡片/尾部；`unknown` 语义与在途计数正确。

### VER-LIVE-034

- Method: 逐个切换实时工作区、会话详情、上游 live 卡片与上游详情的窗口选择器（`5m/1h/24h/48h/1w/All`），核对默认值与 URL 恢复；断言 KPI/活动/会话卡片/路由/拒绝跟随，在途、5m 实时读数、工作集成员、模型/错误、热图、实时记录与当前态不变；断言 KPI `All` 无基线、活动自动分桶、路由/拒绝 `All` 受原始保留期限制。
- covers: `REQ-LIVE-034`
- Pass condition: 各界面默认值正确、URL 可恢复、统计范围跟随选择器、固定实时/5m 面板不受影响；KPI 标题与基线正确；活动桶符合映射且活动图原粒度控件移除；路由/拒绝 `All` 只覆盖保留期。

### VER-LIVE-035

- Method: 在真实 PostgreSQL 上验证三张 usage rollup 表的小时重建、脏小时重算、保留期、回填与读取分界；构造跨原始保留期的会话/上游/模型数据，断言 `All` 计数、Token、成本与直方图百分位精确到桶上界；断言 5m 读原始、导入历史不进入 gateway 汇总、逐条调用受原始保留期限制。
- covers: `REQ-LIVE-035`
- Pass condition: 完整小时与原始行等价、脏小时重建无重复、`All` 统计跨保留期且延迟精确到桶上界、5m 读原始、导入历史不入汇总、逐条调用保留期语义明确。

## Related ADRs

- [ADR 0022](../../adr/0022-live-sse-with-core-active-snapshot.md)
- [ADR 0023](../../adr/0023-live-conversation-metadata-only.md)
- [ADR 0047](../../adr/0047-live-records-merge-active-client-side.md)
- [ADR 0055](../../adr/0055-persist-conversations-as-durable-entities.md)
- [ADR 0056](../../adr/0056-session-upstream-model-usage-rollups.md)
- [ADR 0057](../../adr/0057-live-statistics-window-selector.md)

## Visual Evidence

- ![活动图（深色，台阶线与水平网格）](./assets/chart-activity-dark.png)
- ![活动图（浅色）](./assets/chart-activity-light.png)
- ![活动图网络模式（深色，双线无填充）](./assets/chart-network-dark.png)
- ![记录区迷你趋势（深色，Token 指标）](./assets/chart-records-dark.png)
- ![记录区迷你趋势（浅色，请求量指标）](./assets/chart-records-light.png)
- ![实时记录筛选：上游与下游 Key 是可搜索下拉，选项单行显示名称与 key 值](./assets/live-filter-key-search.png)
- ![实时记录：页面流按收到请求时间倒序合并，整表撑高、无内部纵向滚动条（深色，快节奏 preset）](./assets/live-records-inflight-dark.png)
- ![实时记录：同一页面流视图的浅色主题](./assets/live-records-inflight-light.png)
- ![实时记录：慢节奏 preset 下的页面流列表（深色）](./assets/live-records-slow-dark.png)
- ![实时记录：结果分类或 HTTP 状态筛选下只剩终态行（深色）](./assets/live-records-terminal-only-dark.png)
- ![在途请求抽屉：阶段、已耗时与实时字段（深色）](./assets/live-records-inflight-drawer-dark.png)

## References

- `../../prd.md`
- `../../api.md`
- `../../protocol.md`
- `../../DESIGN.md`
- `./IMPLEMENTATION.md`
- `./HISTORY.md`
