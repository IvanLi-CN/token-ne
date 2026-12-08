# 价格台账绑定与共享

> 本文件是主题需求契约。当前实现事实、覆盖与 rollout 见 `IMPLEMENTATION.md`；生命周期、替换与兼容性见 `HISTORY.md`。

## Context and Scope

- Context: 上游可能同时或分别提供同一个官方模型的不同品质变体；下游用不同名称的系统模型区分它们，但成本必须按官方模型的价格计算。现有价格档案（legacy Price profile）按 `(model_id, upstream_id|null)` 持有，变体只能各自复制价格，报价、审核与重算重复，且无法表达“多个系统模型共享一个官方价”。
- In scope: 共享价格台账实体；系统模型到台账的多对一绑定；台账作用域到受控价格源行的多对一映射；模型编辑页内的台账选择与内联新建；台账级时间轴、上游覆盖、锁、报价、重算与审计；从按模型档案的迁移。
- Out of scope: 修改成本公式、core 或 `/internal/v1`；任意远程价格源；自动合并价格相同的台账；源价与现价的对比/差异视图；模型级价格覆盖（需要独立价格时改用独立台账）。
- Supersession: 本 spec 取代 `../../prd.md#fr-20-价格管理`、`../../prd.md#fr-21-第三方价格获取与快捷同步` 与 `../../prd.md#fr-22-模型管理与用量归因` 中按 `(model_id, upstream_id|null)` 持有价格档案、在价格区（含清单与上游覆盖）编辑价格、按模型生成报价、名称匹配与归一化、`price_profile_locked` 与 profile 级锁定的描述；取代 `model-upstream-management` 的 `REQ-MUM-007`、`REQ-MUM-008`、`REQ-MUM-011`、`REQ-MUM-012` 中 per-model profile、报价目标、匹配方式与归一化、锁与价格编辑入口条款，`VER-MUM-003` 的 `normalized` 用例随之失效；取代 `price-timeline` 的 `REQ-PTL-001`、`REQ-PTL-005`、`REQ-PTL-006`、`REQ-PTL-007`、`REQ-PTL-008` 中档案键、报价目标、锁粒度与价格编辑入口条款；`api.md` 的“价格 API”一节按台账端点重标，其余按模型端点与 `price_profile_locked` 降级为 pre-ledger 兼容读取；旧写入口 MUST 被拒绝（不是仅弃用，见 `docs/api.md`），不得保留会改写台账全部绑定模型价格的模型级写入。报价审核、时间轴版本与重算执行机制继续沿用；档案键、锁粒度、报价目标、匹配方式与价格编辑入口按本 spec 改变。

## Terms and Interfaces

- **Price ledger** (价格台账): 一个可被多个系统模型共享的价格身份，拥有一个全局价格时间轴与零到多个上游覆盖时间轴；包含全部计费 token 维度与上下文阶梯，单位为 USD / 一百万 tokens；`null` 表示未知，`0` 表示免费。锁与 `pricing_version` 是台账级元数据。
- **Price ledger binding** (价格台账绑定): 系统模型到价格台账的多对一绑定；每个系统模型恰好绑定一个台账，一个台账可被多个模型引用。改绑记录 binding effective instant，只影响该时刻之后的事件计价，不改写历史费用。
- **Price ledger scope** (价格台账作用域): 一个价格台账在全局或某个上游覆盖下的计价范围，键为 `(ledger_id, upstream_id|null)`；每个作用域拥有独立的价格时间轴、报价基线与至多一个价格源映射。
- **Price profile** (价格档案, legacy): 旧实现中按 `(model_id, upstream_id|null)` 持有的价格集合；本 spec 用 **Price ledger** 取代它，仅用于迁移与兼容读取。
- **Price source mapping** (价格源映射): 价格台账作用域到受控价格源行 `(source_id, source_model_id)` 的多对一映射；一个作用域至多一个映射，一个源行可被多个作用域引用。映射只用于报价生成与源价填入，不是运行时计价外键。
- **Source fill** (源价填入): 在台账作用域时间轴编辑器中，把映射源行的非空计费维度写入当前草稿的显式动作；不保存、不创建修订、不排队重算，也不提供源价与现价的对比视图；界面只显示已填入/源未提供的项数与未保存状态。
- **Ledger-scoped override** (台账级上游覆盖): 属于一个价格台账、作用于一个上游的价格时间轴；同一台账的全部绑定模型共享它，锁仍由台账级锁覆盖。
- Interfaces: 管理 API 位于 `/api`；`GET|POST /api/price-ledgers`（请求可带 `bind_model_id`，在同一事务创建台账、首条绑定行与模型的 `price_ledger_id`/`price_ledger_bound_at`，满足内联新建的原子性）、`GET|PATCH|DELETE /api/price-ledgers/{ledger_id}`、`POST /api/price-ledgers/{ledger_id}/archive|restore`（无 purge/硬删路径；archive 与 `DELETE /api/price-ledgers/{ledger_id}` 别名在存在未归档绑定模型时返回 `409 price_ledger_blocked`，`details.models` 以逗号分隔列出阻塞模型）、`POST /api/price-ledgers/{ledger_id}/lock`、`POST /api/price-ledgers/{ledger_id}/unlock`、`GET /api/price-ledgers/{ledger_id}/timeline?upstream_id={id}`（只读；时间轴写入走 `PUT /api/models/{model_id}/price-timeline`，由事务内的绑定解析目标台账）、`GET|PUT|DELETE /api/price-ledgers/{ledger_id}/source-mapping?upstream_id={id}`；`PUT /api/models/{model_id}` 接受 `price_ledger_id`，并返回 `price_ledger_bound_at`；改绑生效时刻 MUST 由服务器取提交事务时刻写入，客户端 MUST NOT 携带 `binding_effective_at`（携带即 `422 invalid_binding_effective_at`），且服务器写入的时刻 MUST 严格晚于该模型 `effective_at` 最大的绑定行的 `coalesce(released_at, effective_at)`（含已释放行），否则 `422 invalid_binding_effective_at`；`POST /api/models/{model_id}/price-ledger-bindings/backfill`（管理员）接受显式的过去 `effective_at`、目标 `ledger_id` 与 `reason`，用于补写覆盖 `ledger_unresolved` 事件的绑定区间；`POST /api/price-ledgers/{ledger_id}/restore` 在名称被活跃台账占用时返回 `409 ledger_name_taken`；`GET /api/models` 返回模型绑定的台账摘要；报价与重算载荷使用 `ledger_id` + `upstream_id|null`；锁定错误码为 `price_ledger_locked`，映射源行缺失使用 `quote_not_applicable`，`stale_price_quote` 只表示基线冲突；core 配置与 `/internal/v1` 不变。

## Requirements

### REQ-PLB-001

- 价格台账 MUST 是一等共享实体：每个台账有稳定 ID、唯一名称、一个全局时间轴、零到多个上游覆盖时间轴、台账级锁，以及每个作用域至多一个价格源映射。
- 台账 MUST NOT 隶属于某个系统模型；删除模型 MUST NOT 删除台账；一个台账 MAY 被零到多个模型绑定。
- 每个系统模型 MUST 恰好绑定一个价格台账。
- 创建路径 MUST 定义初始时间轴：没有任何保留台账时，手工创建模型以表单价格作为全局作用域首段；从价格源目录安装模型以快照价格作为全局作用域首段，并把全局作用域映射到被安装的源行；同名模型已存在时，目录安装 MUST NOT 覆盖现价或现有映射，只有 owner 显式确认后才追加新的全局区段或替换映射，并写审计；从上游绑定表单创建预设或在模型编辑页内联新建台账时，MUST NOT 写入任何区段或伪价段（未定价空洞即“现在无区段覆盖”，`pricing_gap=true` 由读取时按无覆盖计算，无需持久列），保存时间轴草稿后才生成首段。已存在的模型 MUST 保留当前绑定，目录安装 MUST NOT 隐式改绑。
- 重建已删除的同名模型时，系统 MUST 依据 `model_price_ledger_bindings` 中该 `model_id` 的 `effective_at` 最大行解析保留的台账并重新绑定，MUST NOT 按名称匹配、MUST NOT 依赖审计；若该台账仍存在且未归档，MUST 复用它，且仅在创建时刻无区段覆盖时保持空洞（不写伪价段），MUST NOT 重建首段、MUST NOT 创建同名第二台账、MUST NOT 删除仍服务其他绑定模型的未来区段；若该台账已归档，MUST 新建台账并写审计。模型从归档恢复时若其绑定台账已归档，MUST 新建并绑定一个未归档台账（带未定价空洞）并写审计，MUST NOT 绑定到归档台账。目录安装在同名模型已存在时 MUST 复用该模型及其台账，MUST NOT 创建第二个台账。
- 删除台账 MUST 只表示归档（`archived_at`/`archived_by`/`archive_reason`，与 archive-and-retention 一致），MUST NOT 提供硬删路径：台账自有的 `price_revisions`、时间轴与区段受不可变价格历史保护。归档 MUST 仅在**当前无未归档绑定模型**时允许（仅有绑定历史、或仅被已归档模型绑定，都不阻塞归档），存在未归档绑定模型时 MUST 拒绝并列出阻塞模型。归档台账 MUST 保留并可被事件时点解析与全量重算读取；台账名 MUST 只在未归档台账间唯一。`POST /api/price-ledgers/{ledger_id}/restore` MUST 在名称未被活跃台账占用时清除归档；名称已被占用时 MUST 返回 `409 ledger_name_taken` 并保持归档，成功与冲突都必须写审计。
- Inputs: 台账创建、重命名、删除、模型创建、目录安装、上游预设创建、模型绑定、绑定数量、历史引用。
- Outputs: 台账与绑定事实；每个模型恰好一个台账；创建路径有明确首段或未定价空洞；被引用台账不可硬删。
- covers: `../../prd.md#fr-20-价格管理`, `../../prd.md#fr-22-模型管理与用量归因`

### REQ-PLB-002

- 模型编辑页 MUST 提供一个 `价格台账` 单控件（下拉或等价），列出已有台账的名称、全局作用域的来源行与当前价格、上游覆盖数量、价格源映射数量、绑定模型数与锁状态，并在末项提供 `新建价格台账…`。Summary MUST NOT 把某个上游覆盖的价格冒称为台账唯一当前价。
- 选择已有台账 MUST 只改变草稿绑定；保存模型元数据时提交绑定。新建台账 MUST 在模型编辑页内联展开名称输入，创建并绑定 MUST 原子完成，MUST NOT 跳转页面。
- 模型已绑定该台账时，下方时间轴 MUST 直接可编辑；选择另一个台账时，保存绑定前下方时间轴 MUST 是只读预览，MUST NOT 接受草稿编辑。保存绑定成功后，编辑器才可编辑，并按其自身的发布流程提交。绑定保存与时间轴发布 MUST 是两个事务；取消或切换台账只丢弃本地视图状态。
- 改绑 MUST 记录 binding effective instant，且 MUST NOT 改写历史用量或自动排队重算。`重算历史` 默认 MUST 只处理 `occurred_at >= binding_effective_at` 的事件；`binding_effective_at` 由服务器取事务时刻写入（不可回填），因此默认边界 MUST NOT 落到改绑提交之前；改写更早事件 MUST 使用独立的 `重算全部历史（含改绑前）` 显式确认并记录审计。`GET /api/models` 的台账摘要 MUST 返回全局作用域摘要、覆盖数量与映射数量；完整作用域列表由 `GET /api/price-ledgers/{ledger_id}` 返回。
- 改绑 MUST 写审计事实，记录操作者、旧台账、新台账、生效时刻与结果。
- 模型清单 MAY 显示台账名与当前价格摘要，但 MUST NOT 承载完整价格编辑器；价格编辑入口 MUST 留在模型编辑页。
- Inputs: 模型、当前绑定、可用台账列表、新台账名称（改绑生效时刻由服务器取提交事务时刻生成，不作为输入）。
- Outputs: 提交后的绑定、审计事实、可选的重算批次；只读预览与可编辑状态明确。
- covers: `../../prd.md#fr-22-模型管理与用量归因`, `../../../DESIGN.md#系统--模型清单路由价格连续长列表`

### REQ-PLB-003

- `新建价格台账…` MUST 在模型编辑页内联创建台账并绑定当前模型；创建后 MUST 在同一页面显示该台账的全局时间轴编辑器，MUST NOT 跳转。
- 时间轴编辑器 MUST 提供 `从价格源填入` 动作：按官方模型 ID、供应商或名称搜索受控价格源目录；选中一行后，把该行非空的计费维度写入当前草稿，并把当前台账作用域的价格源映射设为该行。
- 源价填入 MUST NOT 展示源价与当前价的对比或差异视图；MUST NOT 保存、创建价格修订或排队重算；界面 MUST 显示已填入/源未提供的项数和未保存状态；用户 MUST 能继续调整并显式保存。
- 源行缺失的维度 MUST 保持草稿原值；`null` 表示未知，`0` 表示免费。没有选中源行时，手工填写 MUST 仍然可用。
- 映射变更 MUST NOT 单独改价，随草稿保存一起提交。
- Inputs: 台账草稿、作用域、源目录搜索词、选中的源行、当前草稿价格。
- Outputs: 更新后的草稿价格、作用域映射与填入摘要；无新修订、无重算任务。
- covers: `../../prd.md#fr-20-价格管理`, `../../prd.md#fr-21-第三方价格获取与快捷同步`, `../../../DESIGN.md#系统--模型清单路由价格连续长列表`

### REQ-PLB-004

- 一个价格台账作用域 MUST 至多有一个 `(source_id, source_model_id)` 映射；一个源行 MAY 被多个作用域映射。
- 映射 MUST 只用于报价生成与源价填入，MUST NOT 作为运行时计价外键；成本仍由作用域时间轴决定。
- 源行在当前数据集缺失或已废弃时，系统 MUST 保留作用域现价并显示 `source_missing` 状态；MUST NOT 自动删除映射或把价格置零。该作用域 MUST NOT 生成报价；应用返回 `quote_not_applicable`，`stale_price_quote` 只表示基线冲突。
- 映射变更 MUST NOT 直接改价；只有报价应用或源价填入后的保存才产生新修订。
- Inputs: 台账作用域、源目录版本、映射变更、源行状态。
- Outputs: 作用域映射、报价目标、`source_missing` 状态；现价保持不变直到显式保存。
- covers: `../../prd.md#fr-21-第三方价格获取与快捷同步`

### REQ-PLB-005

- 一次价格同步 MUST 为每个价格台账作用域（全局或每个上游覆盖）至多生成一条报价，而不是为每个绑定模型各生成一条；同一 run 内同一 `(ledger_id, upstream_id)` MUST 至多一行报价目标。
- 没有显式映射的作用域 MUST NOT 生成报价；owner MUST 先通过源价填入或显式映射建立映射。MUST NOT 使用台账名称或绑定模型 ID 做名称回退。
- 有显式映射的作用域 MUST 只按该源行报价，匹配方式为 `explicit`。
- 报价基线 MUST 是目标作用域的当前区段修订、时间轴版本与价格源映射身份 `(source_id, source_model_id)`；应用时任一变化 MUST 以 `stale_price_quote` 拒绝。映射建立、替换或删除 MUST 使该作用域已生成但未应用的报价过期。
- 应用报价 MUST 更新目标作用域的时间轴，并在同一事务中为应用时绑定的全部模型排队重算：一个批次，每个模型一个 job。
- 锁定台账 MUST 要求显式确认；自动同步 MUST 跳过锁定台账。锁语义按 REQ-PLB-006 的台账级锁执行。
- Inputs: 价格源数据集、作用域映射、作用域当前时间轴、选中的报价。
- Outputs: 作用域级报价、更新时间轴、一个覆盖全部绑定模型的重算批次。
- covers: `../../prd.md#fr-21-第三方价格获取与快捷同步`, `../price-timeline/SPEC.md`

### REQ-PLB-006

- 全局时间轴与上游覆盖时间轴 MUST 以 `(ledger_id, upstream_id|null)` 为键；同一台账的全部绑定模型共享它们。
- 锁 MUST 是台账级，锁定错误码为 `price_ledger_locked`：同一台账的全局与全部上游覆盖共享一个锁；对任一时间轴改价或应用报价 MUST 要求显式解锁确认；自动同步 MUST 跳过锁定台账。
- 上游覆盖 MUST 是台账级；某个模型需要不同覆盖或独立锁时 MUST 绑定到另一个台账，MUST NOT 引入模型级覆盖或覆盖级锁。
- 台账 MUST 拥有一个 `pricing_version` 单调递增计数器；任一时间轴发布 MUST 在同一事务递增它，并在同一事务为全部绑定模型排队重算。新版本 MUST 只取代其捕获绑定区间被新 job 覆盖的排队或运行中任务；绑定区间未被覆盖的旧 job MUST 继续执行，MUST NOT 仅凭更大的台账版本取代。MUST NOT 依赖单个模型的 `pricing_version` fan-out。
- 绑定历史 MUST 以半开区间 `[effective_at, released_at)` 的持久行保存，同一模型任一时刻 MUST 至多一条 `released_at IS NULL` 的行；改绑 MUST 在同一事务把旧行 `released_at` 置为新绑定的 `effective_at` 并写入新行；删除模型只写 `released_at`，MUST NOT 删除这些行。`models.price_ledger_bound_at` MUST 在模型创建、迁移与每次改绑时写入，MUST NOT 为空。
- 编辑共享台账价格 MUST 在界面列出受影响模型，并在保存后排队重算；历史事件 MUST NOT 自动改写。
- Inputs: 台账、作用域、锁状态、绑定模型集合、价格编辑。
- Outputs: 台账级时间轴与覆盖、受影响模型列表、重算批次。
- covers: `../../prd.md#fr-20-价格管理`, `../price-timeline/SPEC.md`

### REQ-PLB-007

- 摄取 MUST 先按 `resolved_model`（为空时使用 `requested_model`）解析模型，再按事件 `occurred_at` 从 `model_price_ledger_bindings` 的保留行解析该时刻生效的台账，最后选择该台账作用域的覆盖区段或全局区段；每次成功写入 `cost_usd`/`price_revision_id` 的摄取或重算 MUST 在同一条更新里把 `price_resolution_state` 写为 `resolved`（未定价空洞时为 `unpriced_gap`），MUST NOT 让已重定价的事件继续停留在 `ledger_unresolved`；绑定表 MUST 是事件时点台账解析的唯一权威，审计只提供过程证据，MUST NOT 作为解析输入。MUST NOT 直接用模型当前绑定的台账给更早的事件计价；无法解析事件时点台账时，费用 MUST 为 `null`，并在可查询的解析状态中标记为 `ledger_unresolved`。`ledger_unresolved` 事件保持 `cost_usd=null`，默认与全量重算都 MUST NOT 用当前台账改写它们；要重定价 MUST 先经显式审计动作补写覆盖该时刻的绑定区间，再随全量历史重算处理。补写 MUST 经 `POST /api/models/{model_id}/price-ledger-bindings/backfill`，MUST 为管理员限定、要求显式过去 `effective_at` 与 `reason`、写 `model_price_ledger_binding.backfill` 审计，并按位置补写：早于最早绑定行时前置一条闭区间行，落在已关闭区间内时切分该区间，落在两个绑定区间之间（如 model purge 后重建留下的空档）时插入闭区间行 `[effective_at, 下一绑定行的 effective_at)`；`effective_at` MUST 严格早于当前未释放绑定行的 `effective_at`（落在开放区间内时以 `422 invalid_binding_effective_at` 拒绝），且 MUST NOT 等于任何已存在绑定行的 `effective_at`（相等时同样以 `422 invalid_binding_effective_at` 拒绝），因此补写不能改变当前绑定；补写 MUST NOT 改变当前绑定、`models.price_ledger_id`、`price_ledger_bound_at` 或 `billing_revision_id`；补写后该模型“最近一条绑定行”仍定义为 `effective_at` 最大的行。
- 重算 MUST 以事件发生时生效的台账绑定为准。每个重算 job MUST 在入队时捕获 `ledger_id`、`binding_effective_at`、下一条绑定的生效时刻与台账 `pricing_version`，并只处理落在该绑定区间内、且解析到该台账的事件；调度延迟或之后改绑 MUST NOT 改变 job 的处理范围。`重算全部历史（含改绑前）` MUST 为该模型每个历史绑定区间（含已关闭区间）各生成一个 job，MUST NOT 只覆盖当前区间。更早事件 MUST 仅在显式 `重算全部历史（含改绑前）` 确认下改写，并记录审计。重算 MUST NOT 把旧台账事件跨台账改写到新台账。
- `models.billing_revision_id` MUST 只表示**最近一次改绑或时间轴发布事务写入的全局作用域区段快照**，仅作兼容读缓存；上游覆盖 MUST 由台账作用域读取，MUST NOT 写入该列。改绑与任一时间轴发布（含报价应用）MUST 在同一事务写入该快照，空洞时置 `null`。未来区段到点生效时没有写入事务，因此 `billing_state` 的当前修订 MUST 在读取时按时间轴计算，MUST NOT 直接采用该列；MUST NOT 把该列当作事件时点计价的权威来源。`model_prices` MUST 降级为兼容缓存并在迁移后移除；两者 MUST NOT 作为事件时点计价的权威来源。
- `usage_events` MUST 继续只记录 `price_revision_id`，MUST NOT 新增逐行台账 ID。
- core 配置与 `/internal/v1` MUST 保持不变。
- Inputs: 用量事件、模型绑定、binding effective instant、台账作用域时间轴、上游作用域。
- Outputs: 事件费用与所用价格修订；未知价格仍为 `null`；改绑前事件不被默认重算。
- covers: `../../prd.md#fr-20-价格管理`, `../price-timeline/SPEC.md`

### REQ-PLB-008

- 迁移 MUST 为每个现有模型创建一个以模型 ID 命名的台账，把该模型的全局时间轴与上游覆盖迁入，并建立绑定；迁移绑定 MUST 使用 `-infinity` 或该模型最早区段的开始时刻作为 `effective_at`，使迁移前事件仍能解析到该台账。相邻相同价格区段 MAY 保持独立，MUST NOT 自动合并。
- 迁移 MUST 为每个现有模型创建台账；MUST 另为仅存在于保留价格历史（`price_revisions`/`price_timelines`）中、已不在 `models` 的 `model_id` 创建归档台账，把对应历史行映射到该台账，并为每个这样的台账补一条覆盖迁移前时刻的绑定区间（`effective_at = -infinity`，`released_at` 取其释放/删除时刻或保持开放），使这些模型的历史事件仍能解析到该台账；MUST NOT 让不可变历史失去台账归属，也 MUST NOT 让这类模型的事件永久停在 `ledger_unresolved`。迁移 MUST NOT 根据名称猜测源行映射；没有持久化映射的作用域 MUST 保持未映射。
- 迁移 MUST NOT 自动合并价格相同的台账；合并 MUST 由 owner 显式改绑并删除空台账。
- 旧模型作用域读取端点 MAY 解析到模型当前绑定的台账以保持兼容；新写入 MUST 使用台账与作用域 ID。
- 删除模型 MUST 释放当前绑定（保留带生效区间的绑定历史行，供事件时点解析与审计），并保留台账与历史；重建同名模型 MUST 复用并重新绑定仍存在且未归档的台账，台账已归档时 MUST 新建并写审计；删除台账 MUST 遵守 REQ-PLB-001（仅归档）。
- Inputs: 现有模型、时间轴、覆盖、价格修订、绑定。
- Outputs: 每模型一个初始台账与绑定；历史价格与审计保留；重建模型复用台账。
- covers: `../../prd.md#fr-20-价格管理`, `../../prd.md#fr-22-模型管理与用量归因`

### REQ-PLB-009

- 台账创建、重命名、删除、绑定变更、映射变更、锁定或解锁、时间轴发布、报价应用、重算入队与全量历史重算确认 MUST 写审计事实。
- 绑定变更审计 MUST 记录操作者、模型 ID、旧台账、新台账、binding effective instant 与结果，作为过程证据；事件时点台账解析与全量历史重算 MUST 以 `model_price_ledger_bindings` 为准，MUST NOT 读取审计解析区间。
- 源价填入是草稿动作，MUST NOT 单独写审计；保存时随作用域时间轴写入审计。
- Inputs: 操作者、台账、作用域、绑定、映射、时间轴版本、结果。
- Outputs: 可追溯的审计事实；草稿动作不产生审计。
- covers: `../../prd.md#fr-22-模型管理与用量归因`

## Verification

### VER-PLB-001

- Method: store/API 测试覆盖台账创建、重命名、删除、模型创建、目录安装、上游预设创建、内联新建、重建同名模型、绑定与历史引用。
- covers: `REQ-PLB-001`, `REQ-PLB-008`
- Pass condition: 每个模型恰好一个台账；手工/目录路径写入首段，预设/内联新建路径不写入任何区段或伪价段，`billing_revision_id` 为 `null` 且 `pricing_gap=true` 由读取计算；目录安装遇到同名模型时不覆盖现价或映射；重建同名模型按绑定表 `effective_at` 最大行复用未归档的保留台账，台账已归档则新建并写审计；台账无硬删路径，仅存在未归档绑定模型时归档被拒绝，仅有绑定历史或仅被已归档模型绑定的台账可以归档；`restore` 在名称被占用时返回 `409 ledger_name_taken`；model restore 在绑定台账已归档时新建未归档台账（带空洞）并写审计；迁移为已删除模型的保留历史创建归档台账，并补 `-infinity` 起的绑定区间使这些模型的历史事件解析到该台账、迁移后不再产生 `ledger_unresolved`；迁移不自动合并。

### VER-PLB-002

- Method: Web 测试覆盖模型编辑页的台账下拉、选择已有台账、只读预览、保存绑定、内联新建、改绑审计与重算范围。
- covers: `REQ-PLB-002`
- Pass condition: 已绑定台账的时间轴直接可编辑；切换到另一个台账时只读预览，保存后绑定生效并可编辑；新建台账不跳转并原子创建与绑定；改绑以服务器事务时刻写入生效区间（同一事务把旧行 `released_at` 置为该时刻）、写入 `billing_revision_id` 快照与 `billing_revision_scope='global'`（空洞时为 `null`）并保持 `price_ledger_bound_at` 非空；客户端携带 `binding_effective_at` 或不晚于 `effective_at` 最大的绑定行（含已释放行）时以 `422 invalid_binding_effective_at` 拒绝；重叠绑定在提交时被排他约束拒绝；指向其他台账或作用域修订的缓存在延迟三列外键上被拒绝；改绑本身 MUST NOT 产生重算批次，默认重算只覆盖改绑后事件且边界不早于提交时刻；审计记录旧/新台账与生效时刻。

### VER-PLB-003

- Method: Web 测试覆盖源价搜索、作用域映射、填入摘要、缺失维度保留与未保存状态。
- covers: `REQ-PLB-003`
- Pass condition: 填入只更新草稿并设置当前作用域映射；不显示对比或差异视图；显示已填入/未提供项数；不创建修订、不排队重算；编辑器保持打开。

### VER-PLB-004

- Method: store 测试覆盖作用域映射基数、源行缺失/废弃、`source_missing` 与 `quote_not_applicable`。
- covers: `REQ-PLB-004`
- Pass condition: 一个作用域最多一个映射；一个源行可被多个作用域映射；源行缺失时现价不变、状态为 `source_missing`、不生成报价、应用返回 `quote_not_applicable`；映射变更不直接改价。

### VER-PLB-005

- Method: 报价与重算集成测试覆盖作用域级报价、无映射不报价、基线冲突、台账级锁、台账 `pricing_version` 取代与绑定模型 fan-out。
- covers: `REQ-PLB-005`, `REQ-PLB-006`
- Pass condition: 每个作用域每次同步至多一条报价；无映射不生成报价且无名称回退；修订、时间轴版本或映射任一变化返回 `stale_price_quote`；锁定台账自动同步跳过；应用后一个批次包含全部绑定模型的 job；新的台账版本只取代绑定区间被覆盖的排队任务，未覆盖的旧 job 继续执行。

### VER-PLB-006

- Method: 用量摄取与重算测试覆盖绑定解析、事件时点台账解析、改绑 epoch、跨台账保护、缓存与 core 快照。
- covers: `REQ-PLB-006`, `REQ-PLB-007`
- Pass condition: 事件按事件时点生效台账的作用域计价；当前台账不用于更早事件；无法解析时费用为 `null` 且状态为 `ledger_unresolved`，且默认与全量重算都不会用当前台账改写它；覆盖优先于全局；重算 job 只处理入队时捕获的绑定区间；全量历史重算为每个历史绑定区间（含已关闭区间）生成一个 job，需显式确认；前缀补写后 `ledger_unresolved` 事件在补写区间内被重算且补写本身不改当前绑定或缓存；落在已关闭区间内的补写切分该区间；补写端点在非管理员、缺少 `reason`、`effective_at` 不在过去或落在当前开放区间时被拒绝；重定价后事件状态从 `ledger_unresolved` 变为 `resolved`；未来区段到点生效且无写入事务时，`billing_state.price_revision_id` 按时间轴读取，`models.billing_revision_id` 保持上次写入值；`/internal/v1` 与 core 配置不变。

### VER-PLB-007

- Method: 迁移测试覆盖现有模型、时间轴、覆盖、旧端点兼容、删除与重建行为。
- covers: `REQ-PLB-008`
- Pass condition: 每个模型迁移后有一个台账与绑定，且迁移绑定能解析迁移前事件；旧读取端点解析到当前台账；删除模型保留台账并保留绑定历史行；重建同名模型复用未归档台账；仅绑定到未归档模型的台账归档被拒绝，仅有绑定历史或仅被已归档模型绑定的台账可以归档且归档后仍可被事件时点解析；已被归档再重建的同名模型新建台账；model purge 后重建复用未归档台账；台账不存在硬删路径。

### VER-PLB-008

- Method: 审计测试覆盖台账、作用域、绑定、映射、锁、时间轴、报价、重算与全量历史重算。
- covers: `REQ-PLB-009`
- Pass condition: 每个管理 mutation 写一条审计；绑定审计含旧/新台账与生效时刻；源价填入在保存前不写审计。

## Related ADRs

- [共享价格台账与按作用域价格源映射](../../adr/0041-shared-price-ledgers.md)

## Visual Evidence

- None

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
- `../model-upstream-management/SPEC.md`
- `../price-timeline/SPEC.md`
- `../../../GLOSSARY.md`
