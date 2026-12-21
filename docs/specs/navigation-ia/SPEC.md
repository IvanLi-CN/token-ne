# 一级导航收敛与实时视图提升

> 本文件是主题的长期需求契约。实现覆盖、交付进度写在 `IMPLEMENTATION.md`；生命周期与变更背景写在 `HISTORY.md`。

## Context and Scope

- Context: 当前一级导航为 7 项，实时是 `/live` 单页内的五个二级视图（概览/会话/记录/分析/运行态）；请求页与实时记录、统计页与实时分析、上游管理页与实时上游网格分别维护相似界面。owner 要求把实时能力提升到一级导航，同时通过合并相似模块和降级管理模块减少导航层级，并让上游界面支持实时、列表及未来更多展示形式。
- In scope: 一级导航、页面归属、路由与重定向、共享实时工作区与单 SSE 连接、总览/记录/分析的实时与历史范围、上游界面的实时/列表展示形式与模型展示形式入口（看板行为见 `../upstream-tier-board/SPEC.md`）、系统 → 访问密钥、命令面板/移动抽屉/页面标题、兼容深链、测试与文档。
- Out of scope: 后端 API、SSE topic 与数据契约变更（持久会话 API 与 `live.sessions` 由 [`../conversation-persistence/SPEC.md`](../conversation-persistence/SPEC.md) 拥有）；请求/响应正文；会话历史检索（由 [`../conversation-persistence/SPEC.md`](../conversation-persistence/SPEC.md) 拥有）；列偏好跨模式合并；权限/RBAC；新的实时指标；移动端原生能力。

## Terms and Interfaces

- **Top-level navigation** (一级导航): 应用外壳中顺序稳定的七个目标页；不包含页面内的范围、模式或展示形式。
- **Live workspace** (实时工作区): 承载总览、会话、记录、分析、运行态与上游的共享外壳与单一 **Live channel**；不是导航项，也不是独立页面。
- **Live scope** (实时范围): 同时具有实时与历史两侧的页面中的实时侧；用于总览与分析。
- **Records** (记录): 合并 **Live records** 与 **Request log** 的页面；不是 **Request** 的同义词。
- **Upstream surface** (上游界面): 一级导航“上游”承载的界面；包含运行态与管理，并以 **Presentation** 区分。
- **Presentation** (展示形式): 上游界面中可 URL 寻址的形态，当前为实时、列表与模型；不是 **Live view**。
- **Upstream detail** (上游详情): 单一上游的页面，路径 `/upstreams/:upstream_id/:tab`；分区依次为对话、模型、记录、路由与设置。设置分区承载完整配置编辑，不再保留独立编辑页。
- **Access keys page** (访问密钥): 系统子导航中的一级页面，页内依次包含系统 API Key 与下游密钥两个区块；两个子项是页内锚点。
- **Downstream keys section** (下游密钥): **Access keys page** 中的下游 Key 管理区块；不是独立页面。
- Interfaces:
  - `/`：总览；`scope=live|history`，历史侧使用 `range`。
  - `/live/sessions`：会话。
  - `/live/records`：记录；`mode=live|history`。
  - `/live/analytics`：分析；`scope=live|history`。
  - `/live/operations`：运行态。
  - `/upstreams`：上游；`presentation=live|list|model`。
  - `/system/access-keys`：系统 → 访问密钥（系统 API Key / 下游密钥）。
  - `/system/downstream-keys`：旧路径，重定向到 `/system/access-keys#downstream-keys`。
  - `/live/conversations/:downstream_key_id/:prompt_cache_key`：会话详情。
  - `/upstreams/:upstream_id/:tab`：上游详情；`tab=conversations|models|records|route|settings`，默认 `conversations`。
  - `/live/upstreams/:upstream_id` 与 `/upstreams/:upstream_id/edit`：旧路径，分别重定向到详情分区与设置分区。
  - `/live/records?mode=history&request=<request_id>`：请求详情深链。

## Requirements

### REQ-NAV-001

- 一级导航 MUST 恰好为以下 7 项，顺序固定：总览、会话、上游、记录、分析、运行态、系统。
- 一级导航 MUST NOT 再出现“实时”“请求”“Upstreams”“Downstream Keys”。
- 每项 MUST 是可导航链接，active 状态按路径匹配；页面标题 MUST 与一级导航名称一致。上游项 MUST 指向 `/upstreams?presentation=live`，其余项使用无查询的 canonical 路径。
- 移动抽屉 MUST 按同一顺序列出 7 项；系统树 MUST 包含“访问密钥”及其两个子项。
- 命令面板 MUST 至少覆盖 7 个一级目的地与“系统 / 访问密钥”；记录历史模式与上游列表可作为带参数的额外目的地。
- Inputs: 一级导航、路由表、视口宽度、命令面板搜索词。
- Outputs: 稳定的 7 项导航、可访问的 active 状态、移动抽屉与命令面板目的地。
- covers: `../../prd.md#fr-12-管理-web`

### REQ-NAV-002

- 总览、会话、记录、分析、运行态与上游 MUST 共用同一个 **Live workspace** layout 与单一 **Live channel**。
- 在这些一级页面之间切换 MUST NOT 重建 SSE 连接、MUST NOT 丢失当前在途快照。
- 共享 provider MUST 订阅现有 topic 的并集；本主题新增页面 MUST NOT 要求新增 SSE topic（`live.sessions` 由 [`../conversation-persistence/SPEC.md`](../conversation-persistence/SPEC.md) 拥有，不属于本主题）。
- 会话详情与上游详情 MAY 挂载自己的 topic provider，但 MUST NOT 导致返回一级页面时重建共享连接。
- 连接状态与新鲜度 MUST 仍可读；完整数据新鲜度与重连细节仍在运行态页。
- Inputs: 一级导航切换、现有 SSE topic、详情路由。
- Outputs: 跨一级导航存活的单连接与在途状态。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-NAV-003

- 总览 MUST 位于 `/`，范围 MUST 为 `scope=live|history`，默认 `live`。
- 实时范围 MUST 复用当前 KPI、活动图、在途时间线与工作集/记录预览；历史范围 MUST 复用现有总览的时间范围、指标卡、趋势与按模型/上游分布。
- 历史范围 MUST 使用现有轮询节奏；实时范围 MUST 使用 **Live channel**。两者 MUST NOT 混用同一时刻的数据而不标注。
- `scope` 与历史 `range` MUST 写入 URL；刷新、前进/后退与分享 MUST 恢复同一范围。
- 空数据 MUST 显示“当前范围没有请求”，MUST NOT 伪造零值图。
- 原“概览”页面 MUST NOT 继续作为独立页面或独立一级项。
- Inputs: `scope`、`range`、实时 topic、历史聚合 API。
- Outputs: 单一总览页的实时与历史范围。
- covers: `../../prd.md#fr-12-管理-web`, `../../prd.md#fr-28-实时管理界面`

### REQ-NAV-004

- 会话 MUST 位于 `/live/sessions`，承载会话列表、排序、加载更多与会话详情入口；实时范围只展示 **Live conversation**，持久范围由 [`../conversation-persistence/SPEC.md`](../conversation-persistence/SPEC.md) 约束。
- 会话页 MUST NOT 再承载上游管理或上游运行态子视图；`work_set=upstreams` MUST 重定向到 `/upstreams?presentation=live`。
- 会话卡片与详情 MAY 显示目标上游名称、亲和与 scoped 调用记录；这些是会话数据，不是上游界面。
- 会话详情返回 MUST 回到 `/live/sessions`，并保留可恢复的排序与滚动位置（至少 URL 可恢复）。
- 会话页的实时范围 MUST 只来自在途与最近 5 分钟完成事件；持久会话列表与历史检索由 [`../conversation-persistence/SPEC.md`](../conversation-persistence/SPEC.md) 拥有。
- Inputs: `live.conversations`、`live.sessions`、`GET /api/conversations`、排序参数、会话详情路由。
- Outputs: 单一会话页与可返回的会话详情。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-NAV-005

- 记录 MUST 位于 `/live/records`，模式 MUST 为 `mode=live|history`，默认 `live`。
- 实时模式 MUST 保留在途与终态合并、暂停、20/50/100 上限、插入动效、在途抽屉与终态请求详情；MUST NOT 提供独立「仅终态」开关。
- 历史模式 MUST 保留时间范围、模型/上游/状态筛选、游标分页、跨页选择、批量更正、更正历史与请求详情。
- 两模式 MUST 共用列语义、列注册表与请求详情抽屉；**Column preference** MUST 仍按 `requests` 与 `live.records` 分开，MUST NOT 合并为一份偏好。
- 实时模式 MUST NOT 显示跨页选择列或批量更正；批量更正只在历史模式可用。
- `/requests` MUST 重定向到 `/live/records?mode=history`，并保留兼容的筛选参数。
- `/requests?request=<request_id>` MUST 重定向到 `/live/records?mode=history&request=<request_id>`；深链 MUST 不要求请求位于当前列表页或时间窗。
- 实时记录抽屉的“在请求页查看” MUST 改为“在记录历史中查看”，指向新的历史深链。
- 本需求 MUST NOT 新增服务端合并 topic；实时与历史继续使用各自现有数据源。
- Inputs: `mode`、实时 topic、历史请求 API、列注册表、列偏好。
- Outputs: 单一记录页的实时与历史模式、兼容深链与独立列偏好。
- covers: `../../prd.md#fr-12-管理-web`, `../../prd.md#fr-28-实时管理界面`

### REQ-NAV-006

- 分析 MUST 位于 `/live/analytics`，范围 MUST 为 `scope=live|history`，默认 `live`。
- 实时范围 MUST 复用模型性能、错误原因与热图；历史范围 MUST 复用原统计页的区间摘要、Token 构成、模型排名、质量与来源表。
- 实时范围 MUST 使用 **Live channel**；历史范围 MUST 使用现有轮询与区间 API。
- `scope` 与历史 `range` MUST 写入 URL；刷新、前进/后退与分享 MUST 恢复同一范围。
- 原“统计”页面 MUST NOT 继续作为独立页面或独立一级项。
- Inputs: `scope`、`range`、实时 topic、历史统计 API。
- Outputs: 单一分析页的实时与历史范围。
- covers: `../../prd.md#fr-12-管理-web`, `../../prd.md#fr-28-实时管理界面`

### REQ-NAV-007

- 运行态 MUST 位于 `/live/operations`，内容 MUST 保持完整数据新鲜度、路由与尝试、出站代理运行态与核心状态。
- 运行态 MUST NOT 引入实时/历史范围切换；它是实时工作区的运行健康页。
- 连接状态、stale/offline 横幅、重连倒计时与 topic 级降级 MUST 保持现有语义。
- 运行态 MUST 成为实时连接健康的主入口；其他实时页面只显示一行新鲜度摘要。
- Inputs: `live.system`、`live.routing`、`live.egress`、连接状态。
- Outputs: 可达的运行健康页与完整降级状态。
- covers: `../../prd.md#fr-28-实时管理界面`

### REQ-NAV-008

- 上游 MUST 保留为一级导航，位于 `/upstreams`；MUST NOT 与会话合并。
- 上游界面 MUST 提供 **Presentation**：`presentation=live|list|model`，默认实时；一级导航进入 MUST 使用 `?presentation=live`。
- 实时展示形式 MUST 复用上游运行态网格：启用状态、代理运行态、绑定模型数、5m/1h 请求与成功/失败、最后错误与最近测试；点击卡片 MUST 进入 `/upstreams/:upstream_id/conversations`。
- 列表展示形式 MUST 复用原 Upstreams 管理表：名称、base URL、认证方式、启用、绑定数量、最近测试结果，并保留创建、回收站、同步全部目录、详情、目录与策略、档位与归档入口；名称链接与“详情”按钮 MUST 进入 `/upstreams/:upstream_id/conversations`，不再提供独立编辑页。
- 模型展示形式 MUST 由 `../upstream-tier-board/SPEC.md` 定义：行是系统模型、列是 **Binding tier**，芯片是绑定该模型的上游；拖动 MUST 只改该 `(上游, 系统模型)` 的绑定档位，MUST NOT 在看板内增删绑定。
- 上游详情 MUST 位于 `/upstreams/:upstream_id/:tab`，分区依次为 `conversations`、`models`、`records`、`route`、`settings`；裸 `/upstreams/:upstream_id` MUST 重定向到 `/upstreams/:upstream_id/conversations`，并保留查询、hash 与 location state；未知 tab MUST 显示明确的不可用状态。
- 设置分区 MUST 承载完整上游编辑器（连接、请求策略、模型绑定与上游作用域模型路由），保存后 MUST 停留在当前分区并刷新上游与模型目录；实时与列表入口打开的详情返回 MUST 分别回到 `/upstreams?presentation=live` 与 `/upstreams?presentation=list`，直接深链默认返回列表；会话详情返回 `/live/sessions`。
- `/upstreams` 无 `presentation` 时 MUST 重定向到 `?presentation=list`，保留旧管理书签的落点；`/upstreams/new`、`/upstreams/trash` MUST 保持为管理路由；`/upstreams/:upstream_id/edit` MUST 重定向到 `/upstreams/:upstream_id/settings` 并保留查询、hash 与 state。
- 展示形式 MUST 写入 URL，刷新、前进/后退与分享 MUST 恢复同一形式；新增展示形式 MUST NOT 改变一级导航，只在上游界面内增加一个可寻址选项。
- 会话页 MUST NOT 再提供上游子视图；旧 `work_set=upstreams` MUST 重定向到实时展示形式。
- 命令面板 MUST 提供“上游 / 实时”“上游 / 列表”和“上游 / 模型”三个目的地。
- 本节 MUST NOT 引入独立的上游编辑路由；设置是详情的 `settings` 分区。
- Inputs: `presentation`、`live.upstreams`、上游管理 API、旧 `work_set` 参数。
- Outputs: 一级上游界面、三种展示形式、可恢复 URL 与兼容管理路由。
- covers: `../../prd.md#fr-12-管理-web`

### REQ-NAV-009

- 系统子导航 MUST 依次为：Cores、代理、计划任务、功能、访问密钥、模型、设置；`访问密钥` MUST 是一级页面，页内依次包含 `系统 API Key` 与 `下游密钥` 两个区块，其子项 MUST 是页内锚点，MUST NOT 作为两个独立的一级项。
- 下游密钥 MUST 位于 `/system/access-keys#downstream-keys`，内容 MUST 保持现有 Downstream Keys 能力：列表、创建后一次性明文、轮换、启用/禁用、允许模型、并发上限、最后使用时间。
- `/system/downstream-keys` 与 `/keys` MUST 重定向到 `/system/access-keys#downstream-keys`；`/system/api-keys` MUST 重定向到 `/system/access-keys#system-api-keys`。
- 移动端系统树 MUST 同步“访问密钥”及其两个锚点子项，MUST NOT 与“系统 API Key”混用名称。
- 系统 API Key 的功能与语义 MUST 保持不变。
- Inputs: 系统子导航、`/keys` 旧路由、下游 Key API。
- Outputs: 系统 → 访问密钥与兼容重定向。
- covers: `../../prd.md#fr-12-管理-web`

### REQ-NAV-010

- 旧路由 MUST 按以下规则重定向；重定向 MUST 保留可兼容的查询参数，未知参数可丢弃：
  - `/live` → `/?scope=live`
  - `/live?view=overview` → `/?scope=live`
  - `/live?view=conversations` → `/live/sessions`
  - `/live?view=conversations&work_set=upstreams` → `/upstreams?presentation=live`
  - `/live?view=records` → `/live/records?mode=live`
  - `/live?view=insights` → `/live/analytics?scope=live`
  - `/live?view=operations` → `/live/operations`
  - `/requests` → `/live/records?mode=history`
  - `/requests?request=<id>` → `/live/records?mode=history&request=<id>`
  - `/stats` → `/live/analytics?scope=history`
  - `/system/api-keys` → `/system/access-keys#system-api-keys`
  - `/system/downstream-keys` → `/system/access-keys#downstream-keys`
  - `/keys` → `/system/access-keys#downstream-keys`
  - `/upstreams` → `/upstreams?presentation=list`
- `/live/upstreams/:upstream_id` → `/upstreams/:upstream_id/:tab`，`?section=conversations|models|records|route|settings` 映射为对应 tab（缺省 `conversations`），其余查询保留，`section` 移除
- `/upstreams/:upstream_id/edit` → `/upstreams/:upstream_id/settings`
- 旧深链 MUST 继续打开同一实体；`/live/conversations/:downstream_key_id/:prompt_cache_key`、`/live/upstreams/:upstream_id` 与 `/upstreams/:upstream_id/edit` MUST 保持可达。
- 页面标题、返回链接、命令面板与移动抽屉 MUST 使用新目的地；旧标题 MUST NOT 继续出现。
- 未知路径 MUST 仍显示“页面未找到”，MUST NOT 被重定向到总览。
- Inputs: 旧 URL、查询参数、路由表。
- Outputs: 兼容重定向与新 canonical URL。
- covers: `../../prd.md#fr-12-管理-web`

### REQ-NAV-011

- 本主题 MUST NOT 修改后端 API、SSE topic、OpenAPI、数据库 schema 或 core 契约。
- **Column preference** MUST 继续按 `requests` 与 `live.records` 分区；MUST NOT 把两套偏好合并。
- 上游详情 MUST 采用路径分区，`settings` 分区承载完整编辑；MUST NOT 再保留独立的上游编辑页。
- 会话的实时范围 MUST 保持 5 分钟工作集语义；本主题 MUST NOT 增加历史会话检索（持久会话列表与检索由 [`../conversation-persistence/SPEC.md`](../conversation-persistence/SPEC.md) 拥有）。
- 功能开关 MUST NOT 隐藏一级导航、页面、展示形式或重定向。
- Inputs: 现有前后端契约。
- Outputs: 仅 Web 路由、页面组合、导航与文档变化。
- covers: `../../prd.md#fr-12-管理-web`, `../../prd.md#fr-28-实时管理界面`

## Verification

### VER-NAV-001

- Method: 路由与导航测试渲染 AppShell，断言一级导航 7 项、顺序、标签、active 状态与页面标题；检查移动抽屉与命令面板目的地。
- Pass condition: 7 项完全一致；不再出现“实时/请求/Upstreams/Downstream Keys”一级项；移动抽屉与命令面板包含新目的地。
- covers: `REQ-NAV-001`

### VER-NAV-002

- Method: 在共享实时工作区内挂载 mock LiveEngine，依次切换总览、会话、记录、分析、运行态与上游，记录连接创建次数与在途快照。
- Pass condition: 连接只创建一次；切换不丢在途行；返回页面后筛选/滚动至少可由 URL 恢复。
- covers: `REQ-NAV-002`

### VER-NAV-003

- Method: 渲染 `/`，切换 `scope=live|history` 与历史 `range`，刷新/前进/后退；构造空数据。
- Pass condition: 默认实时；URL 恢复同一范围；历史范围走轮询、实时范围走 SSE；空数据显示明确空态。
- covers: `REQ-NAV-003`

### VER-NAV-004

- Method: 渲染 `/live/sessions`，构造会话、排序与详情；访问旧 `work_set=upstreams`。
- Pass condition: 页面只有会话视图；上游子视图不存在；旧参数重定向到上游实时展示形式；详情返回保留可恢复状态。
- covers: `REQ-NAV-004`

### VER-NAV-005

- Method: 渲染 `/live/records`，分别验证实时/历史模式；访问 `/requests` 与 `/requests?request=<id>`；切换列偏好。
- Pass condition: 实时模式保留暂停/插入与在途抽屉，状态筛选隐式只显示终态，且无选择列；历史模式保留分页/批量更正/更正历史；深链重定向并打开同一请求；两套列偏好互不影响。
- covers: `REQ-NAV-005`

### VER-NAV-006

- Method: 渲染 `/live/analytics`，切换实时/历史范围与历史区间；刷新/前进/后退。
- Pass condition: 实时范围显示模型性能/错误/热图；历史范围显示区间摘要/Token/模型排名/质量/来源；URL 恢复同一范围。
- covers: `REQ-NAV-006`

### VER-NAV-007

- Method: 渲染 `/live/operations`，模拟 stale/offline/topic 降级。
- Pass condition: 完整新鲜度、路由、代理与核心状态可见；连接横幅与重连倒计时保持现有语义；其他实时页面只显示一行摘要。
- covers: `REQ-NAV-007`

### VER-NAV-008

- Method: 渲染 `/upstreams`，切换 `presentation=live|list|model`；访问旧 `/upstreams`、创建/详情/回收站；点击实时卡片与列表详情入口；确认模型展示形式入口可寻址。
- Pass condition: 三种展示形式入口与 URL 正确；旧 `/upstreams` 落到列表；管理动作仍可用；实时卡片与列表详情入口都进入 `/upstreams/:upstream_id/conversations`，设置分区承载完整编辑且保存后留在当前分区；旧 `/upstreams/:upstream_id/edit` 与 `/live/upstreams/:upstream_id?section=` 正确重定向；新增展示形式不改一级导航；看板内容与拖动由 `../upstream-tier-board/SPEC.md` 的 `VER-UTB-007` 与 `VER-UTB-008` 覆盖。
- covers: `REQ-NAV-008`

### VER-NAV-009

- Method: 渲染系统页，检查子导航顺序；访问 `/system/access-keys`、`/system/api-keys`、`/system/downstream-keys` 与 `/keys`；检查移动树。
- Pass condition: 子导航顺序正确；`访问密钥` 页面同时显示两个区块，子项锚点可定位；旧路径重定向到对应锚点；系统 API Key 不受影响。
- covers: `REQ-NAV-009`

### VER-NAV-010

- Method: 逐条访问 REQ-NAV-010 的旧 URL，带兼容查询参数与深链；访问未知路径。
- Pass condition: 每条都落到新 canonical URL 并保留可兼容参数；旧深链打开同一实体；未知路径显示未找到。
- covers: `REQ-NAV-010`

### VER-NAV-011

- Method: 检查 `git diff` 的 server/core/OpenAPI/schema 范围；检查列偏好 key；检查功能开关对导航的影响。
- Pass condition: 后端与契约无变化；列偏好仍为两套；功能开关不隐藏导航、页面、展示形式或重定向。
- covers: `REQ-NAV-011`

## Related ADRs

- [ADR 0020: 系统 → 模型承载清单、路由与价格](../../adr/0020-model-config-under-system.md)
- [ADR 0022: 实时管理面采用单 SSE 通道](../../adr/0022-live-sse-with-core-active-snapshot.md)
- [ADR 0043: 记录表列偏好保存在浏览器侧并由共享列注册表服务](../../adr/0043-record-table-column-preferences.md)
- [ADR 0047: 实时记录在前端合并活跃快照与终态记录](../../adr/0047-live-records-merge-active-client-side.md)
- [ADR 0050: 一级导航收敛为七个目标页](../../adr/0050-top-level-navigation-convergence.md)
- [ADR 0052: 绑定档位以上游档位为缺省](../../adr/0052-binding-tier-default-and-override.md)
- [ADR 0054: 上游详情采用路径分区并吸收设置页](../../adr/0054-upstream-detail-tabs-and-settings.md)
- [ADR 0055: 会话改为持久化实体，OMP 元数据由可选插件补入](../../adr/0055-persist-conversations-as-durable-entities.md)
