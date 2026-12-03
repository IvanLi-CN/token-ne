# ADR 0031: 价格重算用修订比对判定陈旧，不引入逐行价格版本

## Status

Accepted.

## Context

价格时间轴需要知道哪些历史用量需要按新价格重写。最直觉的方案是给 `usage_events` 加一个逐行价格版本字段，摄入时写入，改价后按版本差集重算。评估后这个方案不划算：

- `usage_events` 是唯一的大表；gateway 行保留 30 天，导入行长期保留且 runbook 预估数据库数十 GB。加一个可空 `bigint` 本身约 8 字节/行，元数据迁移不重写表，但为了按版本筛选还要索引；索引是数百 MB 级，写入推进还会让费用没变的行产生新元组。
- 导入的 rollup 行是一个小时 × 一个来源的桶，代表多次请求，没有单请求价格版本语义；给这些行加版本字段既不能提高重算准确性，也会把版本语义扩散到不可重算的数据。
- `usage_events.price_revision_id` 已经存在，记录该事件实际使用的价格修订；价格时间轴又能把任意 `occurred_at` 映射到预期修订。两者比对已经能精确回答“这条用量是否用了正确修订”。
- 版本字段只能做粗粒度失效：模型级版本会在改一个上游覆盖时让整个模型的所有旧事件看起来过期；逐 scope 版本虽然更精确，但要多存全局版本和上游版本两列，筛选逻辑更复杂。
- 旧摄入按“摄入时当前价”写入错误修订的情况，修订比对同样能发现；`price_revision_id` 为空的旧行也会因为预期修订非空而不匹配。

## Decision

- 不给 `usage_events` 增加 `priced_version` 或 `priced_model`。`price_revision_id` 继续作为单条用量的计价身份。
- 每个 `(model_id, upstream_id|null)` 维护独立价格时间轴；区段把半开时间区间映射到一条不可变 `price_revisions`。重算按 `occurred_at` 计算预期修订，只更新存储修订或成本与预期不一致的行。
- 时间轴 `version` 与模型级 `pricing_version` 只放在小表上：前者用于乐观锁和版本快照，后者用于重算任务判断是否被新编辑取代。它们不进入 `usage_events`，也不进入 rollup。
- 计费模型采用严格口径：`resolved_model` 非空时只认它，只有为空才用 `requested_model`；预期区段缺失时费用为 `null`，不回退。
- 默认只重算 `source='gateway'`；预期修订为空时保留旧成本，显式 `force` 才清空。导入历史默认排除。
- 重算按有界事件批使用短事务，并推进 job 级游标；每个时间轴区段只记录计数与状态，不要求整任务原子。失败不回收已完成批次，任务标记 `failed` 后可重试；更晚的 `pricing_version` 将任务标记 `superseded`，已完成区段结果保留。

## Considered Options

- **逐行模型级版本**：实现简单，但改一个上游覆盖会让全模型旧事件过期；推进版本本身也要写行，费用没变时仍产生写放大。拒绝。
- **逐行 per-scope 版本**：只失效真正相关的 scope，但事件表多两列，候选集筛选和回填更复杂；收益主要是减少不必要的重写，而修订比对已经能精确到单条事件。拒绝。
- **无条件全量重写**：不需要任何标记，但每次改价都写所有行，无法跳过已正确行，也无法解释哪些行已完成。拒绝。
- **修订比对 + 小表时间轴版本**：采用。扫描范围仍需按模型和时间走索引，但只写真正不匹配的行；时间轴版本只服务并发与任务快照。
- **在 rollup 表上存价格版本**：本仓库没有 rollup 表；外部 rollup 是只读导入源。派生汇总不应携带单版本；重算后按受影响时间桶重建或标记 dirty 更合适。拒绝。

## Consequences

正面：

- `usage_events` 不需要迁移新列或新索引；现有 `(requested_model, occurred_at)`、`(resolved_model, occurred_at)` 与 `source` 索引足以支撑候选集扫描。
- 重算只更新真正变化的行；改今天的价格时，昨天的事件预期修订不变，直接跳过。
- 旧错误、空的 `price_revision_id`、覆盖删除后的历史事件都能通过比对被发现。
- 导入历史与 rollup 桶不被卷入本地重计价，避免把来源成本改成不可解释的估算。

负面：

- 重算仍要扫描模型 + 时间范围，只是写放大最小；大范围任务依靠分批、游标与节流控制。
- 修订比对本身发现不了“修订相同但计价算法有 bug”的情况；普通重算会比较 cost 与 revision，只有预期区段为空的 gap 事件才需要 `force` 清空。当前不为此增加逐行字段。
- 时间轴版本和模型级 `pricing_version` 必须与重算任务正确联动；版本递增语义、任务取代和取消边界是实现重点。
- 旧指针 `models.billing_revision_id`、`model_prices.price_revision_id` 需要降级为兼容缓存，读路径迁移期间要防止两套当前价语义并存。

## References

- `../specs/price-timeline/SPEC.md`
- `../specs/price-timeline/HISTORY.md`
- `../runbooks/usage-import.md`
