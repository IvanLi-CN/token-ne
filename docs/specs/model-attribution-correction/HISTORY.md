# 模型归属更正主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 主题新增，当前生命周期为 `active`。
- 本主题修订 `docs/specs/model-upstream-management/SPEC.md` 的 `REQ-MUM-009`：事件事实的模型归属可由管理员通过审计批次更正，原始值保留在更正记录中；`requested_model`、`upstream_model`、token、时间、上游和来源等字段仍不可变。
- `docs/specs/price-timeline/SPEC.md` 的计费模型和重算选择不变：更正后 `resolved_model` 就是新的计费模型；改价重算继续按 `resolved_model` 选择事件。
- 不新增 `usage_events` 列，不改 core 或 `/internal/v1` 契约。迁移只增加更正批次表。
- 导入历史（`source <> 'gateway'`）不参与更正，也不参与本地重算。

## Replacements / Background

- 背景：上游模型绑定或路由目标可能把历史调用记录指向错误的系统模型。`resolved_model` 是计费、统计和重算的权威字段，错误归属会让费用未知或记到错误模型。
- 选择原地改写 `usage_events.resolved_model`，而不是增加只读覆盖层或派生列：统计、请求筛选和重算继续走原表和原有索引，不引入 join 或跨表表达式索引。
- 更正批次采用单表 + JSONB `items`，而不是每事件一行：撤销是批次级操作，从单条记录反查更正动作的需求低；单表避免行数、索引和写入放大。
- 统计的模型排名按 `coalesce(resolved_model, requested_model)` 分组；导入历史没有 `resolved_model`，回退请求名，避免合并为单一未知模型。
- 更正与撤销只同步改写 `resolved_model`，随后创建 correction-origin 的异步重算批次；费用由既有重算 worker 按事件时点价格修正。撤销不直接恢复审计里的旧费用，旧费用可能已被后续改价重算更新。
- 更正批次永久保留；网关用量保留 30 天，`audit_events` 保留 90 天。事件被用量保留策略清理后，撤销返回 `event_pruned`。
- 单批上限 1000 条；归属改写整批单事务，费用重算异步执行，进度可在更正对话框、计划任务列表和任务详情查看。
- 按筛选条件全量更正、逐事件反查、撤销的撤销和 redo 均不在本主题范围。

## Related Changes

- `GLOSSARY.md`：新增 **Model attribution** 与 **Model attribution correction**。
- `docs/adr/0035-audited-model-attribution-correction.md`：记录原地改写、单表审计和整批撤销的取舍。
- `docs/adr/0038-async-correction-recalculation.md`：记录同步归属、异步费用重算和任务进度展示。
- `docs/specs/model-upstream-management/SPEC.md`：`REQ-MUM-009` 增加模型归属更正的交叉引用和不可变条款修订。
- `docs/specs/price-timeline/SPEC.md`：**Billing model** 术语注明历史归属可被模型归属更正改写。
- `docs/specs/usage-analytics/SPEC.md`：`REQ-STAT-013` 的模型排名改为按 `coalesce(resolved_model, requested_model)` 分组；导入历史回退请求名。
- `docs/specs/README.md` 与 `docs/README.md`：登记本主题和 ADR。

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
- `../../adr/0035-audited-model-attribution-correction.md`
