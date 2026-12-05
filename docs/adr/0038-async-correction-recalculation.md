# ADR 0038：模型归属更正使用异步费用重算

## Status

Accepted

## Context

模型归属更正需要同时处理两件事：改写事件的权威 `resolved_model`，以及按目标模型在事件时点的价格重算 `cost_usd` / `price_revision_id`。同步在一个 HTTP 事务里完成两件事会让 1000 条批次长时间占用请求，也无法在确认后显示可恢复的进度。系统已经有持久化的 `pricing_recalc_batches` / `pricing_recalc_jobs` 异步重算骨架和计划任务 UI。

## Decision

- 更正 apply 在一个事务里只改写 `resolved_model`，保留旧 `cost_usd` / `price_revision_id`，并创建一条 origin 为 `correction` 的异步重算批次，覆盖目标模型和选中事件的时间范围。
- 更正批次保存 `recalc_batch_id`；apply/undo 响应返回该 ID。更正对话框在收到 ID 后切换为重算进度视图，允许后台运行或跳转任务详情。
- `系统 -> 计划任务` 展示重算批次及进度，任务详情页轮询批次状态。
- 撤销同样只恢复 `resolved_model`，再创建一条 correction-origin 重算批次；已删除的旧模型没有可执行时间轴时，事件费用置为未知而不是保留旧模型的费用。
- 更正 `items` 中的 `new_cost` / `new_revision_id` 在 apply 时为 null；最终费用以 `usage_events` 和重算批次结果为准。

## Consequences

- 归属变更立即可见，费用在后台最终一致；统计和请求筛选可能在重算完成前短暂显示旧费用。
- 更正与价格时间轴共用重算 worker、批次和任务页，不新增独立队列。
- 审计仍保留旧模型、旧费用和旧修订；新费用不再由 apply 事务直接写入。
