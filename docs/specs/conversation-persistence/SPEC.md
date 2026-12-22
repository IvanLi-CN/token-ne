# 持久化会话

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: token-ne 的「会话」一直是实时工作集视图：`(downstream_key_id, prompt_cache_key)` 聚合只覆盖在途与最近 5 分钟终态事件，全部状态在控制面内存，离开窗口即消失，也不存在历史会话页。运维需要一个跨窗口、可深链、可检索的持久会话实体，用来回答「某个 OMP 会话做过什么、现在在做什么」。
- In scope: 持久会话实体与唯一键、网关终态摄入的增量维护、可选 OMP 插件上报的会话元数据与关联、会话状态机、持久列表与详情 API、`live.sessions` SSE 话题、插件分发与最小权限、保留期与隐私边界。
- Out of scope: 请求/响应正文、prompt 或文件内容归档、会话回放、亲和绑定语义与选路（由 `conversation-affinity` 拥有）、工作集实时视图与亲和摘要本身（由 `realtime-dashboard` 拥有）、从客户端会话 JSONL 回灌历史。

## Terms and Interfaces

- **Conversation**（持久会话）：由 `(downstream_key_id, session_key)` 唯一标识的持久实体，跨请求与时间窗口存在，保存网关用量计数与可选客户端元数据。
- **Session key**（会话键）：沿用 `usage_events.prompt_cache_key` 的归一化值——显式 `prompt_cache_key`/`sticky_key` 及其请求头优先，均缺失时回退请求头 `x-session-id`；trim、空串视为缺失、超过 256 字符截断。两者均缺失的请求不属于任何会话。
- **Conversation report**（会话报告）：OMP 插件上报的客户端元数据快照，按 `omp_session_id` 寻址，只含元数据。
- **Metadata linkage**（元数据关联）：报告能落到会话行的条件——存在某 `(downstream_key_id, session_key)` 行，且其 `session_key` 等于该 OMP 会话发送的 `X-Session-Id`。客户端显式发送了与 `X-Session-Id` 不同的 `prompt_cache_key` 时，网关无法从会话键反推 `X-Session-Id`，该场景归类为「无 OMP 元数据」而不是「元数据未关联」。
- **Conversation status**（会话状态）：`active`、`idle`、`ended`、`unknown`；只有插件上报，或已合并插件报告的会话明确超时，才能把会话判为 `ended`。
- **Derived status**（推断状态）：没有插件时按最近请求时间得到的 `active`/`idle`/`unknown`，界面 MUST 标为推断而非实测。
- Interface: `GET /api/conversations`、`GET /api/conversations/{downstream_key_id}/{session_key}`、`POST /api/conversation-reports`、SSE 话题 `live.sessions`、前端路由 `/live/sessions` 与 `/live/conversations/:downstream_key_id/:session_key`。

## Requirements

### REQ-CONV-001

- 系统 MUST 把会话持久化为独立实体，唯一键为 `(downstream_key_id, session_key)`；MUST NOT 跨下游 Key 合并会话，也 MUST NOT 把不同 `session_key` 合并。
- 会话行 MUST 记录来源 `source`（`gateway` 表示仅由网关用量派生，`omp` 表示已合并插件报告）、首次/最近请求时间、首末活动时间与创建时间。
- 会话行 MUST NOT 保存请求/响应正文、prompt、文件内容或凭据；标题与路径按 REQ-CONV-010 的隐私规则存储。
- Inputs: 归一化 `prompt_cache_key`、`downstream_key_id`、用量终态事件。
- Outputs: 唯一且按 Key 隔离的持久会话行。

### REQ-CONV-002

- 网关 MUST 在写入 `usage_events` 的同一摄入事务内增量维护会话行：首见时创建并写 `started_at`、`first_request_at`；每次终态累加 `requests`、`success_requests`、`failure_requests`、token 分项与 `cost_usd`；每次事件更新 `last_request_at` 与 `last_activity_at`。
- 摄入 MUST 按 `event_id` 幂等：重放或重复投递 MUST NOT 重复累加计数或改变 `first_request_at`。
- 终态失败 MUST NOT 回滚会话累计计数；`cost_usd` 为未知时 MUST 保持 `null` 并单独计数，MUST NOT 折算为 0。
- Inputs: `usage_events` 终态行、摄入事务。
- Outputs: 与会话一致的累计计数与时间边界。

### REQ-CONV-003

- `POST /api/conversation-reports` MUST 只接受 `Authorization: Bearer` 的 System API Key，且该 Key MUST 拥有 `conversations:write` scope；请求体 MUST 是元数据 JSON，MUST NOT 接受或转存任何 prompt、响应正文或文件内容字段。
- 服务端 MUST 限制单请求体大小（默认 64 KiB）与每 Key 上报速率，超限 MUST 返回结构化错误且不写入。
- 报告 MUST 按 `omp_session_id` 保存为最新快照；同一 `omp_session_id` 的后续报告 MUST 覆盖上一份，MUST NOT 累积重复字段。
- Inputs: System API Key、元数据报告体。
- Outputs: 已暂存的报告快照，或结构化拒绝。

### REQ-CONV-004

- 报告 MUST 先按 `omp_session_id` 暂存；只有当存在 `(downstream_key_id, session_key)` 且 `session_key` 等于该报告的 `omp_session_id`（即该 OMP 会话请求携带的 `X-Session-Id`）时，服务端 MUST 把元数据合并进所有匹配行，并把 `source` 置为 `omp`、写入 `plugin_reported_at`。
- 报告 MUST NOT 单独创建会话行：没有命中任何用量行时 MUST 只保留暂存，直到窗口/保留期过期；无任何请求的 OMP 会话 MUST NOT 出现在会话列表。
- 同一 OMP 会话命中多个下游 Key 的会话行时 MUST 向每一行合并，MUST NOT 只取其中一个。
- 当 `session_key` 为规范 UUID 且存在同键暂存报告但尚未合并时，会话详情 MUST 显示「元数据未关联」；其他未收到报告或显式键不同源的情况 MUST 显示「无 OMP 元数据」，MUST NOT 伪造标题或状态。
- Inputs: 暂存报告、会话行、`omp_session_id`（对应请求的 `X-Session-Id`）。
- Outputs: 已关联的会话元数据，或明确的未关联状态。

### REQ-CONV-005

- 状态机 MUST 为：有插件心跳或最近请求时为 `active`；超过 `CONVERSATION_IDLE_AFTER_MINUTES`（默认 5）无活动为 `idle`；插件上报 `session_shutdown` 直接为 `ended`，已合并插件报告（`source=omp`）的会话超过 `CONVERSATION_END_AFTER_MINUTES`（默认 30）无活动为 `ended`。
- 没有插件时 MUST 只产生推断状态（`active`/`idle`/`unknown`），MUST NOT 推断为 `ended`；缺少有效活动时间或状态不可判定时 MUST 使用 `unknown`；推断状态 MUST 在界面标注为推断。
- 状态推进 MUST 由既有计划任务或事件驱动，MUST NOT 依赖前端轮询计算。
- Inputs: 插件报告、请求时间、计划任务。
- Outputs: 单调合理、可解释的会话状态。

### REQ-CONV-006

- `GET /api/conversations` MUST 支持按时间范围、`status`、`source`、模型与自由文本检索过滤，按最近活跃、费用、Token、创建时间排序，并返回游标分页；每页条数 MUST 为 20/50/100。
- 列表项 MUST 至少含会话键、`status`、`source`、标题、模型、聚合用量（请求/成功/失败、token 分项、`cost_usd`）、首末活动时间与每模型亲和摘要；亲和摘要 MUST 与工作集快照同 tick，快照不可用时 MUST 返回 `null` 表示未知。
- 未知值 MUST 返回 `null`，MUST NOT 返回 0 或伪造值。
- Inputs: 过滤与排序参数、游标。
- Outputs: 可稳定分页的持久会话列表。

### REQ-CONV-007

- `GET /api/conversations/{downstream_key_id}/{session_key}` MUST 返回单个会话的详情；已关联时 MUST 包含 `omp` 元数据对象（身份、状态、模型、上下文占用、agent 类型与名称、标题、目录基名等按上报值透传），未关联时 MUST 标明缺失；只有 `metadata_linkage=unlinked` 表示同键暂存报告尚未命中用量行，`none` 表示没有可关联的报告。
- 详情页的 scoped 调用记录 MUST 复用既有亲和记录接口 `GET /api/affinity-bindings/{downstream_key_id}/{encodedPromptCacheKey}/requests`，MUST NOT 另建历史检索入口。
- 详情 URL MUST 与既有 `/live/conversations/:downstream_key_id/:session_key` 一致，并 MUST 保持 `no-referrer` 等既有原始键保护。
- Inputs: 路径中的会话键、亲和记录接口。
- Outputs: 可深链、可刷新恢复的会话详情。

### REQ-CONV-008

- 系统 MUST 提供 SSE 话题 `live.sessions`，订阅时先发送持久会话列表快照，再发送增量帧；帧 MUST 复用既有 Live channel 的 `snapshot|replay|live|unavailable`、游标与心跳语义。
- `live.sessions` MUST NOT 改变 `live.conversations` 的工作集语义：后者仍只描述在途与最近 5 分钟，二者 MUST 可同时订阅。
- 单个话题失败 MUST 只以 `unavailable` 帧表达，MUST NOT 影响其他话题。
- Inputs: 持久会话写入、Live channel、游标。
- Outputs: 与持久列表一致的实时增量。

### REQ-CONV-009

- OMP 侧能力 MUST 作为可选插件分发：包 MUST 是带 `package.json#omp.extensions` 的扩展模块；当前发布 MUST 可通过仓库 marketplace 安装（仓库提供 `.omp-plugin/marketplace.json`），本地开发 MAY 使用 `omp plugin link` 加载；`omp plugin install` 的独立发布路径不作为当前版本门禁。
- 插件 MUST 使用宿主托管定时器（`ctx.setInterval`/`ctx.setTimeout`）做心跳，MUST NOT 使用裸定时器；上报 MUST 走有界队列与退避重试；`session_shutdown` 的 `ended` 上报 MAY 走有界 best-effort 直接发送，受 shutdown 预算限制；任一失败 MUST NOT 阻塞或中断会话。
- 插件 MUST 从插件设置读取网关地址与 System API Key（Key 标记为 secret），MUST NOT 把 Key 写入 URL、日志或诊断信息；设置未提供时 MAY 回退环境变量 `TOKENNE_URL`/`TOKENNE_SYSTEM_API_KEY`，插件设置优先于环境变量。
- 插件 MUST 在报告中携带版本字段供服务端兼容演进；未知字段服务端 MUST 忽略而非拒绝。
- Inputs: 插件安装、会话事件、插件设置。
- Outputs: 稳定、失败隔离的元数据上报。

### REQ-CONV-010

- 插件上报字段 MUST 限于以下白名单：`omp_session_id`、客户端名与版本（`client_name`、`client_version`）、标题与标题来源、路径基名与项目标签、agent 类型与名称、模型与 provider、思考等级、状态、开始/最近活动/结束时间、上下文占用与窗口（`metadata.context_used`/`context_window`）；MUST NOT 上报其他字段。
- 标题上报 MUST 默认关闭（`report_title=false`）；开启后 MUST 只上报用户显式设置的标题，自动标题 MUST 跳过。路径 MUST 默认只上报基名；插件 MUST 提供 `enabled` 总开关、关闭标题与关闭路径。
- 插件 MUST NOT 上报 prompt、响应正文、工具输出、文件内容或凭据。
- Inputs: 会话头、`ExtensionContext`、插件设置开关。
- Outputs: 符合隐私边界的元数据报告。

### REQ-CONV-011

- `conversations:write` MUST 是最小化 scope，MUST 只授权报告端点，MUST NOT 授予会话读取、上游写或核心控制权限；服务端 MUST 在既有 System API Key Bearer 豁免规则下校验来源。
- 报告端点 MUST 有请求体上限与速率限制；会话读接口 MUST 走管理员会话认证，MUST NOT 对 System API Key 开放。
- 服务端 MUST NOT 在 URL、访问日志或审计中记录原始会话键以外的敏感字段；会话键的日志脱敏 MUST 沿用实时详情的既有约定。
- Inputs: System API Key、管理员会话、请求体。
- Outputs: 最小权限、可审计的读写边界。

### REQ-CONV-012

- `conversations` 与报告暂存 MUST 纳入既有归档/保留语义：默认保留 `CONVERSATION_RETENTION_DAYS`（30 天，可配置），过期清理 MUST 由既有计划任务执行。
- 清理 MUST 级联删除报告暂存与不再引用的行，MUST NOT 删除仍被引用或在保留期内的数据。
- 会话计数 MUST 独立于 `usage_events` 保留期：`usage_events` 被清理后，保留期内的会话行 MUST 仍能显示其累计用量。
- Inputs: 保留配置、计划任务。
- Outputs: 可配置、可清理、计数不丢失的会话存储。

### REQ-CONV-013

- 本主题 MUST 取代 `realtime-dashboard` 中「会话只在内存、只来自工作集、无历史会话」的相关子句与 `navigation-ia` 中「会话仍只来自在途与最近 5 分钟」以及新增页面不新增 SSE topic、会话不增加历史检索的相关限制（完整被取代条款见 `./HISTORY.md`）；工作集实时视图本身 MUST 保留为「实时」范围。
- 未安装插件的部署 MUST 表现为仅网关派生的持久会话（`source=gateway`），MUST NOT 出现额外必需配置、附加网络请求或行为变化。
- 既有会话详情 URL、亲和链路、工作集话题与 `usage_events.prompt_cache_key` 语义 MUST 保持不变。
- Inputs: 旧契约、既有 URL 与 API。
- Outputs: 可渐进的取代关系与向后兼容。

## Verification

### VER-CONV-001

- Method: 迁移与存储集成测试（新增 `conversations`、报告暂存表与唯一约束）。
- covers: `REQ-CONV-001`
- Pass condition: 同 `(downstream_key_id, session_key)` 只产生一行；不同 Key 或不同 `session_key` 不合并；行内不含正文类字段。

### VER-CONV-002

- Method: 摄入事务与重放测试（重复投递同一 `event_id`，含 `cost_usd=null` 事件）。
- covers: `REQ-CONV-002`
- Pass condition: 计数与 token 只累加一次；`first_request_at` 不被覆盖；未知成本保持 `null` 且有未知计数。

### VER-CONV-003

- Method: 报告端点契约测试（scope 缺失/错误、超大请求体、超速率、正文类字段）。
- covers: `REQ-CONV-003`
- Pass condition: 无 `conversations:write` 返回未授权；超限返回结构化错误且无写入；正文类字段被拒绝；同一 `omp_session_id` 后报覆盖前报。

### VER-CONV-004

- Method: 关联测试（报告先于请求、报告晚于请求、多下游 Key、无请求会话）。
- covers: `REQ-CONV-004`
- Pass condition: 先到的报告在用量到达后自动合并；多 Key 均被合并；无请求的 OMP 会话不建行；同键暂存报告未命中时详情显示「元数据未关联」，显式键不同源时显示「无 OMP 元数据」。

### VER-CONV-005

- Method: 状态机测试（心跳、idle 阈值、shutdown、超时、无插件）。
- covers: `REQ-CONV-005`
- Pass condition: 各阈值边界产生 `active`/`idle`/`ended`；无插件时不会出现 `ended`；推断状态被标注。

### VER-CONV-006

- Method: 列表 API 与 Web 页面测试（过滤、排序、分页、未知值）。
- covers: `REQ-CONV-006`
- Pass condition: 过滤与排序生效；分页条数只接受 20/50/100；游标分页稳定无重复；亲和摘要与工作集快照同 tick；未知值显示 `—` 而非 0；亲和快照不可用显示未知。

### VER-CONV-007

- Method: 详情 API 与深链测试（已关联/未关联、刷新恢复、scoped 记录）。
- covers: `REQ-CONV-007`
- Pass condition: 已关联返回 `omp` 对象，未关联标明缺失；直接打开 URL 可恢复；记录来自既有亲和记录接口。

### VER-CONV-008

- Method: Live channel 话题测试（`live.sessions` 快照/增量/不可用，与 `live.conversations` 并存）。
- covers: `REQ-CONV-008`
- Pass condition: 快照与增量一致可恢复；单话题失败只发 `unavailable`；工作集话题行为不变。

### VER-CONV-009

- Method: 插件包加载与失败隔离测试（marketplace 加载、托管定时器、队列退避、shutdown best-effort、Key 不泄漏）。
- covers: `REQ-CONV-009`
- Pass condition: 插件可由仓库 marketplace 加载；上报失败不影响会话；`session_shutdown` 的 ended 上报受有界预算约束；日志/URL/诊断中无 Key。

### VER-CONV-010

- Method: 报告字段白名单与隐私测试（默认标题/路径策略、`enabled` 总开关）。
- covers: `REQ-CONV-010`
- Pass condition: 默认不发标题、只发路径基名；开启标题后只发用户显式标题；关闭开关后不发对应字段；扩展 `metadata` 仅含 `context_used`/`context_window`；正文类字段不会被构造。

### VER-CONV-011

- Method: 权限边界与脱敏测试（缺少/错误 scope、System API Key 访问读接口、日志/审计检查）。
- covers: `REQ-CONV-011`
- Pass condition: 无 `conversations:write` 的报告请求返回未授权；System API Key 访问 `GET /api/conversations` 与详情被拒；管理员会话可读；URL、访问日志与审计中不出现原始敏感字段，会话键脱敏沿用既有约定。

### VER-CONV-012

- Method: 保留与清理测试（保留期内不删、过期级联、`usage_events` 清理后计数仍在）。
- covers: `REQ-CONV-012`
- Pass condition: 清理严格按保留期与引用关系；保留期内会话仍显示累计用量。

### VER-CONV-013

- Method: 兼容性检查（无插件部署行为、旧 URL/API 回归、跨 spec 引用一致性）。
- covers: `REQ-CONV-013`
- Pass condition: 无插件时只出现网关派生会话；旧详情 URL 与亲和链路通过回归；被取代条款已在对应 spec 标注。

## Related ADRs

- [ADR 0032：OMP 会话头作为会话亲和最后回退](../../adr/0032-omp-session-header-affinity.md)
- [ADR 0055：会话改为持久化实体，OMP 元数据由可选插件补入](../../adr/0055-persist-conversations-as-durable-entities.md)

## Visual Evidence

- None

## References

- `../realtime-dashboard/SPEC.md`
- `../conversation-affinity/SPEC.md`
- `../navigation-ia/SPEC.md`
- `../archive-and-retention/SPEC.md`
- `./IMPLEMENTATION.md`
- `./HISTORY.md`
