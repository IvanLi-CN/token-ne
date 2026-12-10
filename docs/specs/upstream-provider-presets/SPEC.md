# 上游厂商预设

> 本文件是主题的长期需求契约。实现覆盖、交付进度写在 `IMPLEMENTATION.md`；生命周期与变更背景写在 `HISTORY.md`。

## Related ADRs

- [ADR 0048：上游厂商预设是控制面数据，不是 per-provider 代码](../../adr/0048-upstream-provider-presets-are-data.md)

## Context and Scope

- Context: 新建或迁移上游时，管理员需要手工知道每个厂商的 Base URL、认证方式、线协议、端点路径、会话头和参数差异。sub2api 用 Platform + Account Mode + API Protocol，CLIProxyAPI 用 `openai-compatibility` Provider Group，AxonHub 用 Channel Type + per-provider transformer；前两者接近数据驱动，后者把厂商差异写进 core。token-ne 的目标是让下游只发标准 OpenAI 请求，由网关吸收厂商差异，同时避免为每个厂商维护一份 core 代码。
- In scope: 控制面预设目录与版本；上游编辑器的厂商选择、预设应用、Edited state、Base URL 自动填充与替换动作；预设字段持久化与管理 API；core 侧请求头覆盖、请求体默认值、声明式重写操作、端点路径覆盖和会话头派生；安全校验、能力协商、审计、迁移与滚动升级；OpenAI Chat Completions 与 OpenAI Responses 两种下游/上游线协议。
- Out of scope: Anthropic Messages、Gemini 原生协议、Azure `api-version` 与 `api-key` 组合、OAuth 账号池、订阅额度模型、自动健康评分、per-provider Go transformer、要求下游客户端新增 header、UA、session ID 或参数。
- Compatibility: 已有上游没有 `provider_preset` 时保持有效并显示为自定义；预设是保存时的模板，不随目录更新回溯修改已保存上游；旧 core 未声明对应 capability 时，控制面不得把新字段发布给该 core，保存返回 `409 core_feature_unavailable`；预设目录更新只增加目录版本，不需要重新发布 Web。

## Terms and Interfaces

- **Upstream provider preset**（上游厂商预设）：控制面维护的一组具名、可版本化的上游连接与兼容性模板，包含 Base URL、认证、线协议、端点路径、请求头、请求体默认值、重写操作和会话头。预设只在上游编辑器中应用；保存后上游持有的是具体字段，不是对预设的实时引用。_Avoid_: Provider, channel, adapter。
- **Preset catalog**（预设目录）：控制面拥有的预设集合及其单调版本；`GET /api/upstream-providers` 返回 `version` 与 `data`。_Avoid_: Provider list, static config。
- **Preset application**（预设应用）：把选中预设写入上游编辑器中空值或未编辑字段的动作；不覆盖用户已编辑字段，不写 API Key、名称和档位。_Avoid_: Sync, import。
- **Edited state**（已编辑状态）：每个编辑器预设字段（`base_url`、`auth_style`、`wire_protocol`、`compatibility`）的 UI 会话内状态；`compatibility` 作为一个 JSON 字段整体维护。表示用户对该字段发生过值变更；聚焦、失焦本身不设置；预设填充和“替换为预设”清除。_Avoid_: Touched, dirty flag。
- **Base URL auto-fill**（地址自动填充）：厂商切换时，若 **Upstream base URL** 为空（trim 后）或未编辑，则写入预设 Base URL；只在厂商切换时发生，不在输入过程中发生。_Avoid_: Default URL, overwrite。
- **Base URL replace action**（地址替换动作）：当选中预设且当前 Base URL 规范化后与预设不同，Base URL 字段旁显示的小型文本按钮；点击后用预设值替换并清除 Edited state。_Avoid_: Reset form, force apply。
- **Compatibility override**（兼容覆盖）：预设写入上游并由 core 在出站请求上执行的一组通用字段，包括请求头、请求体默认值、重写操作、变换选项、端点路径和会话头；不包含 per-provider 代码。_Avoid_: Transformer, middleware。
- **Endpoint path override**（端点路径覆盖）：按端点种类（chat completions、responses、embeddings、images）替换默认 `/v1/...` 追加路径的预设字段。_Avoid_: Base URL rewrite, route。
- **Session header**（会话头）：由 core 从现有会话亲和键派生并写入上游请求的 header；不要求下游客户端发送。_Avoid_: Client session header, downstream header。
- Interfaces: 管理 API `GET /api/upstream-providers`、`POST/PUT /api/upstreams`；core 配置快照与 `/internal/v1/meta` capability；Web 上游编辑器；core 出站请求构造。

## Requirements

### REQ-UPP-001 — 预设目录

- 控制面 MUST 拥有唯一、版本化的 **Preset catalog**；目录是预设字段的权威来源，Web 不得内置第二份可编辑预设。
- `GET /api/upstream-providers` MUST 返回 `version`（单调递增整数）与 `data`（预设数组）；任一预设新增、删除或字段变化 MUST 增加 `version`。
- 每个预设 MUST 至少包含：稳定 `id`（kebab-case）、`label`、`base_url`、`auth_style`、可选 `wire_protocol`、可选 `compatibility`（`endpoint_paths`、`request_headers`、`body_defaults`、`rewrite_ops`、`transform_options`、`session_header`）、可选 `docs_url`、可选 `test_model`、可选 `required_capabilities`。`test_model` 只用于编辑器测试连接的默认模型，不参与路由。
- 预设 MUST NOT 包含 API Key、Cookie、Authorization 或其他秘密值；`compatibility.request_headers` 只允许非敏感、网关生成的值。
- 预设 `id` MUST 稳定；删除预设 MUST NOT 使已有上游失效，已有上游保留 `provider_preset` 与具体字段。
- Inputs: 控制面预设表；Outputs: 带版本的目录响应。
- Acceptance: 修改任一预设后 `version` 增加；Web 不重新构建即可看到新目录。

### REQ-UPP-002 — 厂商选择与预设应用

- 上游编辑器 MUST 在连接字段之前显示厂商预设选择器；选项为目录预设加“自定义”。
- 选中预设后，编辑器 MUST 立即执行 **Preset application**；不得要求再点击“应用预设”。
- Preset application MUST 只写入空值（trim 后）或 **Edited state** 为假的字段；MUST NOT 覆盖已编辑且非空的字段。
- Preset application MUST NOT 写入 `api_key`、上游名称和上游档位。
- 连接被锁定时（例如 HUB Companion 注入并固定连接），厂商选择器 MUST 禁用；不得自动填充或执行替换动作。
- 选中“自定义” MUST 清除 `provider_preset` 关联，MUST NOT 修改任何字段值。
- 编辑器 MUST 展示预设将写入的字段摘要和 `docs_url`；字段被保留时 MUST 提示“已编辑字段不会被覆盖”。
- Inputs: 选中的预设、当前字段值、Edited state；Outputs: 更新后的表单值与预设关联。
- Acceptance: 新上游选择 OpenRouter 后 Base URL、认证和线协议按预设填充；API Key 仍为空；摘要列出写入字段。

### REQ-UPP-003 — Edited state

- 每个编辑器预设字段（`base_url`、`auth_style`、`wire_protocol`、`compatibility`）MUST 独立维护 **Edited state**；`compatibility` 作为一个 JSON 字段整体维护。只有用户发起的值变更（输入、粘贴、删除、清空）才把它置为真。
- 聚焦、失焦、Tab 切换 MUST NOT 改变 Edited state。
- 预设自动填充和“替换为预设” MUST 把对应字段的 Edited state 置为假。
- 编辑器打开时，非空初始值（已有上游保存值、草稿预填值）MUST 视为已编辑并受保护；空初始值 MUST 视为未编辑。
- Edited state MUST 只存在于当前编辑器会话，不写入 API、数据库或 core 快照。
- Inputs: 用户事件、预设应用、替换动作、初始值；Outputs: 每个字段的布尔状态。
- Acceptance: 打开已有上游后不编辑 Base URL，选择预设不会覆盖它；手动输入一次后状态为已编辑。

### REQ-UPP-004 — Base URL 自动填充

- 厂商切换时，若 **Upstream base URL** 输入框 trim 后为空，或该字段 Edited state 为假，则 core 编辑器 MUST 用预设 `base_url` 自动填充。
- 若 Base URL 已编辑且非空，厂商切换 MUST 保留当前值。
- 自动填充 MUST 只发生在厂商切换或显式替换动作；MUST NOT 在用户输入过程中实时覆盖。
- 自动填充后 MUST 把 Base URL 的 Edited state 置为假，使下一次厂商切换可以再次覆盖。
- 其他编辑器预设字段（`auth_style`、`wire_protocol`、`compatibility`）MUST 使用同一规则；`compatibility` 整体视为一个字段；`api_key`、名称、档位除外。
- Inputs: 厂商切换、当前 Base URL、Edited state、预设值；Outputs: 填充后的 Base URL 与状态。
- Acceptance: 空字段切换厂商即填充；手动编辑后切换厂商保留；再次切换时若未编辑则覆盖。

### REQ-UPP-005 — Base URL 替换动作

- 当已选中预设、连接未被锁定、且当前 Base URL 规范化后与预设 `base_url` 不同（包括空值）时，编辑器 MUST 在 Base URL 字段旁显示小型文本按钮“替换为预设”。
- 规范化比较 MUST 至少 trim 首尾空白、移除末尾 `/`、移除末尾完整 `/v1` 段；仅这些差异 MUST NOT 显示按钮。
- 点击按钮 MUST 把 Base URL 替换为预设值、把 Edited state 置为假，并通过 `aria-live` 区域播报替换结果。
- 当前值与预设规范化后相同时 MUST 隐藏按钮；未选中预设或连接锁定时 MUST NOT 显示。
- 按钮 MUST 可通过键盘操作，且不得触发表单提交。
- Inputs: 选中预设、当前 Base URL、锁定状态；Outputs: 替换后的值、状态与可访问性播报。
- Acceptance: 手动把地址改成其他厂商后按钮出现；点击后恢复预设值；`https://api.openai.com/v1/` 与 `https://api.openai.com` 不显示按钮。

### REQ-UPP-006 — 已有上游与草稿保护

- 编辑已有上游时，保存的非空字段 MUST 视为已编辑并受保护；选择厂商 MUST NOT 覆盖它们。
- 从 HUB Companion 或其他入口带入的非空草稿值 MUST 同样受保护；空草稿值按未编辑处理。
- 显式覆盖已有 Base URL 的唯一 UI 路径 MUST 是清空字段后重新选择厂商，或点击“替换为预设”；其他编辑器预设字段通过清空后重新选择或显式重置动作覆盖。
- 已有上游保存的 `provider_preset` 已知时 MUST 回显对应预设；未知或 `null` 时 MUST 显示“自定义/未知预设”，保留全部具体字段，并允许在不改变 `provider_preset` 的情况下保存。
- Inputs: 已有上游/草稿、预设目录；Outputs: 受保护的表单与正确的预设回显。
- Acceptance: 打开已有上游选择新厂商，Base URL 不变且出现替换按钮；保存后 `provider_preset` 更新但地址保持原值，除非用户点击替换。

### REQ-UPP-007 — 持久化与管理 API

- 上游实体 MUST 增加可空 `provider_preset`（字符串，稳定预设 id）与可选 `compatibility` 对象；`compatibility` 包含 `endpoint_paths`、`request_headers`、`body_defaults`、`rewrite_ops`、`transform_options`、`session_header`。
- `provider_preset` MUST 只是管理面元数据；core MUST 忽略它，路由、计费、目录同步和用量归因不得依赖预设 id。
- `POST /api/upstreams` 与 `PUT /api/upstreams/{id}` MUST 接受上述字段并原子替换；省略 `compatibility` 表示清空该上游的兼容覆盖。
- API MUST 校验：`provider_preset` 为 `null` 或合法 kebab-case；新建或改变关联时必须是目录中存在的 id；已有未知 id 在未改变时允许保留。
- `GET /api/upstreams` 与详情 MUST 返回 `provider_preset` 与 `compatibility`；目录版本由 `GET /api/upstream-providers` 提供。响应 MUST NOT 返回任何秘密值。
- 预设目录更新 MUST NOT 自动改写已保存上游；重新应用预设只能通过编辑器显式操作。
- Inputs: 管理请求、预设目录；Outputs: 持久化的上游字段与校验错误。
- Acceptance: 保存带 `provider_preset` 与 `compatibility` 的上游后重新读取字段一致；未知 id 的新建请求返回 `422`。

### REQ-UPP-008 — 请求头与请求体默认值覆盖

- core MUST 在现有 header denylist 之后、认证头写入之前应用 `request_headers`；预设 header 可以覆盖下游同名非敏感 header，但 MUST NOT 覆盖认证头、`Host`、`Content-Length`、hop-by-hop 头、`Origin`、`Referer` 或 token-ne 控制头。
- 认证头 MUST 最后写入并始终获胜；`request_headers` 中出现 `Authorization`、`Cookie`、`x-api-key`、`api-key`、`x-goog-api-key`、`Origin`、`Referer` 时 API MUST 拒绝保存。
- core MUST 只对 JSON 请求体应用 `body_defaults`；默认值采用 set-if-absent 语义，不得覆盖下游已发送的同名字段。
- `body_defaults` MUST NOT 设置保留路径：`model`、`messages`、`input`、`stream`、`prompt_cache_key`；API MUST 拒绝包含这些路径的预设。
- `request_headers` 与 `body_defaults` MUST 有数量与字节上限；header 名与值 MUST 拒绝 CR/LF 和控制字符。
- Inputs: 上游兼容覆盖、下游请求；Outputs: 注入后的上游请求头与 JSON 请求体。
- Acceptance: OpenRouter 预设的 `X-Title` 出现在上游请求；下游自带的 `X-Title` 被预设覆盖；`temperature` 默认值不覆盖下游显式值。

### REQ-UPP-009 — 声明式重写操作

- core MUST 支持有界的 `rewrite_ops`：`set`、`set_if_absent`、`delete`、`rename`、`copy`；每条操作可带 `when` 条件，条件至少支持 `path`、`exists`、`equals`。
- `rewrite_ops` MUST 按声明顺序在 `body_defaults` 之后执行；路径使用 JSON Pointer 风格，不得越界写入数组之外。
- `rewrite_ops` MUST NOT 修改保留路径：`model`、`messages`、`input`、`stream`、`prompt_cache_key`；API MUST 拒绝这些操作。
- core MUST 支持 `transform_options` 中的通用变换：`reasoning_effort` 映射、`max_tokens` 与 `max_completion_tokens` 选择、`response_format` 的 `json_schema` → `json_object` 降级、`tool_choice` 归一化、`developer` → `system` 角色替换、`stop` 强制数组、连续 tool call 消息合并、`user_id` 长度归一化（6–128 字符，过短省略、过长截断）与 `request_id` 回填（缺失时使用派生会话值）。
- 未知操作、未知变换或超出能力范围的字段 MUST 在保存时返回 `422`；运行中的 core MUST NOT 静默忽略未知操作。
- Inputs: 兼容覆盖、出站 JSON 请求体；Outputs: 重写后的请求体或显式失败。
- Acceptance: DeepSeek 预设把 `response_format.json_schema` 降为 `json_object`；`reasoning_effort` 存在且不为 `none` 时写入 `thinking.type=enabled`，为 `none` 时写入 `disabled` 并删除该字段，不存在时两者都不写。

### REQ-UPP-010 — 端点路径覆盖

- 预设 MAY 提供 `endpoint_paths`，按端点种类覆盖默认路径：`chat_completions`、`responses`、`embeddings`、`images_generations`、`images_edits`。
- core MUST 在确定上游端点后优先使用覆盖路径，再追加到规范化后的 **Upstream base URL**；未提供覆盖时保持现有 `/v1/...` 行为。
- `wire_protocol` 与 `endpoint_paths` 同时存在时，`wire_protocol` 决定目标线协议，`endpoint_paths` 决定该协议的发送路径。
- 覆盖路径 MUST 以 `/` 开头，MUST NOT 包含 scheme、host、`//`、反斜杠、大小写不敏感的 `%2e`、`..`、查询字符串或 fragment；API MUST 拒绝其他形式，并拒绝去掉末尾 `/` 后等于 `/v1/images/variations` 的路径。
- 路径覆盖 MUST NOT 改变 SSRF、TLS、重定向和出站代理校验；host 仍只来自 `base_url`。
- Inputs: 预设端点路径、下游端点、规范化 Base URL；Outputs: 最终上游 URL 或校验错误。
- Acceptance: 智谱 chat 请求发送到 `https://open.bigmodel.cn/api/paas/v4/chat/completions`；Perplexity 发送到 `https://api.perplexity.ai/chat/completions`。

### REQ-UPP-011 — 会话头派生

- 预设 MAY 声明 `session_header`：`name`、`source`（`affinity` 或 `uuid`）、`hash`（布尔，必填）。缺失或显式 `null` MUST 返回 `422 validation_failed`。
- `source=affinity` 时，core MUST 复用现有会话亲和键的归一化值（`prompt_cache_key`，最后回退 `x-session-id`）；键缺失时 MUST 回退到请求级 UUID。
- `hash=true` 且存在亲和键时，core MUST 计算 `sha256("token-ne/opencode-session/v1" + downstream_key_id + affinity_key)` 并取前 32 个十六进制字符；MUST NOT 把原始亲和键发送给上游。`source=uuid` 或亲和键缺失时发送请求级 UUID 原文，不应用哈希。
- 亲和键存在但派生值不是合法 header 值（非 visible ASCII、CR/LF、DEL 或控制字符）时，core MUST 回退到请求级 UUID，不得让请求因 header 构造失败。
- `source=uuid` 或亲和键缺失时，core MUST 为本次下游请求生成一个 UUID，并在该请求的所有上游尝试中复用；不同请求之间不保证相同。
- 会话头 MUST 在 `request_headers` 之后、认证头之前写入；`request_headers` 与 `session_header.name` 冲突时 API MUST 拒绝保存。
- 下游客户端 MUST NOT 被要求发送任何 session header；token-ne 的既有 `x-session-id` 回退只作为可用的亲和来源，不是上游会话头的下游前提。
- Inputs: 亲和键、下游 key、预设会话头；Outputs: 上游请求头中的派生值。
- Acceptance: 下游不发送 `x-opencode-session`、但发送 `prompt_cache_key` 或 `x-session-id` 时，OpenCode Go 上游仍收到一个稳定的、哈希后的会话头；同一对话的连续请求得到相同值。两者都不存在时，上游收到请求级 UUID。

### REQ-UPP-012 — 校验与安全

- 预设目录读取 MUST 使用管理员会话或现有管理权限；不得新增公开匿名端点。
- `request_headers`、`body_defaults`、`rewrite_ops`、`endpoint_paths` 与 `session_header` MUST 在控制面保存时完整校验，错误 MUST 返回 `422 validation_failed` 并在 `details[].path` 指出字段。非可空字段的显式 `null` MUST 被拒绝。
- header 名 MUST 符合 HTTP token 规则；值 MUST 只包含 visible ASCII 与 tab，MUST 拒绝非 ASCII、CR/LF、DEL 与控制字符；认证、Cookie、Host、Content-Length、Content-Type、hop-by-hop、编码头、`Origin`、`Referer`、`x-request-id` 与 token-ne 控制头 MUST 拒绝。
- `body_defaults` MUST 是 JSON object；`rewrite_ops` MUST 是数组且有数量上限；`endpoint_paths` MUST 只包含已知端点种类。
- 预设与兼容覆盖 MUST NOT 包含 API Key、Cookie、Authorization 或其他秘密值；审计与日志 MUST NOT 记录 header 值或 body 默认值。
- 路径覆盖与 Base URL 校验 MUST 保持现有 SSRF 约束：HTTPS、无 userinfo、非 loopback/link-local/私网/云元数据，除非显式开发开关。
- Inputs: 预设与上游写入请求；Outputs: 通过校验的持久化字段或结构化错误。

### REQ-UPP-013 — 能力协商与滚动升级

- core MUST 在 `/internal/v1/meta` 声明以下 capability：`upstream_endpoint_paths`、`upstream_request_headers`、`upstream_body_defaults`、`upstream_rewrite_ops`、`upstream_session_header`。
- 控制面 MUST 在发布上游配置前检查所有可能接收该上游流量的 core；任一 core 缺少所需 capability 时，保存 MUST 返回 `409 core_feature_unavailable`，并在详情中给出缺失能力。
- 旧 core MUST 继续服务不含新字段的上游；新字段不得以“旧 core 静默忽略”的方式发布。
- 编辑器在选中预设或编辑兼容覆盖时 MUST 展示预设所需 capability；缺失能力由保存时的 `409 core_feature_unavailable` 提示。已有上游不受目录新增 capability 影响，直到管理员保存新字段。
- 快照对未声明所需 capability 的 core MUST 整条移除该上游及其能力、路由与策略，并 MUST 将该实例排除在流量池之外，避免其静默服务更少上游。
- Inputs: 预设所需能力、core meta、上游写入；Outputs: 允许发布或 409。
- Acceptance: 只运行旧 core 时保存带 `rewrite_ops` 的上游返回 409；升级 core 后保存成功。

### REQ-UPP-014 — 审计与可观测性

- 上游创建/更新审计 MUST 记录 `provider_preset`、存在 `provider_preset` 时的 `provider_catalog_version`，以及发生变化的 `compatibility` 键集合（存在性或值变化，仅记录键名）；MUST NOT 记录 header 值、body 默认值或重写操作的值。
- 预设应用与替换动作 MUST 只在管理面发生；不得改变用量事件 schema、计费归属或请求详情字段。
- core MUST 在请求日志中保留现有上游 ID 与请求 ID；不得把派生会话头原文写入日志。
- Inputs: 审计事件、上游变更；Outputs: 可追溯的变更记录。
- Acceptance: 审计详情能看到 `provider_preset=openrouter`、`provider_catalog_version=2` 与 `compatibility` 变更键，但看不到 `X-Title` 值或 `thinking` 内容。

### REQ-UPP-015 — 目录与验收

- 目录 MUST 至少包含下列预设；新增或变更预设时 MUST 递增目录版本。除非备注，`auth_style=bearer`、`wire_protocol=null`。厂商新增协议支持时只更新目录版本，不修改 core。

| id | 厂商 | Base URL | 兼容补充 | 重写 / 降级 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `openai` | OpenAI | `https://api.openai.com` | — | — | 基准 |
| `openrouter` | OpenRouter | `https://openrouter.ai/api` | `X-Title: token-ne`；可选 `HTTP-Referer` | — | 归因头由网关注入 |
| `deepseek` | DeepSeek | `https://api.deepseek.com` | `thinking` 条件写入 | `json_schema` → `json_object`；`reasoning_effort` 按需删除 | — |
| `kimi` | Kimi / Moonshot | `https://api.moonshot.cn` | — | — | — |
| `qwen` | 通义千问 | `https://dashscope.aliyuncs.com/compatible-mode` | `enable_thinking` 条件写入 | — | `wire_protocol=openai_chat_completions` |
| `minimax` | MiniMax | `https://api.minimaxi.com` | — | 图像 `response_format` b64_json → base64 | 图像端点可选 |
| `groq` | Groq | `https://api.groq.com/openai` | `reasoning_format` 条件写入 | — | `wire_protocol=openai_chat_completions` |
| `xai` | xAI | `https://api.x.ai` | — | — | — |
| `fireworks` | Fireworks | `https://api.fireworks.ai/inference` | — | — | `wire_protocol=openai_chat_completions` |
| `opencode-zen` | OpenCode Zen | `https://opencode.ai/inference` | — | — | 按量付费 |
| `opencode-go` | OpenCode Go | `https://opencode.ai/inference/go/openai` | `session_header: x-opencode-session`（affinity，hash） | — | 下游零改动 |
| `commandcode` | Command Code | `https://api.commandcode.ai/provider` | — | — | Provider API；Claude 模型仅 `/v1/messages`，不在本期 |
| `zhipu` | 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | `endpoint_paths.chat_completions=/chat/completions`；`thinking`、`reasoning_effort` | `tool_choice` → auto；`json_schema` → `json_object`；`user_id`/`request_id` 约束 | `wire_protocol=openai_chat_completions` |
| `perplexity` | Perplexity | `https://api.perplexity.ai` | `endpoint_paths.chat_completions=/chat/completions` | — | `wire_protocol=openai_chat_completions` |

- 编辑器额外提供“自定义”选项；它不属于目录预设，不写入 `provider_preset`。

- 验收场景 MUST 至少覆盖：
  1. 新建上游选择 OpenRouter：Base URL 自动填充，认证与线协议填充，API Key 为空。
  2. 手动编辑 Base URL 后切换 DeepSeek：Base URL 保留，未编辑字段填充，“替换为预设”出现。
  3. 点击“替换为预设”：Base URL 变为 DeepSeek 值，状态重置；再切换 Kimi 时自动覆盖。
  4. 打开已有上游：保存的 Base URL 不被厂商切换覆盖；点击替换后才改变。
  5. 清空 Base URL 后切换厂商：自动填充；纯空白按空值处理。
  6. 下游不发送厂商专用 session header、但发送 `prompt_cache_key`：OpenCode Go 上游收到哈希后的 `x-opencode-session`；无任何亲和键时收到请求级 UUID。
  7. 智谱与 Perplexity：请求路径不含错误的 `/v1` 段。
  8. 旧 core 缺少 `upstream_rewrite_ops`：保存带重写操作的上游返回 409；已有上游继续工作。
  9. 预设目录更新：已保存上游的具体字段不变，除非管理员重新应用或点击替换。

### REQ-UPP-016 — 链接与来源隐私

- `docs_url` 链接 MUST 使用 `target="_blank"`，且 `rel` MUST 同时包含 `nofollow` 与 `noreferrer`；点击后不得向厂商站点发送 `Referer` 或 `Origin`。
- core MUST 在出站上游请求中移除下游传入的 `Origin` 与 `Referer`；上游不得通过这两个头获知管理面或下游客户端的来源。
- Inputs: 预设文档链接、下游请求头；Outputs: 无来源头的导航与上游请求。
- Acceptance: 文档链接的 `rel` 同时包含 `nofollow`、`noreferrer`；携带 `Origin`/`Referer` 的下游请求到达上游时这两个头不存在。
