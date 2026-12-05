# 价格台账绑定与共享

> 本文件是主题需求契约。当前实现事实、覆盖与 rollout 见 `IMPLEMENTATION.md`；生命周期、替换与兼容性见 `HISTORY.md`。

## Context and Scope

- Context: 上游可能同时或分别提供同一个官方模型的不同品质变体；下游用不同名称的系统模型区分它们，但成本必须按官方模型的价格计算。现有价格档案（legacy Price profile）按 `(model_id, upstream_id)` 持有，变体只能各自复制价格，报价、审核与重算重复，且无法表达“多个系统模型共享一个官方价”。
- In scope: 共享价格台账实体；系统模型到台账的多对一绑定；台账到受控价格源行的多对一映射；模型编辑页内的台账选择与内联新建；台账级时间轴、上游覆盖、锁、报价、重算与审计；从按模型台账的迁移。
- Out of scope: 修改成本公式、core 或 `/internal/v1`；任意远程价格源；自动合并价格相同的台账；源价与现价的对比/差异视图；模型级价格覆盖（需要独立价格时改用独立台账）。
- Supersession: 本 spec 取代 `../../prd.md#fr-20-价格管理` 与 `../../prd.md#fr-22-模型管理与用量归因` 中按 `(model_id, upstream_id)` 持有价格档案（legacy Price profile）、并在价格区编辑全局价格的描述，取代 `model-upstream-management` 中“每个系统模型持有自己的全局价格档案”的条款，以及 `price-timeline` 中以 `(model_id, upstream_id)` 为价格档案键的条款；报价审核、锁、时间轴版本与重算机制继续沿用。

## Terms and Interfaces

- **Price ledger** (价格台账): 一个可被多个系统模型共享的价格身份，拥有一个全局价格时间轴与零到多个上游覆盖时间轴；包含全部计费 token 维度与上下文阶梯，单位为 USD / 一百万 tokens；`null` 表示未知，`0` 表示免费。锁是台账级元数据。
- **Price ledger binding** (价格台账绑定): 系统模型到价格台账的多对一绑定；每个系统模型恰好引用一个台账，一个台账可被多个模型引用。改绑只影响新事件计价，不改写历史费用。
- **Price profile** (价格档案, legacy): 旧实现中按 `(model_id, upstream_id)` 持有的价格集合；本 spec 用 **Price ledger** 取代它，仅用于迁移与兼容读取。
- **Price source mapping** (价格源映射): 价格台账到受控价格源行 `(source_id, source_model_id)` 的多对一映射；一个台账至多一个映射，一个源行可被多个台账引用。映射只用于报价生成与源价填入，不是运行时计价外键。
- **Source fill** (源价填入): 在台账时间轴编辑器中，把映射源行的非空计费维度写入当前草稿的显式动作；不保存、不创建修订、不排队重算，也不提供源价与现价的对比视图。
- **Ledger-scoped override** (台账级上游覆盖): 属于一个价格台账、作用于一个上游的价格时间轴；同一台账的全部绑定模型共享它。
- Interfaces: 管理 API 位于 `/api`；`GET|POST /api/price-ledgers`、`GET|PUT /api/price-ledgers/{ledger_id}/timeline`、`PUT /api/price-ledgers/{ledger_id}/source-mapping`；`PUT /api/models/{model_id}` 接受 `price_ledger_id`；`GET /api/models` 返回模型绑定的台账摘要；锁定错误码为 `price_ledger_locked`；core 配置与 `/internal/v1` 不变。

## Requirements

### REQ-PLB-001

- 价格台账 MUST 是一等共享实体：每个台账有稳定 ID、唯一名称、一个全局时间轴、零到多个上游覆盖时间轴、台账级锁，以及至多一个价格源映射。
- 台账 MUST NOT 隶属于某个系统模型；删除模型 MUST NOT 删除台账；一个台账 MAY 被零到多个模型绑定。
- 每个系统模型 MUST 恰好绑定一个价格台账。创建模型时，系统 MUST 在同一事务中创建并绑定一个以模型 ID 命名的初始台账，创建表单中的价格字段成为该台账的首段；模型编辑页 MAY 随后改绑到已有台账。
- 从价格源目录安装模型时，系统 MUST 同时创建并绑定台账，并把该台账映射到被安装的源行；MUST NOT 复用已有台账，除非 owner 显式选择。
- 删除台账 MUST 仅在没有绑定模型时允许；存在绑定时 MUST 拒绝并列出阻塞模型。
- Inputs: 台账创建、重命名、删除、模型创建、模型绑定、绑定数量。
- Outputs: 台账与绑定事实；每个模型恰好一个台账；被绑定台账不可删除。
- covers: `../../prd.md#fr-20-价格管理`, `../../prd.md#fr-22-模型管理与用量归因`

### REQ-PLB-002

- 模型编辑页 MUST 提供一个 `价格台账` 单控件（下拉或等价），列出已有台账的名称、来源行、绑定模型数、当前价格与锁状态，并在末项提供 `新建价格台账…`。
- 选择已有台账 MUST 只改变草稿绑定；保存模型元数据时提交绑定。新建台账 MUST 在模型编辑页内联展开名称输入，创建并绑定 MUST 原子完成，MUST NOT 跳转页面。
- 选择已有台账后，下方时间轴 MUST 立即切换到该台账的当前区段供查看；保存绑定前 MUST NOT 发布任何价格修改。
- 改绑 MUST NOT 改写历史用量或自动排队重算；界面 MUST 提供显式的 `重算历史` 次级操作。
- 改绑 MUST 写审计事实，记录操作者、旧台账、新台账与结果。
- 模型清单 MAY 显示台账名与当前价格摘要，但 MUST NOT 承载完整价格编辑器；价格编辑入口 MUST 留在模型编辑页。
- Inputs: 模型、当前绑定、可用台账列表、新台账名称。
- Outputs: 提交后的绑定、审计事实、可选的重算批次。
- covers: `../../prd.md#fr-22-模型管理与用量归因`, `../../../DESIGN.md#系统--模型清单路由价格连续长列表`

### REQ-PLB-003

- `新建价格台账…` MUST 在模型编辑页内联创建台账并绑定当前模型；创建后 MUST 在同一页面显示该台账的全局时间轴编辑器，MUST NOT 跳转。
- 时间轴编辑器 MUST 提供 `从价格源填入` 动作：按官方模型 ID、供应商或名称搜索受控价格源目录；选中一行后，把该行非空的计费维度写入当前草稿。
- 选中源行 MUST 同时把该台账的价格源映射设为该行；映射变更 MUST NOT 单独改价，随草稿保存一起提交。
- 源价填入 MUST NOT 展示源价与当前价的对比或差异视图；MUST NOT 保存、创建价格修订或排队重算；用户 MUST 能继续调整并显式保存。
- 源行缺失的维度 MUST 保持草稿原值；`null` 表示未知，`0` 表示免费。没有选中源行时，手工填写 MUST 仍然可用。
- Inputs: 台账草稿、源目录搜索词、选中的源行、当前草稿价格。
- Outputs: 更新后的草稿价格；未保存状态；无新修订、无重算任务。
- covers: `../../prd.md#fr-20-价格管理`, `../../prd.md#fr-21-第三方价格获取与快捷同步`, `../../../DESIGN.md#系统--模型清单路由价格连续长列表`

### REQ-PLB-004

- 一个价格台账 MUST 至多有一个 `(source_id, source_model_id)` 映射；一个源行 MAY 被多个台账映射。
- 映射 MUST 只用于报价生成与源价填入，MUST NOT 作为运行时计价外键；成本仍由台账时间轴决定。
- 源行在当前数据集缺失或已废弃时，系统 MUST 保留台账现价并显示 stale 警告；MUST NOT 自动删除映射或把价格置零。映射存在但源行缺失时，报价 MUST 为 `missing` 或 stale，MUST NOT 回退到名称匹配。
- 映射变更 MUST NOT 直接改价；只有报价应用或源价填入后的保存才产生新修订。
- Inputs: 台账、源目录版本、映射变更、源行状态。
- Outputs: 台账级映射、报价目标、stale 状态；现价保持不变直到显式保存。
- covers: `../../prd.md#fr-21-第三方价格获取与快捷同步`

### REQ-PLB-005

- 一次价格同步 MUST 为每个价格台账（全局或上游覆盖）至多生成一条报价，而不是为每个绑定模型各生成一条。
- 有显式映射的台账 MUST 只按该源行报价，匹配方式为 `explicit`；没有映射的台账 MAY 按台账名称或任一绑定模型的 ID 沿用 `upstream_exact`、`model_exact`、`normalized` 的确定性匹配，`normalized` 仍须逐条审核。
- 报价基线 MUST 是目标台账的当前区段修订与时间轴版本；应用时任一变化 MUST 以 `stale_price_quote` 拒绝。
- 应用报价 MUST 更新台账时间轴，并在同一事务中为应用时绑定的全部模型排队重算：一个批次，每个模型一个 job。
- 锁定台账 MUST 要求显式确认；现有锁语义不变。
- Inputs: 价格源数据集、台账映射、台账当前时间轴、选中的报价。
- Outputs: 台账级报价、更新时间轴、一个覆盖全部绑定模型的重算批次。
- covers: `../../prd.md#fr-21-第三方价格获取与快捷同步`, `../price-timeline/SPEC.md`

### REQ-PLB-006

- 全局时间轴与上游覆盖时间轴 MUST 以 `(ledger_id, upstream_id|null)` 为键；同一台账的全部绑定模型共享它们。
- 锁 MUST 是台账级；绑定锁定台账的模型继承锁；改价 MUST 要求解锁确认。
- 上游覆盖 MUST 是台账级；某个模型需要不同覆盖时 MUST 绑定到另一个台账，MUST NOT 引入模型级覆盖。
- 编辑共享台账价格 MUST 在界面列出受影响模型，并在保存后排队重算；历史事件 MUST NOT 自动改写。
- Inputs: 台账、作用域、锁状态、绑定模型集合、价格编辑。
- Outputs: 台账级时间轴与覆盖、受影响模型列表、重算批次。
- covers: `../../prd.md#fr-20-价格管理`, `../price-timeline/SPEC.md`

### REQ-PLB-007

- 摄取 MUST 先按 `resolved_model`（为空时使用 `requested_model`）解析模型绑定，再按事件 `occurred_at` 选择该台账的覆盖区段或全局区段。
- `models.billing_revision_id` 与 `model_prices` MUST 降级为兼容缓存或移除；MUST NOT 作为事件时点计价的权威来源。
- `usage_events` MUST 继续只记录 `price_revision_id`，MUST NOT 新增逐行台账 ID。
- core 配置与 `/internal/v1` MUST 保持不变。
- Inputs: 用量事件、模型绑定、台账时间轴、上游作用域。
- Outputs: 事件费用与所用价格修订；未知价格仍为 `null`。
- covers: `../../prd.md#fr-20-价格管理`, `../price-timeline/SPEC.md`

### REQ-PLB-008

- 迁移 MUST 为每个现有模型创建一个以模型 ID 命名的台账，把该模型的全局时间轴与上游覆盖迁入，并建立绑定；相邻相同价格区段 MAY 保持独立，MUST NOT 自动合并。
- 迁移 MUST NOT 根据名称猜测源行映射；没有持久化映射的台账 MUST 保持未映射。
- 迁移 MUST NOT 自动合并价格相同的台账；合并 MUST 由 owner 显式改绑并删除空台账。
- 旧模型作用域读取端点 MAY 解析到模型当前绑定的台账以保持兼容；新写入 MUST 使用台账 ID。
- 删除模型 MUST 删除其绑定但保留台账与历史；删除台账 MUST 遵守 REQ-PLB-001。
- Inputs: 现有模型、时间轴、覆盖、价格修订、绑定。
- Outputs: 每模型一个初始台账与绑定；历史价格与审计保留。
- covers: `../../prd.md#fr-20-价格管理`, `../../prd.md#fr-22-模型管理与用量归因`

### REQ-PLB-009

- 台账创建、重命名、删除、绑定变更、映射变更、锁定或解锁、时间轴发布、报价应用与重算入队 MUST 写审计事实。
- 绑定变更审计 MUST 记录操作者、旧台账、新台账与结果。
- 源价填入是草稿动作，MUST NOT 单独写审计；保存时随台账时间轴写入审计。
- Inputs: 操作者、台账、绑定、映射、时间轴版本、结果。
- Outputs: 可追溯的审计事实；草稿动作不产生审计。
- covers: `../../prd.md#fr-22-模型管理与用量归因`

## Verification

### VER-PLB-001

- Method: store/API 测试覆盖台账创建、重命名、删除、模型创建、绑定与绑定数量。
- covers: `REQ-PLB-001`, `REQ-PLB-008`
- Pass condition: 每个模型恰好一个台账；一个台账可绑定多个模型；有绑定模型的台账删除被拒绝；迁移为每个现有模型生成一个初始台账，且不自动合并。

### VER-PLB-002

- Method: Web 测试覆盖模型编辑页的台账下拉、选择已有台账、内联新建、保存绑定与审计。
- covers: `REQ-PLB-002`
- Pass condition: 选择已有台账只改草稿，保存后绑定生效；新建台账不跳转并原子创建与绑定；改绑不自动排队重算；审计记录旧台账与新台账。

### VER-PLB-003

- Method: Web 测试覆盖源价搜索、选中、填入、缺失维度保留与未保存状态。
- covers: `REQ-PLB-003`
- Pass condition: 填入只更新草稿；不显示对比或差异视图；不创建修订、不排队重算；编辑器保持打开；缺失维度保持原值。

### VER-PLB-004

- Method: store 测试覆盖台账映射的基数、源行缺失或废弃与现价保留。
- covers: `REQ-PLB-004`
- Pass condition: 一个台账最多一个映射；一个源行可被多个台账映射；源行缺失时现价不变并显示 stale；映射变更不直接改价。

### VER-PLB-005

- Method: 报价与重算集成测试覆盖台账级报价、基线冲突、锁定确认与绑定模型 fan-out。
- covers: `REQ-PLB-005`, `REQ-PLB-006`
- Pass condition: 每个台账每次同步至多一条报价；基线变化返回 `stale_price_quote`；应用后一个批次包含全部绑定模型的 job；锁定台账需显式确认。

### VER-PLB-006

- Method: 用量摄取测试覆盖模型绑定解析、台账覆盖优先级、空洞与 core 快照。
- covers: `REQ-PLB-006`, `REQ-PLB-007`
- Pass condition: 事件按绑定台账计价；覆盖区段优先于全局；全局空洞返回 `null`；`/internal/v1` 与 core 配置不变。

### VER-PLB-007

- Method: 迁移测试覆盖现有模型、时间轴、覆盖、旧端点兼容与删除行为。
- covers: `REQ-PLB-008`
- Pass condition: 每个模型迁移后有一个台账与绑定；旧读取端点解析到当前台账；删除模型保留台账；删除有绑定的台账被拒绝。

### VER-PLB-008

- Method: 审计测试覆盖台账、绑定、映射、锁、时间轴、报价与重算。
- covers: `REQ-PLB-009`
- Pass condition: 每个管理 mutation 写一条审计；绑定审计含旧台账与新台账；源价填入在保存前不写审计。

## Related ADRs

None

## Visual Evidence

- None

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
- `../model-upstream-management/SPEC.md`
- `../price-timeline/SPEC.md`
- `../../../GLOSSARY.md`
