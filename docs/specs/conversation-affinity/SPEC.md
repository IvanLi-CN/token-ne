# 会话亲和

> 本文件是主题的长期需求契约。实现覆盖、交付进度写在 `IMPLEMENTATION.md`；生命周期与变更背景写在 `HISTORY.md`。内部接口与存储以 `./contracts/affinity.md` 为准。

## Context and Scope

- Context: token-ne 目前只按上游 ID 与上游模型 ID 的稳定升序选择候选；同一对话的连续请求会随候选集合变化落到不同上游，丢失上游 prompt cache 命中，并在多上游之间来回切换。参考 codex-vibe-monitor 的持久化 sticky 路由，以及 gpt-load、new-api、CLIProxyAPI、LiteLLM、magpie 的数据面亲和实现，token-ne 需要一套跨 core 一致、但不在请求热路径查询控制面的会话亲和。
- In scope: 亲和身份提取；两级绑定（会话级 fallback 与对话模型精确桶）；自动首次成功绑定；人工绑定、清除与 reset；确定性亲和排序；故障接管与临时失败区分；core 内存亲和缓存、miss 回源、成功异步上报、预热与失效；绑定保留与清理；功能开关与能力协商；用量观测字段；Live 会话详情的人工控制；滚动升级与降级语义。
- Out of scope: 上游账号池、配额窗口、健康评分、自动轮换、分组策略；请求/响应正文或 prompt 前缀留证；Redis 或其他新的共享存储；把通用 `session_id`、`user_id`、客户端 IP 或内容前缀作为亲和来源；按对话按模型的人工绑定；批量绑定、独立事件页与历史对话搜索；图片与 embeddings 端点的亲和；基于观测到的缓存读写量动态调整 TTL。
- Compatibility: OMP 19.4.1 只发送请求头 `X-Session-Id`，其值与 OMP 会话 UUID 一致。token-ne 允许它在所有显式缓存/粘性键之后作为最后回退，以恢复 OMP 对话的实时聚合与亲和。

## Terms and Interfaces

- **Conversation affinity**（会话亲和）：对共享同一 **Affinity key** 的请求优先复用其 **Sticky binding** 的路由行为。
- **Affinity key**（亲和键）：`(downstream_key_id, prompt_cache_key)`；**Conversation-model binding** 再附加解析后的系统模型 ID。
- **Sticky binding**（粘性绑定）：控制面持久化的“亲和键到上游”映射，是亲和路由的权威事实。
- **Conversation fallback binding**（会话级回退绑定）：人工创建的 conversation-wide **Sticky binding**。
- **Conversation-model binding**（对话模型绑定）：**Affinity key** 与解析后系统模型的精确 **Sticky binding**。
- **Binding epoch**（绑定代际）：每个 **Affinity key** 的单调版本；人工绑定、清除 fallback 与完整 reset 推进它。
- **Binding generation**（绑定代次）：单个精确桶行的单调版本；与 **Binding epoch** 一起构成观察令牌。
- **Manual seed**（人工种子）：人工 fallback 存在期间由成功请求物化出的精确桶。
- **Affinity rank**（亲和排序）：按 **Affinity key** 对候选集合算出的确定性全序。
- **Fresh assignment**（新分配）：没有可用绑定时按 **Affinity rank** 得到的选路结果。
- **Observed context tokens**（已观测上下文 token）：某个 **Affinity key** 与解析模型最近一次完整成功请求的 `usage.input` token 数，按精确桶保存；用于档位移交判定，不是本次请求的实时 token 数。
- **Tier handover threshold**（档位移交阈值）：自动精确桶允许让位给更高 **Upstream tier** 的最大 **Observed context tokens**；兜底与普通各有一个独立阈值。
- **Tier preference switch**（档位偏好切换）：自动普通精确桶在 **Observed context tokens** 不超过普通阈值、且主力候选不在 **Candidate fault** 窗口时主动让位给主力的行为；来源为 `tier_preference`。
- **Candidate fault**（候选故障）：该亲和键的某个候选上游在本次请求的尝试中发生上游故障后，core 本地按亲和键记录的 30 秒短窗口事实；窗口内该候选被排到其余候选之后，故障的自动精确桶目标按 **Fault failover** 选路，**Tier preference switch** MUST NOT 提升故障候选；该候选完整成功或窗口过期后清除。它不改变候选资格，也不是上游健康评分。
- **Fault failover**（故障接管）：自动绑定目标不在候选集合，或目标为 `last_resort`、存在未故障的主力/普通候选且 **Observed context tokens** 不超过兜底阈值，或该目标处于 **Candidate fault** 窗口时的本次 fresh 选路与成功后的换绑。
- **Temporary binding failure**（临时绑定失败）：绑定目标仍在候选集合内但本次失败并切换候选；本次失败本身不改写绑定，切换后的上游完整成功时按 **Failover rebinding** 改写。
- **Failover rebinding**（故障接管换绑）：自动绑定目标失败并切换后，切换后的上游完整成功时把精确绑定改写为成功上游的行为；人工 fallback 与 `manual_seed` 不参与。
- **Recent upstream**（最近上游）：某个 **Affinity key** 与解析模型最近完整成功过的上游的有界列表（最多 4 个），用于失败切换时优先选择缓存可能命中的上游。
- **Last-resort binding**（兜底绑定）：自动精确桶指向 `last_resort` 档位上游时的临时绑定；有未故障的主力/普通候选且 **Observed context tokens** 不超过 **Tier handover threshold** 时让位；目标处于 **Candidate fault** 窗口时按 **Fault failover** 处理；否则用于选路。
- **In-place retry**（原地重试）：在切换到其他候选之前，对当前亲和目标再次发起同一请求的尝试；只用于文本端点与生图的未计费失败。
- **Affinity cache**（亲和缓存）：**Core** 本地有界 LRU；不是权威源。
- **Affinity prewarm**（亲和预热）：**Core** 启动后分页读取绑定快照填充缓存的过程。
- **Affinity source**（亲和来源）：一次请求终态的路由来源；仅 chat/responses 参与亲和，功能关闭且请求为 chat/responses 时为 `disabled`；不参与亲和的端点、功能开启但无亲和键或旧事件为空，其余取值为 `fresh`、`exact`、`manual`、`fault_failover`、`temporary_failover` 或 `tier_preference`。
- **Effective affinity target**（有效亲和目标）：该会话模型绑定优先的展示目标；精确桶优先，否则 fallback，否则“待分配”。它是展示与亲和统计口径，不是本次尝试的实际上游；本次去向由 **Affinity source**、**Affinity switch** 与不可用标记表达。
- **Affinity switch**（亲和切换）：自动精确桶目标与最近一次实际尝试的上游不一致，且 **Affinity source** 为 `temporary_failover`、`fault_failover` 或 `tier_preference` 的瞬态；下一次终态尝试回到精确桶目标（故障接管或档位偏好切换则为新绑定目标）时结束；`temporary_failover` 在切换后的上游完整成功并按 **Failover rebinding** 改写绑定后，按新绑定目标解释。
- Interfaces: `features.conversation_affinity`、`affinity_manual_epoch` 与 `affinity_preferences` 配置字段、`/internal/v1/meta` 的 `conversation_affinity` 能力、内部 resolve/observe/invalidate/snapshot 端点、`usage_events.affinity_*` 列、`/api/affinity-bindings` 管理接口与 `/requests` 子资源、Live 会话卡片/上游卡片亲和摘要、Live 会话详情页。

## Requirements

### REQ-AFF-001 — 亲和身份

- **Core** MUST 只用 `(downstream_key_id, prompt_cache_key)` 作为 **Affinity key**，精确桶再附加解析后的系统模型 ID；MUST NOT 使用通用 `session_id`、`user_id`、客户端 IP、endpoint 或 prompt 内容派生亲和。
- `prompt_cache_key` MUST 依次从请求体根 `prompt_cache_key`、根 `promptCacheKey`、`metadata.prompt_cache_key`、`metadata.promptCacheKey`、根 `sticky_key`、根 `stickyKey`、`metadata.sticky_key`、`metadata.stickyKey`、请求头 `x-sticky-key`、`sticky-key`、`x-prompt-cache-key`、`prompt-cache-key`、`x-openai-prompt-cache-key` 中取第一个 trim 后非空的字符串；空串 MUST 跳过并继续下一个来源，只取第一个值，不合并多个来源。
- `x-session-id` MUST 仅作为最后回退：上述来源均无有效值时使用；显式 `prompt_cache_key`、`sticky_key` 或对应请求头存在时 MUST NOT 使用。
- 取到的值 MUST 去除首尾空白；空串视为缺失；超过 256 字符 MUST 截断到 256 字符。缺失时 MUST NOT 启用亲和，并保持原有稳定候选顺序。
- **Core** MUST 把最终归一化值写入 `usage_events.prompt_cache_key` 与 **Live conversation** 键；该值同时用于亲和匹配和实时路由重算，缺失时为 `null`。
- **Core** 与控制面之间 MUST 传递原始 `prompt_cache_key` 值；MUST NOT 用哈希或任何派生键做匹配。
- 管理 URL 与详情页 MUST 直接使用 `(downstream_key_id, prompt_cache_key)` 寻址；MUST NOT 引入指纹、映射表或注册时机。
- 亲和 MUST 只作用于 `POST /v1/chat/completions` 与 `POST /v1/responses`；图片、embeddings 与其他端点 MUST 保持原有路由。
- Inputs: 请求体、请求头、`downstream_key_id`、解析后的系统模型 ID。
- Outputs: 可为空的亲和键与精确桶键。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-002 — 两级绑定与优先级

- 系统 MUST 支持 **Conversation fallback binding** 与 **Conversation-model binding** 两级绑定；自动路由 MUST 只写精确桶，fallback MUST 只由人工操作或显式迁移写入。
- 解析顺序 MUST 为：精确桶 → fallback → **Fresh assignment**；精确桶存在时 MUST NOT 再读取 fallback。
- 精确桶 MUST 以 `(downstream_key_id, prompt_cache_key, resolved_model_id)` 为主键；同一对话的不同模型 MUST 互不覆盖。
- 精确桶 MUST 同时保存原始 `requested_model` 供界面和审计展示；`requested_model` MUST NOT 参与匹配。
- fallback 存在期间物化出的精确桶 MUST 标记为 `manual_seed`；fallback 清除后 MUST 转为 `automatic`。
- 同一 **Affinity key** MUST 至多有一条 fallback 与每个模型一条精确桶。
- Inputs: 亲和键、解析后的系统模型、绑定表。
- Outputs: 本次请求使用的绑定或明确的“无绑定”。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-003 — 自动绑定创建

- 自动精确桶 MUST 只在该请求取得**完整终态成功**后创建或确认：非流式请求收到完整 2xx 响应体；流式请求到达正常 EOF 且未出现错误事件、未中断、未被客户端取消。首字节、部分流、已提交后的失败与 `client_disconnected` MUST NOT 创建或确认绑定。
- 首次成功 MUST 在 **Binding epoch** 仍匹配时插入精确桶，初始 **Binding generation** 为 `1`；同一桶的并发首次成功 MUST 采用 first-success-wins，后到的写入 MUST NOT 覆盖已存在的绑定。
- 已有精确桶且请求使用该桶完整成功时，控制面 MUST 更新 `last_used_at` 并把该上游移到 **Recent upstream** 最前；MUST NOT 改变目标或 generation。
- 使用 fallback 的请求完整成功时，控制面 MUST 物化或确认对应精确桶，来源为 `manual_seed`，且 MUST 保留 fallback。
- 请求使用 **Fresh assignment** 完整成功且不存在精确桶时：当前不存在 fallback MUST 创建 `automatic` 精确桶；存在 fallback 且本次目标等于 fallback 目标 MUST 创建 `manual_seed` 精确桶；存在 fallback 但本次目标不同 MUST NOT 创建或替换绑定，并返回 correction。
- 请求使用 **Fault failover**、**Temporary binding failure** 或 **Tier preference switch** 完整成功且实际上游不同于精确桶时：只能替换已存在且 epoch/generation 匹配的 `automatic` 精确桶，推进 generation，并把成功上游放到 **Recent upstream** 最前；精确桶已被清理、reset 或改绑时 MUST 拒绝该观察（`unknown_binding`/`stale_epoch`），MUST NOT 重建；`manual_seed` 精确桶 MUST NOT 被该路径替换。
- 自动精确桶指向 `last_resort` 档位上游、存在主力/普通候选且该桶的 **Observed context tokens** 不超过兜底阈值时，**Core** MUST 忽略该绑定，先按兜底分组，再按 **Recent upstream** 与主力/普通档位重新选路；完整成功后按 **Failover rebinding** 替换。只有主力/普通都不可用或观测值超过阈值时才使用 **Last-resort binding**。
- 自动精确桶指向 `standard` 档位上游、存在主力候选且该桶的 **Observed context tokens** 不超过普通阈值时，**Core** MUST 视为 **Tier preference switch**：优先尝试主力候选，旧普通绑定保留为第一顺位回退；完整成功后按自动绑定路径改写精确桶。超过阈值或观测缺失时 MUST 保持普通绑定。
- 控制面 MUST 在精确桶上保存最近一次完整成功请求的 `usage.input` 作为 `last_input_tokens`；观察缺失时 MUST 保留旧值，MUST NOT 用 0 或估算值替代。旧绑定没有该值时 MUST 保持功能引入前的行为：兜底总是让位、普通不升级。
- **Temporary binding failure** 本身、客户端取消、参数错误与上游 `4xx` MUST NOT 创建、替换或删除绑定；切换后的完整成功按上一条改写。
- Inputs: 终态结果、请求使用的上游、观察令牌、亲和来源。
- Outputs: 新建、确认、替换或被拒绝的精确桶。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-004 — 人工绑定

- 管理员 MUST 能对单个 **Affinity key** 执行：绑定到上游、清除 fallback、完整 reset。
- 绑定 MUST 校验目标上游存在且启用；不存在或已禁用 MUST 返回 `422`，MUST NOT 部分写入。
- 绑定 MUST 在一个事务内写入 fallback，并把该 **Affinity key** 下所有已存在的精确桶改为同一上游、来源 `manual_seed`、推进各自 generation；MUST 同时推进 **Binding epoch**。
- fallback 存在期间，若目标上游对该请求解析后的系统模型不可路由（上游禁用、上游模型绑定禁用或缺失、承接策略拒绝、出站代理不可用），请求 MUST 返回 `503 no_upstream_available`；MUST NOT 静默改用 fresh 选路或其他上游。
- 清除 fallback MUST 只删除 fallback 并把现有 `manual_seed` 精确桶转为 `automatic` 且保留目标；MUST 推进 **Binding epoch**；MUST NOT 删除精确桶。
- 完整 reset MUST 删除 fallback 与该 **Affinity key** 下所有精确桶，并推进 **Binding epoch**；之后的请求 MUST 重新做 **Fresh assignment**。
- 人工操作 MUST 只影响未来请求；在途请求 MUST NOT 被重新路由。
- Inputs: **Affinity key**、人工操作与目标上游。
- Outputs: 原子更新的绑定状态与新的 **Binding epoch**。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-005 — 候选尝试顺序

- 启用亲和且请求有亲和键时，**Core** MUST 先计算当前请求的合法候选集合（可路由档位上游、启用上游模型绑定、承接策略通过、出站代理可用）；绑定目标只有在该集合内才可用。
- 存在可用精确桶（`automatic` 或 `manual_seed`）且未触发 **Fault failover** 或 **Tier preference switch** 时，第一次尝试 MUST 使用精确桶目标；`automatic` 失败后 MUST 先把兜底候选放到最后，再按 **Recent upstream**、主力/普通档位、**Affinity rank**、上游 ID 排序其余候选并继续，跳过已尝试上游；`manual_seed` 精确桶失败 MUST 按 REQ-AFF-006 返回该次失败状态，不继续候选。
- 有自动精确桶时，401/403/1xx/3xx 失败 MUST 原地重试一次后切换；5xx/connect 失败 MUST 在预算最后一次之前保持原地重试；429 进入 **Rate-limit cooldown** 后 MUST 直接切换；压缩编码错误 MUST 直接切换。无绑定时每次尝试 MUST 换不同候选。文本端点总预算默认 3 次，存在兜底候选时 4 次；同一上游在一次请求中至多尝试一次（原地重试除外）。
- 没有精确桶而 fallback 存在时 MUST 使用 fallback；fallback 的硬约束失败 MUST 按 REQ-AFF-004 直接返回 `503`，不进入剩余候选。自动精确桶存在但不可用，或为 `last_resort` 且有主力/普通候选并满足兜底阈值时 MUST 按 REQ-AFF-006 执行故障接管；为 `standard` 且有主力候选并满足普通阈值时 MUST 按 REQ-AFF-018 执行档位偏好切换；MUST NOT 回退到 fallback。
- 没有可用绑定时 MUST 先把兜底候选放到最后，再按 **Recent upstream**、主力/普通档位、**Affinity rank** 排序候选并做 **Fresh assignment**；兜底候选只在没有未故障的未试主力/普通候选时进入。
- **Affinity rank** MUST 是仅依赖亲和键、解析后系统模型与上游 ID 的确定性全序；MUST NOT 读取配置数组顺序、权重、随机数、时钟或实例身份。档位与 **Recent upstream** MUST 在 rank 之前应用；rank 本身不读取它们。哈希 MUST 使用 SHA-256，取前 16 字节作为排序键；相同排序键 MUST 按上游 ID 升序决胜。
- 未启用亲和、请求缺少亲和键或功能关闭时，候选顺序 MUST 保持“档位、上游 ID、上游模型 ID 稳定升序”。`blocked` 与 `disabled` 档位 MUST NOT 产生候选。
- Inputs: 候选集合、绑定、亲和键、解析后的系统模型。
- Outputs: 确定的尝试序列与（绑定优先或档位移交后的）首次尝试。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-006 — 故障接管与临时失败

- 自动精确桶的目标不在当前候选集合，或目标为 `last_resort`、存在未故障的主力/普通候选且 **Observed context tokens** 不超过兜底阈值时，**Core** MUST 把本次视为 **Fault failover**：先把兜底候选放到最后，再按 **Recent upstream**、主力/普通档位、**Affinity rank** 选路；完整成功后 MUST 用观察令牌替换该精确桶目标并推进 generation；未完整成功时 MUST 保留原绑定。`manual_seed` 精确桶不进入故障接管，目标不可用时 MUST 按人工硬约束返回 `503`。
- 自动精确桶的目标为 `standard`、存在未故障的主力候选且 **Observed context tokens** 不超过普通阈值时，**Core** MUST 把本次视为 **Tier preference switch**：优先尝试主力候选，旧普通绑定保留为第一顺位回退；完整成功后 MUST 用观察令牌替换该精确桶目标并推进 generation；未完整成功时 MUST 保留原绑定。
- 该亲和键的某个候选上游在本次请求的尝试中发生上游故障时，**Core** MUST 在 30 秒故障窗口内把该自动候选排到其余候选之后，且 **Tier preference switch** MUST NOT 提升故障候选；故障的是自动精确桶目标时 MUST 按 **Fault failover** 处理（忽略 **Tier handover threshold**）；该候选完整成功后 MUST 清除其故障窗口，窗口过期后 MUST 恢复正常档位偏好。故障窗口 MUST 按亲和键隔离、仅存在于 core 本地；MUST NOT 改变候选资格、重试预算、其他会话的选路或人工 fallback 与 `manual_seed` 的硬约束。客户端错误（`400`/`404`/`409`/`422`）MUST NOT 写入故障窗口。
- 自动精确桶的目标仍在候选集合、但本次尝试失败并切换到其他候选时，**Core** MUST 把本次视为 **Temporary binding failure**：先把兜底候选放到最后，再按 **Recent upstream**、主力/普通档位、**Affinity rank** 尝试剩余候选；本次失败本身 MUST NOT 改写绑定，切换后的上游完整成功时 MUST 按 **Failover rebinding** 改写。
- 人工 fallback 或 `manual_seed` 精确桶的目标仍在候选集合、但本次尝试失败时，**Core** MUST 返回该次失败状态，MUST NOT 尝试其他候选，MUST NOT 改写绑定。
- 使用 fallback 或 `manual_seed` 精确桶的请求 MUST 标记 **Affinity source** 为 `manual`；自动精确桶标记 `exact`；fresh 标记 `fresh`；故障接管标记 `fault_failover`；临时失败切换标记 `temporary_failover`；档位偏好切换标记 `tier_preference`；功能关闭标记 `disabled`。
- 客户端取消 MUST 立即停止后续尝试并释放本次请求占用的资源；MUST NOT 改写绑定或记录迁移失败。
- Inputs: 绑定目标资格、尝试结果、客户端状态。
- Outputs: 故障接管、临时失败或绑定不变的终态。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-007 — Core 亲和缓存

- **Core** MUST 在进程内维护有界 **Affinity cache**，默认最多 10,000 个会话-模型条目或 16 MiB（以先到者为准），使用 LRU 淘汰；MUST NOT 落盘、MUST NOT 进入配置快照、MUST NOT 写 spool。
- 每个缓存条目 MUST 至少保存：**Binding epoch**、可选 fallback 目标与该模型的可选精确桶（目标、generation、来源、`last_input_tokens`）；同一会话的不同解析模型使用独立条目。
- 人工 fallback 与 `manual_seed` 精确桶 MUST 标记为 pinned，LRU MUST 先淘汰自动精确桶；pinned 项超过容量或字节预算时 MUST 计数并保留最近使用的项，其他项由下一次 resolve 回源。
- 缓存命中时 MUST NOT 调用控制面；缓存缺失时 MUST 调用一次内部 resolve 并缓存结果。
- 无绑定的负结果 MUST 缓存 60 秒；正向绑定 MUST 不设固定 TTL，只由 LRU、失效推送或配置 epoch 变化清除。
- 缓存 MUST NOT 成为权威源；resolve 与 observe 响应中的 correction MUST 覆盖本地缓存。
- 配置应用导致 `affinity_manual_epoch` 变化时，**Core** MUST 清空整个 **Affinity cache**，并从下一次请求起重新回源。
- Inputs: 请求亲和键、内部 resolve/observe 响应、失效推送、配置 epoch。
- Outputs: 有界、可淘汰、可整体失效的本地绑定视图。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-008 — Resolve 与 Observe 协议

- **Core** MUST 在缓存缺失时调用 `POST /internal/v1/affinity/resolve`，携带 `instance_id`、原始 `downstream_key_id`、原始 `prompt_cache_key`、`resolved_model_id` 与可选 `requested_model`；响应 MUST 返回当前 **Binding epoch**、可选 fallback、可选精确桶与各自的 generation 及 `last_input_tokens`。
- resolve MUST 受默认 500ms 超时与请求总 deadline 约束；超时或失败按 REQ-AFF-011 降级。
- resolve MUST 是只读操作；MUST NOT 创建绑定、MUST NOT 推进 generation、MUST NOT 更新 `last_used_at`。
- **Core** MUST 在完整终态成功后异步调用 `POST /internal/v1/affinity/observe`，携带请求身份、`upstream_id`、观察到的 epoch 与精确桶 generation、**Affinity source**、是否完整成功与可选的 `input_tokens`（取本次完整成功请求的 `usage.input`）。
- 控制面 MUST 用 `(epoch, generation)` 做 CAS：epoch 不匹配 MUST 拒绝写入并返回 `stale_epoch`；精确桶已存在时，generation 匹配或观察 generation 为 `null` 且目标相同 MUST 视为确认，仅当观察 generation 非空且不匹配时才允许 `fault_failover` 在匹配时替换，其余 MUST 拒绝；精确桶不存在而观察 generation 非空时 MUST 拒绝。
- 控制面 MUST 在拒绝时返回当前绑定快照作为 correction；**Core** MUST 用它覆盖本地缓存项。
- observe MUST 通过有界异步队列发送（默认 4,096 条或 4 MiB，以先到者为准），失败/溢出按 REQ-AFF-011 丢弃并计数；**Core** MUST NOT 在请求路径等待 observe 完成。
- 在核心尚未预热或解析到某个人工绑定、且控制面不可达时，核心无法得知该硬约束；此时请求 MUST 继续按 **Fresh assignment** 处理，并记录 `affinity_manual_unknown` 指标。该限制 MUST NOT 被解释为人工绑定已失效。
- 控制面 MUST 对 `last_used_at` 写入做节流：同一行至多每小时更新一次；节流不得阻止绑定创建、替换或确认。
- Inputs: resolve/observe 请求、绑定表、**Binding epoch**。
- Outputs: 绑定快照、CAS 结果或 correction。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-009 — 预热

- **Core** MUST 在配置就绪后异步执行 **Affinity prewarm**：分页调用 `GET /internal/v1/affinity/snapshot`，每页最多 1,000 行，按“人工 fallback 与 `manual_seed` 优先、自动精确桶按 `last_used_at` 降序”排序。
- 预热 MUST 受 10,000 行、16 MiB 与 5 秒总预算约束；超出预算 MUST 停止并记录，MUST NOT 阻塞 readiness、请求处理或心跳。
- 预热结果 MUST 只为填充 **Affinity cache**；MUST NOT 创建、确认或清理绑定。
- 预热失败 MUST 按指数退避重试并记录指标；启动时控制面不可用 MUST 允许空缓存启动，恢复后 MUST 继续预热。
- 配置 epoch 在预热过程中变化时 MUST 放弃本次预热并从新 epoch 重试。
- Inputs: 配置状态、控制面快照端点、缓存容量。
- Outputs: 预热后的本地缓存或明确的部分/失败状态。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-010 — 失效与收敛

- 人工绑定、清除 fallback 与完整 reset MUST 推进该 **Affinity key** 的 **Binding epoch**，并更新配置快照中的全局 `affinity_manual_epoch`。
- 控制面 MUST 向所有已知 core 尽力推送 `PUT /internal/v1/affinity/invalidate`，携带受影响的亲和键与 epoch；推送失败 MUST 重试并计数。
- **Core** MUST 在收到失效推送时删除对应缓存项；MUST 在配置 `affinity_manual_epoch` 变化时清空整个缓存；MUST 在 observe 返回 `stale_epoch` 时删除对应缓存项并采用 correction。
- 控制面 MUST NOT 用自动绑定首次成功推进 `affinity_manual_epoch`；自动绑定只依赖 resolve/observe correction，避免每次新对话都触发配置发布。
- 任一收敛路径生效后，MUST NOT 允许旧观察复活已清除或已改绑的绑定。
- Inputs: 人工操作、失效推送、配置 epoch、observe 结果。
- Outputs: 有界收敛的 core 缓存与不被旧请求覆盖的绑定。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-011 — 控制面降级

- resolve 超时、连接失败或控制面不可用时，**Core** MUST 在剩余请求预算内放弃绑定查询，按 **Fresh assignment** 继续，MUST NOT 返回 5xx 或阻塞请求。
- observe 失败或队列满时，**Core** MUST 丢弃并计数，MUST NOT 阻塞响应、MUST NOT 写 spool、MUST NOT 把失败当作绑定事实。
- 降级期间不得缓存“未确认”的正向绑定；负结果 MUST 按 REQ-AFF-007 的短 TTL 缓存。
- 控制面恢复后，**Core** MUST 通过预热与下一次 resolve/observe 重新收敛。
- Inputs: 内部 API 可用性、超时、队列容量。
- Outputs: 请求继续、绑定事实不伪造、恢复后可收敛。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-012 — 保留与清理

- 控制面 MUST 每天清理一次 `last_used_at` 早于 30 天的 `automatic` 精确桶；MUST NOT 自动清理 fallback 与 `manual_seed` 精确桶。
- 控制面 MUST 定期清理早于 7 天的 observe 幂等行；该账本只用于重试去重，不是历史记录。
- fallback 存在期间，其下 `manual_seed` 精确桶 MUST 不参与自动清理；fallback 清除后这些行 MUST 转为 `automatic` 并重新参与保留期。
- 清理 MUST 以单事务或分批有界事务执行，MUST NOT 长时间持有阻塞管理写入的锁。
- 系统 MUST NOT 把历史 `usage_events.prompt_cache_key` 回填为绑定，也 MUST NOT 从用量历史推断人工意图。
- 删除上游 MUST 级联或阻塞其绑定；不得留下指向不存在上游的 fallback 或精确桶。
- Inputs: 绑定表、保留策略、上游删除。
- Outputs: 有界增长的绑定表与一致的引用。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-013 — 功能开关与能力协商

- 系统 MUST 注册功能 `routing.conversation_affinity`，显示名“会话亲和”，默认启用；功能中心列出它，但 MUST NOT 在模块内新增第二个亲和开关。
- **Core** MUST 在 `/internal/v1/meta` 的 `features` 中声明 `conversation_affinity`；控制面 MUST 只对声明该能力的实例下发 `features.conversation_affinity=true`。
- 配置快照 MUST 新增可空布尔 `features.conversation_affinity`（缺失按 `false`）、非负整数 `affinity_manual_epoch`（缺失按 `0`）与可选 `affinity_preferences` 对象（`last_resort_max_context_tokens` / `standard_max_context_tokens`）；这些字段 MUST NOT 改变 `config_schema_version`，旧 core 忽略并保持旧行为。
- 功能关闭时，**Core** MUST 停止使用与更新缓存、停止预热与 observe，但 MUST 保留本地缓存内容；控制面 MUST 保留全部绑定、停止失效推送与保留清理，并拒绝人工写操作。
- 功能关闭期间 chat/responses 请求 MUST 使用原有稳定候选顺序并记录 `affinity_source=disabled`；不参与亲和的 images/embeddings 请求保持 `null`。
- 重新启用后 MUST 继续使用既有绑定；绑定数据 MUST NOT 因关闭而删除。
- 旧 core 未声明能力时 MUST 继续服务；控制面 MUST 对其下发 `false`，且 MUST NOT 因亲和阻塞发布或权重切换。
- Inputs: 功能状态、core 能力声明、配置快照。
- Outputs: 一致的启用/关闭行为与可渐进升级的混跑。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-014 — 用量观测

- `usage_events` MUST 新增可空 `affinity_source`、可空整数 `affinity_epoch`、`affinity_generation`、可空 `affinity_upstream_id` 与可空 `affinity_previous_upstream_id`；缺失或未使用亲和时 MUST 为 `null`。
- `affinity_source` 在功能关闭且请求为 chat/responses 时 MUST 为 `disabled`，该优先级高于“没有亲和键”；不参与亲和的端点、没有亲和键或旧核心未产生该字段时 MUST 为 `null`；其他情况 MUST 只取 `fresh`、`exact`、`manual`、`fault_failover`、`temporary_failover` 或 `tier_preference` 之一。
- `affinity_upstream_id` MUST 表示首次尝试的绑定目标（精确桶或 fallback），MUST NOT 用终态上游替代；`fresh`、`fault_failover`、`tier_preference` 与 `disabled` 时 MUST 为空（故障接管与档位偏好切换首次尝试不使用绑定目标）。
- `affinity_previous_upstream_id` MUST 只在 `fault_failover` 时记录故障接管前的旧绑定目标（无论接管请求是否完成替换），其他来源 MUST 为空；Live 的切换展示 MUST 使用该字段或其等价的短时状态，MUST NOT 从已被覆盖的绑定行反推。
- `disabled` 时 `affinity_epoch` 与 `affinity_generation` MUST 为空；`fresh` 时 `affinity_generation` MUST 为空，但 MAY 携带 `affinity_epoch` 作为观察令牌。
- 控制面摄入 MUST 接受缺失字段，MUST NOT 因亲和字段拒绝整条事件；字段 MUST NOT 参与费用、权限或模型解析。
- Live 记录与请求详情 MUST 展示亲和来源与观察令牌；会话详情 MUST 展示 fallback、各模型精确桶、来源、`last_used_at` 与 **Binding epoch**。
- 指标 MUST 至少覆盖：缓存命中/缺失、负缓存命中、resolve 延迟与失败、observe 拒绝与冲突、预热行数与耗时、缓存条目数与驱逐数、失效推送失败数、`affinity_manual_unknown`。
- 日志、指标、审计与 demo 数据 MUST NOT 记录请求/响应正文、密钥、下游 Key 明文或真实上游地址；审计对 `prompt_cache_key` 做脱敏处理，界面可复用既有 Live 会话标识。
- Inputs: 请求终态、绑定状态、缓存统计。
- Outputs: 可解释每次请求亲和来源的持久字段、界面读数与指标。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-015 — Live 会话人工控制

- 亲和入口 MUST 仅在存在归一化 `prompt_cache_key` 与下游 Key 时可用；无 key 的请求 MUST NOT 进入 Live conversation 网格，因此不显示该入口。
- Live 工作集的会话详情 MUST 是可由 URL 直接打开的页面，路径 `/live/conversations/:downstreamKeyId/:encodedPromptCacheKey`；`encodedPromptCacheKey` 是归一化原始值的 URL 编码。
- 只要会话存在归一化 `prompt_cache_key` 与下游 Key，就 MUST 提供详情链接（仅 `.` 与 `..` 除外，它们无法作为路径段）；不设注册门槛，也不分成功/失败会话。
- 会话详情 MUST 提供“亲和”区域，展示该 **Affinity key** 的 fallback（目标、来源、更新时间）、各模型精确桶（目标、来源、generation、`last_used_at`）、目标上游名称、**Binding epoch**、**Effective affinity target** 与 **Affinity switch**；无 epoch 行、无 fallback 且无精确桶时 MUST 显示“待分配”，MUST NOT 因为缺少 epoch 行而拒绝深链。
- 会话详情 MUST 提供该会话的 scoped 调用记录区域；记录口径、分页与实时追加由实时主题定义，本主题只要求入口可达且不伪造亲和事实。
- 管理员 MUST 能绑定到现有上游、清除 fallback、执行完整 reset；绑定使用现有上游选择器，MUST NOT 允许输入任意 URL 或任意上游 ID。
- 详情页持有 `downstreamKeyId + prompt_cache_key` 时 MUST 能完成三种写操作，直接使用 4.2–4.4 的现有写接口。
- 功能关闭时详情 MAY 以只读方式展示既有绑定，但 MUST 显示关闭状态，并 MUST 禁用绑定、清除与 reset 操作。
- 危险操作 MUST 二次确认，并说明“绑定会覆盖该对话所有模型”“清除保留现有精确桶”“完整 reset 会删除全部亲和”三种影响范围。
- 操作成功后 MUST 刷新详情与相关缓存；失败 MUST 显示服务端错误，MUST NOT 伪造成功。
- 页面 MUST NOT 提供批量绑定、独立亲和事件页、历史对话搜索或跨会话亲和列表。
- Inputs: Live 会话身份、绑定 API、管理员确认。
- Outputs: 可深链的单会话亲和状态、调用记录入口与人工操作入口。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-016 — 安全与边界

- 亲和子系统 MUST NOT 保存或读取请求/响应正文、prompt 前缀、Authorization、上游密钥或下游 Key 明文。
- 原始 `prompt_cache_key` MUST 只用于绑定主键、内部 API、**Affinity rank**、管理寻址、用量字段与筛选、Live 会话键。
- 会话详情 URL 会出现在浏览器历史、Referer 与访问日志中；这是接受的取舍。访问日志与审计 MUST 对路径段脱敏，MUST NOT 记录完整值；详情页 MUST 禁止向外发送 Referer（`Referrer-Policy: no-referrer` 或等价策略）。
- 绑定快照接口（4.1）MUST NOT 回显原始 `prompt_cache_key`；记录接口返回的 `RequestSummary` 可以携带该字段（与 `GET /api/requests` 同构，已是既有行为），但页面已从自身 URL 持有该值，不依赖回显。
- 内部 resolve/observe/snapshot/invalidate 端点 MUST 使用现有控制面 Token、协议版本头与请求 ID 头认证；MUST NOT 对外暴露。
- 管理绑定 API MUST 使用管理员会话认证并写审计事实，记录操作者、脱敏后的亲和键标识、目标上游、旧 epoch 与新 epoch；MUST NOT 记录原始 key。
- 功能 MUST NOT 改变候选资格、Key 权限、模型解析、计费、用量归因、重试预算或出站代理选择；它只改变候选尝试顺序与绑定事实。
- Inputs: 内部与管理请求、审计写入。
- Outputs: 受限的数据面访问与可追溯的人工操作。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-017 — Live 亲和可见性

- 每个 Live conversation 的每个涉及模型 MUST 暴露 **Effective affinity target**：精确桶优先，否则 fallback，否则“待分配”；目标 MUST 解析为当前上游显示名，归档或缺失上游 MUST 显示为不可用；快照不可用时 MUST 暴露为“未知”，MUST NOT 冒充“待分配”或 `0`。
- 会话卡片 MUST 每个模型一个 chip；chip 可见文本 MUST 显示该模型的有效目标上游名；**Affinity switch** 瞬态例外，显示 `旧目标 → 新目标`（`fault_failover` 在旧目标可得时为 `旧绑定目标 → 新目标`，不可得时为 `绑定失效 → 新目标`），重复允许；顺序 MUST 按模型名升序；可访问描述（`sr-only` + `aria-describedby`）MUST 带模型名，chip MUST NOT 设置原生 `title`；无绑定显示“待分配”；会话有亲和键但没有任何模型亲和信息时 MUST 显示“无亲和信息”，MUST NOT 显示“待分配”（`affinity: null` 与 `[]` 必须区分）。
- 元数据区指针悬浮、点击/键盘激活 MUST 显示 popover，每模型一行，包含模型、有效目标与 **Affinity switch**；popover MUST NOT 使用 chip。
- **Affinity switch** MUST 只在自动精确桶目标与最近一次实际尝试不一致且来源为 `temporary_failover`、`fault_failover` 或 `tier_preference` 时显示；`temporary_failover` MUST 在下一次回到精确桶目标或成功换绑后的终态尝试后结束；`fault_failover` MUST 在旧目标可得时用旧绑定目标作为 `from`，并在绑定替换完成或下一次回到新绑定目标的终态尝试后结束；`tier_preference` MUST 使用当前绑定目标作为 `from`、本次实际上游作为 `to`，并在绑定替换完成或下一次回到新绑定目标的终态尝试后结束；旧目标不可得（`affinity_previous_upstream_id` 尚未捕获）时 MUST 使用“绑定失效 → new”警示；前端 MAY 最短展示 3 秒；fallback 与 `manual_seed` MUST NOT 显示切换。
- `fault_failover` 的旧绑定目标 MUST 来自用量事件的前置上游字段或短时切换状态，MUST NOT 从已被覆盖的绑定行反推；该字段尚未落地时按上一条回退为“绑定失效”。
- 上游卡片的亲和对话数 MUST 在 5 分钟工作集快照内按“至少一个模型的有效目标是该上游”的会话去重计数；同一会话 MAY 计入多个上游；fallback 算有效目标；无绑定不计；模型列表取去重集合。
- 所有亲和摘要 MUST 来自同一 tick 的 5 分钟工作集快照；会话与上游两个 topic MUST 发布同一 `captured_at`；上游计数 MUST NOT 依赖会话列表的 `limit` 或 `sort`；MUST NOT 为每张卡片单独 resolve，MUST NOT 把工作集外的历史绑定带入计数。
- 会话详情 URL MUST 使用 `(downstream_key_id, prompt_cache_key)`；该键用于绑定主键、内部 API、**Affinity rank**、管理寻址、用量筛选与 Live 会话键，MUST NOT 参与候选资格、计费或权限判断。
- 长列表 MUST 使用虚拟列表；MUST NOT 一次性挂载全部会话、模型或记录行。
- Inputs: 5 分钟工作集、绑定快照、上游目录、最近终态/在途尝试。
- Outputs: 每模型 chip、切换瞬态、上游亲和计数与可深链的会话详情。
- covers: `../../prd.md#fr-31-会话亲和`

### REQ-AFF-018 — 上下文长度档位移交

- 系统 MUST 提供两个全局、独立的 **Tier handover threshold**：`last_resort_max_context_tokens` 与 `standard_max_context_tokens`，单位 tokens，范围 10000–10000000，默认 100000 与 50000。
- 阈值 MUST 只作用于自动精确桶；`manual_seed`、fallback、`blocked`、`disabled`、**Fresh assignment** 与失败换绑 MUST NOT 受阈值影响。
- 判定 MUST 使用当前精确桶的 **Observed context tokens**；边界为 `<=`；观测缺失时 MUST 按 REQ-AFF-003 的旧行为回退。
- `last_resort` 在存在未故障的主力/普通候选且观测值不超过兜底阈值时 MUST 让位；`standard` 在存在未故障的主力候选且观测值不超过普通阈值时 MUST 升级；超过阈值时 MUST 保持原绑定。
- **Tier handover threshold** MUST NOT 覆盖 **Candidate fault**：故障候选 MUST NOT 被档位偏好提升；故障的自动精确桶目标 MUST 先按 REQ-AFF-006 让位，而不是按阈值保留。
- **Tier preference switch** MUST 保留观察令牌；完整成功后 MUST 改写自动精确桶；未完整成功时 MUST 保留原绑定。
- 阈值 MUST 通过增量可选快照字段 `affinity_preferences` 下发，不改变 `config_schema_version`；旧 core 忽略并保持旧行为。
- 控制面 MUST 在数据面设置 API 暴露两个阈值，支持部分更新、范围校验与审计；旧绑定没有观测值时 MUST 保留旧行为。
- Inputs: 精确桶、观测值、阈值、候选集合。
- Outputs: 保持绑定或档位偏好切换。
- covers: `../../prd.md#fr-31-会话亲和`

## Verification

### VER-AFF-001

- Method: 单元测试亲和键提取：根字段、别名、metadata、请求头、重复字段、空串、非字符串、超长、缺失；对图片与 embeddings 断言不启用。
- covers: `REQ-AFF-001`
- Pass condition: 只有规定来源生效，归一化一致，缺失时序列与旧行为逐字节一致。

### VER-AFF-002

- Method: 存储与解析测试：构造 fallback 与多个模型精确桶，断言精确优先、模型隔离、`manual_seed` 转换。
- covers: `REQ-AFF-002`
- Pass condition: 解析结果与来源正确，跨模型不串用。

### VER-AFF-003

- Method: 终态矩阵测试：非流式 2xx、流正常 EOF、流错误事件、首字节后中断、客户端取消、4xx；并覆盖并发首次成功。
- covers: `REQ-AFF-003`
- Pass condition: 只有完整成功创建或确认绑定；并发写入 first-success-wins；其他路径绑定不变。

### VER-AFF-004

- Method: 管理 API 与路由集成测试：绑定不存在的上游、绑定合法上游、目标模型不可路由、清除 fallback、完整 reset。
- covers: `REQ-AFF-004`
- Pass condition: 校验失败返回 `422`；绑定原子覆盖所有桶；fallback 不可路由返回 `503`；清除保留桶；reset 清空并推进 epoch。

### VER-AFF-005

- Method: 确定性排序测试：同一输入在不同 core、不同配置数组顺序、不同进程重启下比较尝试序列；绑定失败后的剩余顺序。
- covers: `REQ-AFF-005`
- Pass condition: 序列完全一致；绑定目标首次尝试；不同对话分布稳定且不依赖权重。

### VER-AFF-006

- Method: 失败矩阵测试：目标从候选集合移除、目标仍在但连接失败、429/5xx、其他候选成功、客户端取消；候选故障窗口内的候选不被提升、故障绑定覆盖阈值、客户端错误不写窗口、完整成功或过期后恢复。
- covers: `REQ-AFF-006`
- Pass condition: 只有候选集合外失败触发换绑；候选内失败不改写；来源字段与状态一致；故障候选排在健康候选之后且不被档位偏好提升；客户端错误不产生窗口；完整成功或过期后恢复。

### VER-AFF-007

- Method: 缓存测试：容量与字节上限、LRU 淘汰、负缓存 60 秒、命中不调用 API、epoch 变化清空。
- covers: `REQ-AFF-007`
- Pass condition: 有界、无落盘、命中零 API 调用、失效后重新回源。

### VER-AFF-008

- Method: 内部 API 契约测试：resolve 只读、observe CAS 的 epoch/generation 组合、correction、`last_used_at` 节流。
- covers: `REQ-AFF-008`
- Pass condition: 所有非法写入被拒绝并返回当前快照；合法写入幂等；节流不阻止创建与替换。

### VER-AFF-009

- Method: 预热测试：分页边界、人工优先、10,000 行/16 MiB/5 秒预算、API 不可用启动、epoch 变化中断。
- covers: `REQ-AFF-009`
- Pass condition: readiness 不被阻塞；预算生效；恢复到新 epoch 后重试。

### VER-AFF-010

- Method: 失效测试：人工绑定后推送成功/失败、配置 epoch 变化、observe 返回 `stale_epoch`。
- covers: `REQ-AFF-010`
- Pass condition: 三条路径都能清除旧缓存；旧观察不能复活旧绑定；自动绑定不推进全局 epoch。

### VER-AFF-011

- Method: 故障注入：resolve 超时、observe 队列满、控制面下线后恢复。
- covers: `REQ-AFF-011`
- Pass condition: 请求继续并返回正常结果；不伪造绑定；恢复后缓存重新收敛。

### VER-AFF-012

- Method: 保留测试：31 天前自动桶、长期人工 fallback、fallback 清除后的 `manual_seed`、删除上游。
- covers: `REQ-AFF-012`
- Pass condition: 只清理符合条件的自动桶；人工状态保留；无悬空引用。

### VER-AFF-013

- Method: 功能与能力矩阵：声明/未声明能力的 core、功能开关往返、旧 core 混跑。
- covers: `REQ-AFF-013`
- Pass condition: 只有声明能力的 core 收到 `true`；关闭保留数据且恢复稳定顺序；旧 core 不影响发布。

### VER-AFF-014

- Method: 用量 schema 与界面测试：七种来源、缺失字段、拒绝非法枚举、Live/详情展示与指标；构造 `fault_failover` 事件验证 `affinity_previous_upstream_id` 写入与展示。
- covers: `REQ-AFF-014`
- Pass condition: 字段可空且向后兼容；来源可解释；`fault_failover` 旧目标可观测且其他来源为空；无敏感数据。

### VER-AFF-015

- Method: Web 测试与浏览器流程：直接打开含编码原始 key 的 URL、刷新恢复；分别验证仍有工作集条目和已离开工作集的会话；绑定、清除、reset、失败回显、二次确认与调用记录入口。
- covers: `REQ-AFF-015`
- Pass condition: 含全失败、从未 observe 的会话也能打开详情；详情可恢复；离开工作集后三种写操作仍可用；三种操作语义与确认文案正确；无批量入口；失败不伪造成功。

### VER-AFF-016

- Method: 安全扫描与审计检查：搜索内部端点暴露、日志与指标标签、管理审计记录；扫描查询 URL、Referer、访问日志与 `Referrer-Policy`。
- covers: `REQ-AFF-016`
- Pass condition: 内部端点需要控制面 Token；公开输出无正文或密钥；访问日志与审计无完整 `prompt_cache_key`；`Referrer-Policy` 阻止外泄；4.1 绑定快照不回显原始 key（4.5 记录接口按既有 `RequestSummary` 行为允许携带）。

### VER-AFF-017

- Method: 构造多模型会话、重复上游、精确桶/fallback/待分配、归档上游、无 epoch 行会话、temporary/fault failover、tier preference 与工作集外绑定；检查 chip、popover、切换态与上游计数。
- covers: `REQ-AFF-017`
- Pass condition: chip 可见文本只含上游名（`Affinity switch` 例外：`旧目标 → 新目标`，旧目标不可得时为 `绑定失效 → 新目标`）且按模型名排序、popover 每模型一行、归档上游显示不可用、无 epoch 行显示待分配、快照不可用显示未知且 `affinity: []` 显示无亲和信息、切换只在自动 failover 或 tier preference 出现、fallback/manual_seed 不切换、上游计数按 5 分钟快照去重且允许重叠、长列表虚拟化。

### VER-AFF-018

- Method: 单元与集成测试：阈值边界（等于允许、+1 保持）、缺失观测、手动绑定、blocked/disabled、兜底→普通/主力、普通→主力、设置 API 校验与快照下发；候选故障窗口内的候选不被提升，故障绑定覆盖阈值，并在完整成功或过期后恢复。
- covers: `REQ-AFF-018`
- Pass condition: 等于阈值允许、超过保持；缺失回退旧行为；手动/禁入/关闭不受影响；设置与快照一致；候选故障窗口内的候选不被提升，故障绑定覆盖阈值，并在完整成功或过期后恢复。

## Related ADRs

- [ADR 0030](../../adr/0030-conversation-affinity-bindings.md)
- [ADR 0046](../../adr/0046-context-length-affinity-tier-preference.md)
- [ADR 0048](../../adr/0048-candidate-fault-overrides-tier-preference.md)

## Visual Evidence

- ![亲和档位偏好设置](./assets/affinity-preferences.png)
- ![上游档位弹层](./assets/upstream-tier-popover.png)

## References

- `./contracts/affinity.md`
- `./IMPLEMENTATION.md`
- `./HISTORY.md`
- `../../prd.md`
- `../../protocol.md`
- `../../architecture.md`
