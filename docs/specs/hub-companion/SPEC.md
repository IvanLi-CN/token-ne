# HUB Companion

> This file is the durable topic requirements contract. Product positioning and scope live in `./PRD.md`; architecture and threat model live in `./DESIGN.md`; implementation facts belong in `./IMPLEMENTATION.md`; lifecycle and change references belong in `./HISTORY.md`.

## Context and Scope

- Context: token-ne 的上游可以指向 hub.linux.do；HUB 的市场检索、API Key 生命周期和渠道配置只对已登录的浏览器 JWT 开放。服务端保存 HUB 密码或长期会话不可接受，因此互操作由一个可选的浏览器伴生客户端承担。
- In scope: userscript（Tampermonkey/Violentmonkey）、HUB 市场检索、HUB LLM Key 创建/导入/固定/禁用/归档、token-ne 上游快捷创建、token-ne 系统 API Key、上游来源字段、失败恢复与安全边界。
- Out of scope: token-ne 核心数据面与控制面协议变更、HUB 账号密码或 Cookie 的服务端保存、HUB 购买/结算/挂单、无浏览器自动化、移动端、Safari、多 HUB 账号切换、企业统一分发。

## Terms and Interfaces

- `HUB Companion`: 可选的 token-ne userscript 浏览器伴生客户端，复用用户已登录的 HUB 会话完成市场与 Key 操作。
- `HUB session token`: HUB SPA 保存在浏览器存储中的用户 JWT，只用于脚本对 HUB 的调用。
- `HUB LLM Key`: HUB 项目内用于 `/v1/*` 的 API Key；创建后只返回一次明文。
- `HUB listing`: HUB 资源市场中的公开渠道条目，包含渠道、模型、价格、成功率和客户端限制等元数据。
- `HUB key profile`: HUB API Key 的 profile，可通过 `channelIDs` 或 `modelIDs` 限制该 Key 可用的渠道或模型。
- `System API Key`: 管理员在系统模块创建的 scoped Bearer 凭据，用于脚本或自动化调用 token-ne 管理 API；与下游 API Key 区分，可撤销、可审计。
- `Upstream source`: 上游的创建来源元数据；`type` 为 `manual`、`hub_companion` 或 `system_api_key`，HUB 路径携带 HUB Key/listing/project 元数据和创建它的 System API Key ID/name。
- `Managed upstream`: `source.type=hub_companion` 的 token-ne 上游。
- `Tab bridge`: 脚本通过已登录的 token-ne 标签页发起同源请求的兼容路径；只允许用于 Spike，不作为发布实现。
- Interface: HUB `/admin/marketplace/channels`、HUB `/admin/graphql`、HUB `/v1/models`；token-ne `/api/system-api-keys`、`/api/upstreams`、`/api/upstreams/models/fetch`；userscript 面板与 `GM_*`。

## Requirements

### REQ-HUB-001

- HUB Companion MUST 是可选安装项；未安装脚本的部署 MUST NOT 出现行为变化、额外网络请求或新的必需配置。
- 脚本 MUST NOT 改变 token-ne 的核心数据面、控制面协议、上游模型语义或价格语义。
- token-ne MUST 继续保留手动上游配置路径；用户 MUST 能在不安装脚本的情况下粘贴 HUB LLM Key 并创建上游。
- 脚本、token-ne 服务端和 HUB 之间的信任边界 MUST 遵守：HUB 凭据留在浏览器，token-ne 只接收 HUB LLM Key 和必要的非敏感元数据。
- Inputs: 部署配置、是否安装脚本、用户选择。
- Outputs: 未安装时零变化；安装后仅通过显式 API 产生上游与来源记录。

### REQ-HUB-002

- 脚本 MUST 只从 HUB 页面当前会话获取 HUB session token，优先使用 `unsafeWindow.localStorage` 或等价的页面会话读取；MUST NOT 使用 `GM_cookie`，MUST NOT 读取 token-ne 的会话 Cookie。
- 脚本 MUST 只在闭包内存中持有 HUB session token 的副本；MUST NOT 写入 `GM_setValue`、URL、日志、审计、错误消息或任何发往 token-ne 的请求。
- 脚本 MUST 在每次 HUB 调用前检查 token 是否存在且未过期；缺失或过期时 MUST 提示用户在 hub.linux.do 重新登录，MUST NOT 尝试自动登录或保存 HUB 密码。
- 脚本 MUST 使用 HUB SPA 自身使用的 Bearer 方式调用 HUB API；MUST NOT 依赖未文档化的 Cookie 认证。
- 脚本 MUST 对 HUB 页面注入的内容保持最小化；MUST NOT 把 HUB session token 暴露到页面 DOM、`window.postMessage` 或任何页面可读属性。
- Inputs: HUB 页面会话、用户操作。
- Outputs: 已认证的 HUB API 请求，或明确的重新登录提示。

### REQ-HUB-003

- 脚本 MUST 通过 HUB 市场接口分页检索 listing，支持搜索词、页码和至少按模型、免费状态、价格、成功率、客户端限制筛选。
- HUB GraphQL 请求 MUST 携带当前 HUB 项目作用域头 `X-Project-ID`；项目来自 HUB 页面的 `axonhub_selected_project_id`，未选择项目时 MUST 显示可执行的权限/项目提示。
- 脚本 MUST 只展示 HUB 实际返回的字段；MUST NOT 推断成功率、价格或模型能力；字段缺失时 MUST 显示“未知”，不得填默认值。
- 脚本 MUST 对市场请求设置超时、有限重试和客户端缓存；缓存 MUST 有 TTL，MUST NOT 在高频刷新时重复抓取全量市场。
- 脚本 MUST NOT 在未认证或接口返回非 2xx 时伪造空市场；MUST 显示具体错误、HTTP 状态和重试操作。
- 脚本 MUST 对 listing 内容做纯文本渲染；MUST NOT 使用未清洗的 HTML、脚本或远程图片作为信任边界。
- Inputs: 搜索词、筛选条件、页码、HUB 会话。
- Outputs: 规范化的 listing 列表、分页状态、可重试错误。

### REQ-HUB-004

- 脚本 MUST 使用 HUB 管理面创建 LLM Key，并在创建后立即固定 Key profile；MUST NOT 在 profile 固定完成前把 Key 交给 token-ne 或用于任何请求。
- Key 名称 MUST 使用 `token-ne/` 前缀直接拼接渠道名称，MUST NOT 转写、音译或缩减为 ASCII slug；重名时 MUST 追加 `_<n>`（非 0 自然数，`_1`、`_2`、`_10`），`n` 取现有同前缀同名 Key 中已用最大序号 +1，MUST NOT 使用随机后缀，MUST NOT 覆盖已有 Key。
- profile MUST 同时固定选中的 `modelIDs` 与 listing 对应的 `channelIDs`；只固定 `modelIDs` 会让 Key 在其他渠道生效，因此渠道未知时 MUST NOT 静默退化。
- listing 的渠道 ID MUST 来自卡片/市场返回的 channel ID；HUB 实际返回全局 ID（`gid://axonhub/Channel/25999`），而 `APIKeyProfileInput.channelIDs` 是 `[Int!]`（已用 HUB schema introspection 与真机写入验证），因此 MUST 取 GID 尾部的本地数字 ID 再写入。
- 任一 channel ID 无法解析为本地数字 ID 时 MUST 在创建 Key 前失败并说明原因，MUST NOT 静默退化为仅固定 `modelIDs`。
- 固定 `channelIDs` 时 MUST 同时设置 `channelBindingMode: manual`：`manual` 是唯一让 `channelIDs` 约束路由的绑定模式，`dynamic` 下 Key 可能被路由到其他渠道。
- `updateAPIKeyProfiles` 回读 MUST 校验 `channelIDs` 包含全部请求渠道（接受 `[Int!]` 回显），且 `channelBindingMode` 为 `manual`；任一不符 MUST 视为固定失败并按失败路径归档 Key。
- 创建 Key 的响应 MUST 被立即校验：必须包含 Key 明文、Key ID 和名称；任一缺失时 MUST 视为失败，MUST NOT 继续创建上游。
- profile 固定失败时，脚本 MUST 使用 Key ID 归档该 Key；归档失败时 MUST 显示 Key ID、名称和人工处理链接，MUST NOT 把未固定 Key 交给 token-ne。
- Key 明文 MUST 只在当前操作的会话内存中存在；上游创建成功且凭据加密入库后 MUST 立即清除；失败重试期间可按 `REQ-HUB-010` 保留至当前会话结束；MUST NOT 持久化到脚本存储。
- Inputs: 选中的 listing、project ID、Key 名称、profile 固定目标。
- Outputs: 已固定的 HUB LLM Key、Key ID、profile 状态，或已归档/待人工处理的失败状态。

### REQ-HUB-005

- 脚本 MUST 显示由 `token-ne/` 前缀创建的 Key，以及关联到 `source.type=hub_companion` 上游的导入 Key，显示名称、状态、profile、创建时间和关联的 token-ne 上游。
- 脚本 MUST 支持禁用 Key；在 HUB 提供归档接口时 MUST 支持归档，MUST NOT 假设存在删除接口。
- 脚本 MUST 在禁用或归档前显示影响确认，说明关联上游会失去凭据；MUST NOT 自动删除 token-ne 上游。
- 归档 Key 后 MUST 同时归档其关联上游（`POST /api/upstreams/{id}/archive`，可 `restore` 恢复）：已归档的 HUB LLM Key 无法再认证，留下启用的上游只会 100% 失败。级联只在脚本执行归档时发生；Key 已在 HUB 侧归档、或 Key 不在当前 HUB 列表而关联上游仍活动时，面板 MUST 提供显式的「归档关联上游」操作，使用户能在两侧不一致时操作成一致；MUST NOT 因 Key 已归档而封死该操作。该端点 MUST 接受带 `upstreams:write` scope 的 System API Key（脚本以 System API Key 而非管理员会话访问 token-ne），但该 Key MUST NOT 归档由其他主体创建的上游：仅当上游 `source.system_api_key_id` 等于当前 Key ID 时允许，否则 `403`；重复归档 MUST 保持幂等 `204`。禁用 Key 时 MUST NOT 归档上游（禁用通常是临时的），但 MUST 提示上游会持续报错。关联上游归档失败时 MUST 显式报错并给出上游名称与手动处理路径；MUST NOT 自动删除或 purge token-ne 上游。
- Key 列表查询失败时 MUST 显示错误和重试；MUST NOT 把本地缓存当作当前 HUB 状态。
- 脚本 MUST 提供跳转到 HUB LLM Key 管理页的人工处理入口；当 HUB 接口变更导致操作不可用时，MUST 降级为只读列表和外部链接。
- Inputs: 筛选条件、用户操作、HUB 会话。
- Outputs: Key 列表、禁用/归档结果、关联上游状态。

### REQ-HUB-006

- 脚本创建上游 MUST 使用 token-ne 既有管理 API；`base_url` MUST 为 `https://hub.linux.do`，`auth_style` MUST 为 `bearer`，`api_key` MUST 为脚本创建或导入的 HUB LLM Key。
- 脚本 MUST 先调用模型发现接口读取该 Key 的 `/v1/models`，再让用户选择要绑定的系统模型；MUST NOT 自动把所有上游模型开放给下游。
- 同一脚本操作 MUST 使用确定性上游名称；重试前 MUST 先用 `GET /api/upstreams` 预检查；若存在 `source.type=hub_companion` 且 `source.hub_key_id` 等于当前 HUB LLM Key ID 的上游，MUST 接管（无论名称是否变化）；若存在同名但 `hub_key_id` 不同的上游，MUST 改用 `_<n>` 序号名称继续创建（`n` 取已用最大序号 +1）；若创建仍因名称被占用返回 `422 upstream_name_taken`（归档行仍占用名称且对活动列表不可见），MUST 递增序号重试，有界次数后报错；MUST NOT 创建重复上游。
- 上游创建 MUST 写入审计，至少包含 `source.type=hub_companion`、HUB LLM Key 名称、HUB LLM Key ID、listing 标识和操作者（Bearer 路径 MUST 为 `system_api_key:<key_id>`，管理员 Cookie 路径可为管理员）；导入路径无 listing，MUST 用 `imported=true` 与 `hub_project_id` 标识来源。
- 上游名称 MUST 直接使用渠道名称（仅折叠空白），MUST NOT 附加 `[HUB <id>]` 之类后缀：归属由 `source.hub_key_id` 表达，不靠名称；重名时 MUST 追加 `_<n>` 序号，规则与 Key 名称一致。
- 脚本 MUST NOT 把 HUB LLM Key 放在 URL、查询参数、前端日志或分析事件中；创建成功后 token-ne MUST 以既有主密钥体系加密保存该 Key。
- Inputs: HUB LLM Key、listing、模型候选、用户确认。
- Outputs: token-ne 上游 ID、模型绑定候选、审计记录。

### REQ-HUB-007

- 发布版脚本 MUST 使用 token-ne 管理员在系统模块创建的 scoped `System API Key` 调用管理 API；MUST NOT 使用 token-ne 管理员 Cookie 或要求用户粘贴管理员会话。
- `System API Key` MUST 由已登录管理员在 `系统 → 系统 API Key` 创建，输入名称和 scopes；服务端 MUST 只返回一次明文，只保存 SHA-256 哈希，MUST NOT 保存明文。
- `System API Key` MUST 绑定创建时的管理员，MUST 具有最小 scopes：`upstreams:write`、`upstreams:read`、`models:fetch`；MUST NOT 获得设置、认证、用户管理或核心控制权限。
- `System API Key` MUST 可撤销、可查看最后使用时间；撤销 MUST 立即生效；撤销后 API MUST 返回 `401`，脚本 MUST 提示用户创建新 Key。
- `System API Key` 请求 MUST 使用 `Authorization: Bearer`；token-ne MUST 在现有 `/api/*` Origin/`Sec-Fetch-Site` 校验之前识别有效 Key 并豁免，豁免 MUST 覆盖 `/api/upstreams` 和 `/api/upstreams/models/fetch`；Cookie 管理端点 MUST 保持现有同源校验。Bearer 写请求 MUST 要求 JSON 内容类型。
- Spike 可以使用 `Tab bridge` 验证流程，但发布实现 MUST NOT 以“保持一个 token-ne 标签页打开”作为前置条件。
- Inputs: 管理员会话、Key 名称、scopes、脚本版本。
- Outputs: scoped `System API Key` 明文一次、撤销状态、审计记录。

### REQ-HUB-008

- token-ne MUST 在 `upstreams` 上持久化 `source` JSONB；`source` MUST 包含 `type`，取值为 `manual`、`hub_companion` 或 `system_api_key`；既有上游迁移后 MUST 默认为 `{"type":"manual"}`。
- `source.type=hub_companion` MUST 包含 `hub_key_id` 和 `hub_key_name`，并 MAY 包含 `hub_project_id`、`hub_listing_id`、`hub_channel_ids`、`hub_model_ids` 和 `imported`；导入路径的 `hub_listing_id` MAY 为 NULL。
- `source` MUST NOT 保存 HUB 密码、HUB session token、HUB Cookie 或 HUB LLM Key 明文；LLM Key 仍只保存在上游凭据字段。
- 服务端 MUST NOT 信任客户端提交的 `source.type`：非法值，或 `hub_companion` 缺少 `hub_key_id`/`hub_key_name` 时 MUST 返回 `422`；其他情况按认证路径与 HUB 元数据派生 `source.type`：管理员 Cookie 创建 → `manual`；System API Key 且带 HUB Key/listing 元数据 → `hub_companion`；System API Key 且无 HUB 元数据 → `system_api_key`。System API Key 创建的上游 MUST 由服务端写入 `system_api_key_id` 和 `system_api_key_name`，MUST NOT 信任客户端伪造的这两个字段。
- `source.type=hub_companion` 的 `hub_key_id` MUST 在有效上游中唯一，保证一个 HUB LLM Key 最多支撑一个 Managed upstream；重复创建 MUST 返回可处理的冲突。
- `source` MUST 在创建时确定，后续 `PUT /api/upstreams/{id}` MUST NOT 修改；上游删除时来源元数据随上游删除，脚本 MUST 通过比较 HUB Key 列表与 `GET /api/upstreams` 的 `source` 识别未关联 Key，MUST NOT 假设存在独立的 HUB link 资源。
- `GET /api/upstreams` MUST 返回 `source`，并 MUST 支持可选的 `source` 过滤值 `manual`、`hub_companion`、`system_api_key`；不得再提供 `/api/integrations/hub/*` 映射端点。
- 脚本 MUST 能把 HUB LLM Key 与 token-ne 上游对照；来源缺失时 MUST 显示“未关联”，MUST NOT 猜测。
- 上游删除、Key 禁用/归档和 HUB 侧人工变更 MUST 通过显式状态表达；MUST NOT 自动重建 Key 或上游。
- Inputs: 上游创建请求、HUB LLM Key 元数据、listing 元数据、用户操作。
- Outputs: 带来源的上游、可过滤的上游列表、人工清理入口。

### REQ-HUB-009

- 首发 userscript MUST 遵守最小权限：`@match` 只包含 `https://hub.linux.do/*`；`@connect` 只指向构建时注入的 token-ne origin；Settings MUST NOT 提供运行时 origin 覆盖，切换 origin 必须从目标实例重新安装；MUST NOT 申请 `GM_cookie`、`GM_download`、全历史或远程代码执行。
- 脚本 MUST NOT 加载远程脚本、远程配置或 `eval`；依赖 MUST 锁定并在构建时可复现。
- 脚本 MUST 对 HUB 返回的所有文本做转义或纯文本渲染；MUST NOT 把 listing 字段拼接到 HTML、模板或 GraphQL 查询文本中。
- 首发 userscript 的 `System API Key` MUST 保存在 `GM_setValue`，MUST NOT 与 HUB session token 共用存储；MUST 提供清除与替换 Key。HUB session token MUST NOT 写入 `GM_setValue`。
- 保存或替换 `System API Key` 前 MUST 先用候选 Key 调用 token-ne `GET /api/upstreams` 验证；验证失败 MUST 显示具体原因并允许用户显式选择继续保存，MUST NOT 静默覆盖已有 Key。
- 脚本 MUST 使用 Shadow DOM 或隔离样式承载面板；MUST NOT 依赖 HUB 页面可变的全局 CSS 或组件。
- 脚本 MUST NOT 默认启用遥测；任何诊断上报 MUST 显式选择加入，且 MUST NOT 包含 Key、HUB session token、URL 查询参数或上游响应正文。
- 脚本的构建、发布和权限说明 MUST 可供安全审查；发布包 MUST NOT 包含开发密钥、测试账号或真实 HUB 数据。
- Inputs: 脚本元数据、权限声明、用户操作。
- Outputs: 可审查的最小权限脚本、无敏感数据的诊断。

### REQ-HUB-010

- 脚本 MUST 使用显式阶段状态机：`selected`、`key_created`、`key_imported`、`profile_pinned`、`models_selected`、`upstream_created`、`failed`、`archived`、`needs_cleanup`。
- HUB LLM Key 创建成功但 profile 固定失败时，MUST 归档 Key 并进入 `archived`；归档失败时 MUST 进入 `needs_cleanup` 并保留 Key ID 显示人工处理。
- 导入路径 MUST 从 `key_imported` 进入 `models_selected`，再进入 `upstream_created`；MUST NOT 经过 `key_created` 或 `profile_pinned`。
- Key 的 profile 已固定或导入 Key 已选定绑定模型后，模型发现失败时 MUST 保留 Key ID、Key 明文和已选 listing/profile 直到当前会话结束，提供重试；用户放弃时按创建/导入路径归档或丢弃。
- Key 的 profile 已固定，或导入 Key 已选定绑定模型，但 token-ne 上游创建失败时，MUST 保留 Key ID、Key 明文和模型绑定直到当前会话结束，提供重试；用户放弃时 MUST 归档脚本创建的 Key，导入 Key MUST NOT 归档。
- token-ne 上游创建成功时 MUST 结束流程并显示上游 ID；MUST NOT 再写独立的映射资源。
- 脚本 MUST 检测 HUB 接口形态变化：必需字段、GraphQL 字段或认证方式缺失时 MUST 失败并显示“需要更新脚本”，MUST NOT 静默降级到不安全的路径。
- 脚本 MUST 在 HUB 版本、脚本版本或 token-ne API 版本不兼容时阻止写入，并给出可执行的升级步骤。
- Inputs: 各阶段响应、网络错误、版本信息。
- Outputs: 可恢复的状态、明确的错误、无孤儿 Key 或重复上游。

### REQ-HUB-011

- 脚本 MUST 在 HUB 市场页面提供不遮挡核心内容的注入式面板。MUST 支持键盘导航和可见焦点。
- 面板入口（launcher）MUST 可拖拽移动，并 MUST 记住位置：位置只写入 `GM_setValue`（`hubCompanion.launcherPosition`，`right,bottom` 内缩量），MUST NOT 写入 HUB 页面存储；刷新、重新打开面板后 MUST 还原。
- 拖拽 MUST 把入口约束在视口内，且 MUST NOT 允许从视口右下边缘开始拖动，避免入口被拖到不可抓取的位置；拖拽结束 MUST NOT 同时触发打开面板。
- Settings MUST 提供重置入口位置的操作；重置后入口回到默认右下角。
- HUB 市场卡片上的「创建 API 密钥」按钮 MUST 被拦截并转入 Companion 创建流程；MUST NOT 让 HUB 原生流程创建未关联的 Key。
- 拦截点击时 MUST 从卡片关联的 channel/model 生成 listing，使用 HUB 当前项目；MUST 先检查 System API Key、HUB 项目与模型，缺失时 MUST 打开面板直接说明原因，MUST NOT 发起 HUB 写请求。
- channel 级卡片返回多个或未知模型时 MUST 打开模型选择准备页，让用户显式选择要固定的 HUB 模型；卡片 channel/listing 元数据无法识别或当前流程未结束时 MUST 失败关闭并提示更新脚本或结束当前流程。
- 市场列表 MUST 显示渠道名称、模型、价格摘要、免费状态、成功率和客户端限制；缺失字段 MUST 显示“未知”。
- 创建流程 MUST 显示当前阶段、已完成步骤和下一步；失败 MUST 显示失败阶段、原因类别和恢复动作。
- 成功页 MUST 显示 token-ne 上游名称、HUB LLM Key 名称、模型绑定结果和“在 token-ne 中打开”链接。
- 脚本 MUST 遵循 `prefers-reduced-motion`；状态 MUST NOT 只靠颜色表达。
- Inputs: 用户操作、API 结果。
- Outputs: 可操作、可恢复、可访问的界面状态。

### REQ-HUB-012

- HUB Companion MUST 以 Tampermonkey/Violentmonkey userscript 交付，支持 Chrome/Edge/Firefox；不规划浏览器扩展或商店分发。
- 脚本 MUST 在运行时读取 HUB 版本或能力标记，并与内置兼容矩阵比较；不支持的 HUB 版本 MUST 只允许只读或阻止写入。
- 脚本 MUST 使用明确的脚本版本和 token-ne API 版本；破坏性变更 MUST 提升主版本并记录兼容窗口。
- HUB 私有接口 MUST 被视为可漂移依赖；脚本 MUST 为每个支持的 HUB 版本保留最小 GraphQL 文档和字段断言。
- Inputs: HUB 版本、脚本版本、token-ne API 版本。
- Outputs: 兼容状态、阻止写入的明确原因、升级路径。

### REQ-HUB-013

- 脚本 MUST 支持导入用户已在 HUB 创建的 HUB LLM Key；导入 MUST NOT 创建、重命名或固定 Key profile，MUST NOT 修改 HUB Key 状态。
- 导入 MUST 从 HUB Key 列表选择目标 Key 的 id/name/project，再粘贴 Key 明文；MUST NOT 只凭明文猜测 Key 身份。
- 导入 MUST 先校验 Key 可调用 `/v1/models`，再发现并选择模型绑定；失败时 MUST 拒绝创建上游并显示具体错误。
- 导入创建的 upstream MUST 使用同样的 `base_url`、`auth_style`、加密、审计和 `source.type=hub_companion` 规则；审计 MUST 标记 `imported=true`。
- 导入 Key 如果不在 `token-ne/` 前缀下，Managed Keys MUST 通过上游 `source.type=hub_companion` 关联显示，MUST NOT 只依赖前缀过滤。
- 导入 Key 明文 MUST 只在当前操作内存中存在；成功保存后 MUST 立即清除；MUST NOT 写入 URL、日志或 GM 存储。
- Inputs: 用户导入的 HUB LLM Key、可选上游名称、模型选择。
- Outputs: 带 `source.type=hub_companion` 的 Managed upstream，或带具体原因的拒绝。

### REQ-HUB-014

- profile 固定或导入 Key 选定后，HUB Companion MUST 在新窗口打开 token-ne `/upstreams/hub-handoff/new?hub_handoff=<id>`：该路由 MUST 只渲染上游表单，MUST NOT 渲染上游列表、站点导航或抽屉外壳，从而不注册 `beforeunload` 拦截；站点自身的 `/upstreams/new` 与 `/upstreams/:upstream_id/settings` 保持独立页面形态，但携带 `hub_handoff` 的 `/upstreams/new` 链接 MUST 转发到上述 handoff 页面，供尚未更新的脚本继续使用；MUST NOT 把 HUB LLM Key 放入 URL、GM 存储或日志。
- HUB Companion MUST 通过 `postMessage` 向 token-ne origin 发送名称、Base URL、HUB LLM Key 明文、模型候选和空绑定；token-ne 页面 MUST 以 cookie 会话加载管理 UI，让用户在页面内选择模型、出站、超时和生图尝试上限，并校验 HUB origin、`window.opener` 和 handoff ID。
- 用户在 token-ne 页面保存时，页面 MUST 只把上游配置回传父窗口；HUB Companion MUST 用 System API Key 和 `source.type=hub_companion` 创建上游。父窗口回执成功后，页面 MUST 结束该 handoff 并关闭窗口；关闭 MUST NOT 触发「离开此网站？」确认，因此该页面 MUST NOT 注册 `beforeunload`。用户取消或关闭页面时，HUB Companion MUST 归档本次创建的 HUB LLM Key。
- 弹窗被阻止、父窗口不可用、消息 origin/source/ID 不匹配或创建失败时 MUST 显式报错；MUST NOT 静默创建未关联上游或遗留未归档 Key。
- Inputs: HUB Companion 内存中的 Key 明文、HUB `/v1/models` 候选、token-ne 页面配置。
- Outputs: `source.type=hub_companion` 的 upstream、归档后的 Key，或可恢复错误。

## Verification

### VER-HUB-001

- Method: 部署未安装脚本的实例，检查网络请求、数据库、API 与核心快照；对照安装前后的行为。
- covers: `REQ-HUB-001`
- Pass condition: 未安装时零新增请求与配置；手动上游路径仍可用；核心协议无变化。

### VER-HUB-002

- Method: 脚本测试覆盖 token 读取、过期、缺失、GM 存储/日志扫描和 DOM 暴露检查。
- covers: `REQ-HUB-002`
- Pass condition: 脚本只在闭包内存持有 token 副本；不写 GM 存储/日志/URL；缺失时提示重新登录；无页面可读泄露。

### VER-HUB-003

- Method: mock HUB 市场接口覆盖分页、搜索、模型/免费/价格/成功率/客户端限制筛选、超时、非 2xx、缺字段和恶意 HTML。
- covers: `REQ-HUB-003`
- Pass condition: 列表与全部筛选（含成功率）正确；缺字段显示未知；错误可重试；无 HTML 注入。

### VER-HUB-004

- Method: mock HUB GraphQL 覆盖创建成功、profile 固定成功/失败、归档成功/失败、Key 缺字段和名称冲突。
- covers: `REQ-HUB-004`
- Pass condition: profile 请求同时携带 `modelIDs` 与 `channelIDs`，且回读缺失渠道时判定失败；创建响应缺少 Key 明文/ID/名称时判定失败且不创建上游；未固定 Key 不离开脚本；失败时归档或显示 Key ID；上游创建成功且凭据加密入库后立即清除 Key 明文；上游创建失败重试期间保留至会话结束；Key 明文不持久化。

### VER-HUB-005

- Method: mock Key 列表与状态变更，覆盖禁用、归档、接口不可用和关联上游展示。
- covers: `REQ-HUB-005`
- Pass condition: 列表包含 `token-ne/` 前缀 Key，以及由 `source.hub_key_id` 关联的导入 Key；操作前确认；失败不伪造状态；提供 HUB 跳转。

### VER-HUB-006

- Method: token-ne API 契约测试覆盖上游创建、模型发现、重试预检查、名称冲突接管、审计和 Key 加密。
- covers: `REQ-HUB-006`
- Pass condition: 上游字段正确；重试时按同一 `hub_key_id` 接管已有 `hub_companion` 上游并只创建一个，改名后也按 Key ID 接管；同名但不同 `hub_key_id` 的上游冲突中止；审计含 `source.type=hub_companion`、Key 名称/ID、listing 与操作者 `system_api_key:<key_id>`；Key 不明文落日志。

### VER-HUB-007

- Method: 系统 API Key 集成测试覆盖创建、哈希、scope 限制、撤销、最后使用时间和 Bearer 鉴权。
- covers: `REQ-HUB-007`
- Pass condition: Key 明文只返回一次，列表不回显明文；scope 最小；撤销立即生效；最后使用时间可查；从 `https://hub.linux.do` 发起的无 Cookie、cross-site Bearer 请求成功；Cookie 管理端点在相同条件下返回 403；`POST /api/upstreams`、`POST /api/upstreams/models/fetch` 和 `GET /api/upstreams` 预检查在 Origin 校验前完成鉴权，且 `Sec-Fetch-Site: cross-site` 下成功；Bearer 写请求使用非 JSON content-type 时返回 400/415 且不创建上游。

### VER-HUB-008

- Method: 迁移与存储测试覆盖 `upstreams.source` 默认值、创建来源、唯一约束、不可变性和 API 查询。
- covers: `REQ-HUB-008`
- Pass condition: 既有上游迁移为 `manual`；Cookie 创建为 `manual`；System API Key 创建的服务端字段正确；非法客户端 `type` 或缺少 HUB Key 字段返回 `422`，合法 `type` 不影响服务端派生；`source.type=hub_companion` 必须含 HUB Key ID/名称并可保存 listing/project 元数据；同一 `hub_key_id` 的第二个有效上游返回冲突；`PUT /api/upstreams/{id}` 不能改 `source`；`GET /api/upstreams?source=hub_companion`/`manual`/`system_api_key` 只返回对应来源；不保存 HUB 凭据；不提供 `/api/integrations/hub/*` 映射端点。

### VER-HUB-009

- Method: userscript 元数据审查、System API Key 候选验证与失败后显式保存、依赖锁定检查、构建复现、Shadow DOM/CSP 检查和敏感数据扫描。
- covers: `REQ-HUB-009`
- Pass condition: 无 `GM_cookie`/远程代码；`@match`/`@connect` 最小；保存前用候选 Key 验证，失败显示原因且仍允许显式保存；依赖锁定；无真实密钥；Shadow DOM 隔离生效。

### VER-HUB-010

- Method: 状态机单元测试与故障注入覆盖每个阶段的失败、重试、归档、版本不兼容和重复上游。
- covers: `REQ-HUB-010`
- Pass condition: 每个失败都有恢复路径；无未归档的脚本创建 Key；无重复上游；不兼容时阻止写入。

### VER-HUB-011

- Method: 组件测试与浏览器检查覆盖注入式面板、市场卡片按钮劫持、配置缺失提示、键盘、焦点、减少动态效果、错误状态和成功页。
- covers: `REQ-HUB-011`
- Pass condition: 入口可拖动、拖拽后位置在刷新后还原、拖拽不会误开面板、重置后回到默认角；单模型卡片进入 Companion 创建流程，多模型 channel 卡片进入模型选择准备页，均不触发 HUB 原生创建；未配置 token-ne 时直接显示具体原因；卡片 listing/model 映射正确；状态不只靠颜色；失败可恢复；链接正确。

### VER-HUB-012

- Method: 兼容矩阵测试覆盖 Tampermonkey/Violentmonkey、已支持的 HUB 版本、脚本版本和 token-ne API 版本；未知版本只读或阻止写入。
- covers: `REQ-HUB-012`
- Pass condition: userscript 可运行；支持版本可写入；未知版本明确失败；升级路径可执行。

### VER-HUB-013

- Method: 导入契约与 UI 测试覆盖成功导入、无效 Key、profile 未被修改、审计 `imported=true`、前缀外 Key 在列表中可见、Key 明文不落存储。
- covers: `REQ-HUB-013`
- Pass condition: 导入只创建带 `source.type=hub_companion` 的 upstream；HUB Key 不被创建/改名/profile 修改；无效 Key 被拒绝；Key 明文不持久化。

### VER-HUB-014

- Method: 跨窗口测试覆盖预填、父窗口缺失、弹窗阻止、保存成功、保存失败、取消、直接关闭和 origin/source/ID 不匹配。
- covers: `REQ-HUB-014`
- Pass condition: token-ne 页面预填完整；保存只经 HUB Companion 的 System API Key 创建 source=hub_companion 上游；取消/关闭归档 Key；失败不产生重复或未关联上游；Key 不出现在 URL/存储/日志。

## Related ADRs

- [ADR 0029: HUB 互操作采用 HUB Companion 浏览器伴生客户端边界](../../adr/0029-hub-companion-browser-boundary.md)

## Visual Evidence

本地 mock 页面已采集 userscript 面板、System API Key 列表和上游来源徽标的渲染证据；真实 HUB 账号下的市场、Key 创建和失败态截图仍待 Spike 补充。

## References

- `./PRD.md`
- `./DESIGN.md`
- `./IMPLEMENTATION.md`
- `./HISTORY.md`
- [`../../../GLOSSARY.md`](../../../GLOSSARY.md)
