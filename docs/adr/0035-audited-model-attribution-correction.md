# ADR 0035: 模型归属更正原地改写事件并保留单表审计

## Status

Accepted.

## Context

上游模型绑定或路由目标可能配置错误，使历史用量事件的 `resolved_model` 指向错误的系统模型。该字段是计费、统计、请求筛选和费用重算的权威归属；错误值会让费用未知或记到错误模型。现有规格把用量事件定义为不可变事实，没有管理员更正路径。

可选方案有三类：

- 保留原始事实，在读取时用 1:1 更正表或统一视图计算有效模型。
- 增加一个派生归属列，让统计和筛选读派生列。
- 原地改写 `usage_events.resolved_model`，用审计记录保存旧值并支持撤销。

统一视图会让统计、请求筛选和重算依赖跨表 `coalesce`，无法为有效模型建表达式索引；按模型筛选时现有 `resolved_model` 索引失效，大时间窗会退化。派生列能保住查询性能，但会给 `usage_events` 增加逐行归属列，形成第二份事实，并需要额外的一致性维护。

## Decision

- 对 `source='gateway'` 的历史用量事件，原地改写 `usage_events.resolved_model`；同时按目标模型在 `occurred_at` 的价格区段重算 `cost_usd` 与 `price_revision_id`。
- 每次更正写一条 `usage_model_attribution_corrections` 批次行；`items` 用一个 JSONB 数组保存事件 ID、旧/新模型、旧/新费用和旧/新价格修订。不建每事件一行的 items 表，也不建事件反查索引。
- 批次永久保留，且不建到 `usage_events` 的外键；`audit_events` 只写一条摘要，可被现有 90 天审计保留策略清理。
- 撤销按批次进行：校验每个事件当前 `resolved_model` 仍等于该批次的 `new_model`，然后恢复 `old_model` 并重新计算费用；不直接恢复审计里的旧费用。
- 统计、请求筛选和重算继续读 `usage_events.resolved_model`，零 join；`/api/usage/breakdown?group_by=model` 改为按 `resolved_model` 分组。

## Considered Options

- **不可变事件 + 统一视图**：保留原始事实，但统计和按模型筛选要跨表计算有效模型；无法建跨表表达式索引，大窗口性能不可接受。拒绝。
- **`usage_events.attributed_model` 派生列**：查询性能好，但给事件表增加逐行归属列，形成第二份事实，需要维护更正表与派生列的一致性；选择原地改写以保持读路径简单。拒绝。
- **每事件一行的 correction items 表**：撤销可以按事件索引，但从记录反查更正动作的需求低，且每批最多 1000 条会产生大量小行和索引；单表 JSONB 更省行数与写入放大。拒绝。
- **原地改写但不留审计**：查询最简单，但原始归属不可追溯、无法撤销。拒绝。
- **原地改写 + 单表 JSONB 审计 + 整批撤销**：采用。

## Consequences

- `usage_events.resolved_model` 不再保证是原始路由结果；原始值只能从更正批次的 `items` 查回。这是有意的取舍。
- 统计和重算不需要改选择逻辑；只需要把 breakdown 的模型分组从 `requested_model` 改为 `resolved_model`。
- 更正批次永久保留，`usage_events` 仍按 30 天保留；事件被清理后撤销返回 `event_pruned`。
- `REQ-MUM-009` 的“不可变事件事实”条款被修订为“除经审计的模型归属更正外不可变”。
- 从单条记录反查更正批次不在本期范围；如果以后成为需求，再增加 GIN 索引或派生 items 表。
