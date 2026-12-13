# 上游档位看板与绑定档位

> 本文件是主题的长期需求契约。实现覆盖、交付进度写在 `IMPLEMENTATION.md`；生命周期与变更背景写在 `HISTORY.md`。

## Context and Scope

- Context: 上游界面需要第三种展示形式，用“系统模型 × 档位”的看板直接调整某个上游在某个模型上的路由档位。档位因此从上游级属性下移为绑定级属性：`(上游, 系统模型)` 三元组持有有效档位，上游自身档位成为该三元组的缺省值。
- In scope: 绑定档位的数据模型与迁移、缺省与覆盖语义、候选选择与 core 契约、窄写入接口、上游界面的“模型”展示形式（行、列、芯片、拖拽、恢复默认）、URL 与入口、权限与刷新边界。
- Out of scope: 在看板内新建或删除上游与系统模型的绑定；同一档位内的手工排序；把看板接入 SSE 实时指标；权限模型变更；移动端原生实现。

## Terms and Interfaces

- **Upstream tier** (上游档位): **Upstream** 自身的档位，作为其绑定未显式覆盖时的缺省值；取值 `primary`（主力）、`standard`（普通）、`last_resort`（兜底）、`blocked`（禁入）、`disabled`（关闭）。
- **Binding tier** (绑定档位): 一条 **Upstream model binding** 的有效档位；绑定显式档位优先，否则继承 **Upstream tier**。
- **Tier override** (档位覆盖): **Upstream model binding** 上显式保存的档位；清除后回到继承。
- **Tier board** (档位看板): 上游界面的第三种 **Presentation**；行为 **System model**、列为 **Binding tier**，行内芯片为绑定该模型的上游。
- Interface: `/upstreams?presentation=model`。
- Interface: `PUT /api/upstreams/{upstream_id}/models/{model_id}/tier`，请求体 `{tier, capabilities_revision}`；`tier=null` 表示清除覆盖。
- Interface: `upstream_models.tier text NULL`；`NULL` 表示继承。
- Interface: core snapshot 的每条 capability 携带绑定档位；schema 版本随之提升。

## Requirements

### REQ-UTB-001

- 绑定 MUST 持有可空的档位：`upstream_models.tier` 为 `NULL` 时继承所属 **Upstream** 的 **Upstream tier**，非空时覆盖；有效 **Binding tier** MUST 为 `coalesce(binding.tier, upstream.tier)`。
- 既有的绑定启用布尔 MUST 折叠进档位：`enabled=false` 迁移为 `tier='disabled'`，`enabled=true` 迁移为 `tier=NULL`；系统 MUST NOT 再保留独立的绑定启用开关。
- 编辑器与目录新建绑定的默认档位 MUST 为 `disabled`，与既有 `enabled=false` 的默认一致；管理 API 的显式 `tier:null` MUST 表示继承。管理员显式改为其他档位或清除为继承后才可路由。
- Inputs: 既有 `upstream_models` 行、上游档位、迁移输入。
- Outputs: 每条绑定都有可计算的 **Binding tier**。
- covers: `../../prd.md#fr-5-上游模型绑定与有效名称`

### REQ-UTB-002

- 修改 **Upstream tier** MUST 只传播到 `tier IS NULL` 的绑定；显式 **Tier override** MUST 保持不变。
- Inputs: 上游档位更新。
- Outputs: 继承绑定的有效档位跟随变化，覆盖绑定不变。
- covers: `../../prd.md#fr-6-上游候选与路由`

### REQ-UTB-003

- 候选 MUST 由 **Binding tier** 判定：`primary`、`standard`、`last_resort` 产生候选；`blocked`、`disabled` 不产生候选。
- core MUST 按候选的 **Binding tier** 排序，而不是上游的 **Upstream tier**。
- Inputs: core snapshot 中的上游、绑定与档位。
- Outputs: 每个系统模型的候选集合与档位顺序。
- covers: `../../prd.md#fr-6-上游候选与路由`

### REQ-UTB-004

- 批量目录同步 MUST 继续以上游缺省档位为准：**Upstream tier** 为 `disabled` 的上游不进入批量同步；绑定级的 `blocked` 或 `disabled` MUST NOT 改变该上游的目录同步资格。
- Inputs: 批量目录同步请求。
- Outputs: 参与同步的上游集合。
- covers: `../../prd.md#fr-16-上游模型目录同步`

### REQ-UTB-005

- 系统 MUST 提供只写单个三元组的窄接口；`tier=null` MUST 清除覆盖并回到继承；写入 MUST 校验 `capabilities_revision`，不匹配时返回冲突且不写入；成功写入 MUST 推进该上游的绑定版本。
- Inputs: `upstream_id`、`model_id`、`tier`、`capabilities_revision`。
- Outputs: 更新后的绑定与可观察的版本推进；冲突时不产生写入。
- covers: `../../prd.md#fr-7-上游管理-api`

### REQ-UTB-006

- 上游界面 MUST 提供第三种 **Presentation**：`presentation=model`；一级导航 MUST NOT 改变；裸 `/upstreams` MUST 继续重定向到列表；命令面板 MUST 提供“上游 / 模型”目的地。
- Inputs: `presentation` 查询参数、导航入口。
- Outputs: 可 URL 寻址、刷新与前进/后退可恢复的档位看板。
- covers: `../../prd.md#fr-12-管理-web`

### REQ-UTB-007

- 看板 MUST 以未归档的 **System model** 为行、按 `model_id` 升序；`enabled=false` 或存在 `shutdown_date` 的行 MUST 视觉置灰；没有绑定的行 MUST 保留并显示“无上游”。
- 看板 MUST 以 `primary`、`standard`、`last_resort`、`blocked`、`disabled` 为列，从左到右排列。
- 行内 MUST 显示绑定该模型的所有上游，按 **Binding tier** 落入对应列；芯片 MUST 显示上游名称，并 MUST 区分继承档位与 **Tier override**。
- 同一列内的芯片 MUST 按上游名称稳定排序；该顺序 MUST NOT 被解释为路由优先级。
- Inputs: 系统模型列表、上游列表、绑定与档位。
- Outputs: 可读的档位看板。
- covers: `../../prd.md#fr-12-管理-web`

### REQ-UTB-008

- 把芯片拖到另一列 MUST 为该 `(上游, 系统模型)` 写入显式 **Tier override**；把芯片拖回其继承列 MUST 仍写显式覆盖，除非用户显式执行“恢复默认”。
- “恢复默认” MUST 把该绑定的 `tier` 置为 `NULL`。
- 拖动 MUST NOT 新建或删除绑定；在看板内把上游加入未绑定的模型 MUST NOT 被支持。
- 拖动 MUST 乐观更新并在失败时回滚；冲突 MUST 重新读取并以服务端状态为准。
- Inputs: 拖动目标列、恢复默认动作。
- Outputs: 持久化的 **Binding tier** 或回滚后的界面。
- covers: `../../prd.md#fr-12-管理-web`

### REQ-UTB-009

- 看板的可见性与写入权限 MUST 与现有上游列表和编辑一致；只读主体 MUST NOT 拖动；看板 MUST NOT 引入新的权限模型。
- 看板 MUST 使用管理数据查询并在写入后失效重取；MUST NOT 为档位接入 SSE。
- Inputs: 管理会话、mutation 结果、手动刷新。
- Outputs: 权限一致、可手动刷新且无实时订阅的看板。
- covers: `../../prd.md#fr-12-管理-web`

### REQ-UTB-010

- core snapshot MUST 为每条绑定携带 **Binding tier**；读取旧 schema 的 core MUST 被门禁，不得在没有绑定档位表达能力时接收会产生不同路由的快照。
- 管理 API 的绑定载荷 MUST 以可空档位取代独立启用布尔；上游级 `enabled` MUST 继续作为 `tier != 'disabled'` 的派生值。
- Inputs: 部署中的 core 版本、管理 API 请求。
- Outputs: 兼容的滚动升级与一致的 API 语义。
- covers: `../../prd.md#fr-23-配置发布与兼容性`

## Verification

### VER-UTB-001

- Method: 在迁移测试中写入 `enabled=false` 与 `enabled=true` 的绑定，执行迁移，读取 `tier` 与有效档位。
- covers: `REQ-UTB-001`
- Pass condition: 前者为 `disabled`，后者为 `NULL` 并继承上游档位；不存在独立的绑定启用字段。

### VER-UTB-002

- Method: 构造继承绑定与显式覆盖绑定，修改上游缺省档位，比较两者有效档位。
- covers: `REQ-UTB-002`
- Pass condition: 继承绑定跟随变化，显式覆盖保持不变。

### VER-UTB-003

- Method: 在 core 路由单元测试中让同一上游的两条绑定持有不同档位，分别请求两个系统模型；加入 `blocked` 与 `disabled` 绑定。
- covers: `REQ-UTB-003`
- Pass condition: 两个模型得到不同的候选顺序；不可路由档位不进入候选。

### VER-UTB-004

- Method: 构造缺省档位为 `disabled` 的上游与仅绑定级 `disabled` 的上游，触发批量目录同步。
- covers: `REQ-UTB-004`
- Pass condition: 前者被跳过，后者仍参与同步。

### VER-UTB-005

- Method: HTTP 测试写入档位、清除覆盖、提交过期 `capabilities_revision`，并读取版本。
- covers: `REQ-UTB-005`
- Pass condition: 写入与清除生效；过期版本返回冲突且不写入；成功写入推进版本。

### VER-UTB-006

- Method: 路由测试切换 `presentation=live|list|model`，访问裸 `/upstreams`，检查一级导航与命令面板。
- covers: `REQ-UTB-006`
- Pass condition: 三种展示形式可恢复；裸路径仍落到列表；一级导航不变；命令面板含“上游 / 模型”。

### VER-UTB-007

- Method: 用固定模型、上游与绑定渲染看板，覆盖空行、停用模型、继承与覆盖、同列多芯片。
- covers: `REQ-UTB-007`
- Pass condition: 行按 `model_id` 升序；五列顺序正确；空行保留；继承与覆盖可区分；同列按名称稳定排序。

### VER-UTB-008

- Method: 交互测试拖动芯片、恢复默认、模拟写入失败与冲突。
- covers: `REQ-UTB-008`
- Pass condition: 拖动写显式覆盖；恢复默认置空；失败回滚；冲突后以服务端状态重绘；不产生绑定增删。

### VER-UTB-009

- Method: 以只读主体与可编辑主体分别渲染看板，检查拖动可用性、查询失效与网络订阅。
- covers: `REQ-UTB-009`
- Pass condition: 只读主体不能拖动；写入后重新取数；看板不建立 SSE 订阅。

### VER-UTB-010

- Method: 检查 snapshot 的 capability 档位字段、旧 schema core 的门禁结果与管理 API 载荷。
- covers: `REQ-UTB-010`
- Pass condition: 新 snapshot 携带绑定档位；旧 core 不被赋予会产生不同路由的快照；绑定载荷不再含独立启用布尔。

## Related ADRs

- [ADR 0044: Upstream tiers and affinity-aware retry](../../adr/0044-upstream-tiers-and-affinity-aware-retry.md)
- [ADR 0052: 绑定档位以上游档位为缺省](../../adr/0052-binding-tier-default-and-override.md)

## Visual Evidence

- ![档位看板（深色）](./assets/tier-board-desktop.png)
- ![档位看板（浅色）](./assets/tier-board-light.png)

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
