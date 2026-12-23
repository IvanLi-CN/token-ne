# 用量小时汇总 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准。

## 需求覆盖

| 需求 | 状态 | 落点 |
|---|---|---|
|REQ-ROLLUP-001|已实现|`00055_usage_rollup_hourly.sql`、`store.RollupUsage`、`retention.RollupBeforePrune` 的清理前汇总|
|REQ-ROLLUP-002|已实现|`reasoning_effort` 维度列、`group_by=reasoning_effort` 与统计页思考等级区|
|REQ-ROLLUP-003|已实现|整小时删除重建（被清理切过的小时按存活行数判定后跳过）、`usage_rollup_progress` 游标、`usage_rollup_dirty_hours` 迟到重算、导入小时由 `ops/sql/usage-history-dedupe/05-build-import-rollups.sql` 离线构建|
|REQ-ROLLUP-004|已实现|`RollupBeforePrune` 先于任何 `PruneUsage`、`api retention prune` 走同一入口、失败即停止、汇总保留清理只删网关小时|
|REQ-ROLLUP-005|已实现|`RollupCutoff` 对所有来源统一分界（5m 守卫按 `RawCutoff` 取分钟级原始线）、`include_rollup` 读面、`/api/usage/rollups` 长期查询、`USAGE_ROLLUP_RETENTION_DAYS`|
|REQ-ROLLUP-006|已实现|`00060_usage_rollup_dimensions.sql` 新增 `usage_conversation_rollup_hourly`、`usage_upstream_rollup_hourly`、`usage_model_rollup_hourly` 与 duration/TTFT/TTFB 直方图，并将回填游标指向现存最早保留网关小时；`rollupConversationUsage`/`rollupUpstreamUsage`/`rollupModelUsage` 复用整小时重建与迟到重算；`00061_usage_rollup_network_bytes.sql` 为现有小时汇总补网络字节并将游标指向现存最早保留网关小时。|

## 已实现

- `00055_usage_rollup_hourly.sql`：小时汇总表与维度唯一索引；小时范围查询走该索引的首列 `bucket_start`，不另建单列索引。
- `00056_usage_rollup_latency.sql`：固定对数桶的延迟/首字节直方图与 TTFT 总和。
- `00057_usage_rollup_progress.sql`：持久化回填游标与待重算小时。
- `00060_usage_rollup_dimensions.sql` / `00061_usage_rollup_network_bytes.sql`：新增会话、上游、模型小时汇总与 23 桶延迟直方图，并为 `usage_rollup_hourly` 补 `request_bytes`/`response_bytes`；迁移重置 `usage_rollup_progress` 的 `resume_from`/`covered_through`，升级后的下一次回填从原始保留期起点重建历史小时，避免新表或新列为空。
- `store.RollupUsage`：按 UTC 小时聚合网关事件，先删该小时旧桶再重建，包含全部 token 维度、费用、`cost_known_requests`、`attempts`、`reasoning_effort` 与延迟直方图；事务级 advisory lock 串行化所有写入者（内置任务、`api rollup`、`api retention prune`），避免两次 pass 各自在自己的快照里删桶再写回，留下陈旧维度桶并双计。
- `store.RollupProgress` / `SetRollupResume` / `ClearRollupResume`：保留期任务用持久游标续跑并判断覆盖。
- `retention.prune`：清理前先汇总；回填游标保证失败后从断点继续，汇总失败时跳过本次清理。
- `IngestUsage`：插入后标记事件小时，迟到事件由后续汇总重算。
- `api rollup --from/--to`：手动回填，默认当前保留窗口。
- `GET /api/usage/rollups`：按模型、上游、下游 Key、思考等级或来源读取长期汇总。
- `usageFactsSQL`、`rollupLatency`、`UsageRollupBreakdown` 与 `UsageSources` 用同一分界取数：保留期之前的所有来源读小时汇总，分界及之后读原始事件；原始支路不再对非网关来源放行。
- `deleteHourBuckets` 与 `PruneUsageRollups` 只作用于 `source='gateway'`，在线重建与汇总保留清理都不会删除导入小时。
- `store.PublicTokenUsage` 的 90 天活动也走同一分界：分界以下读全部来源的小时汇总，分界及以上读全部来源的原始事件。一个完整日只在汇总或原始侧出现小时时返回值；留存范围内缺失小时仍按 `0` 计，留存范围外没有任何小时则为 `null`。今日序列与 12 个实时采样点保持只读网关原始事件。
- 一次性数据整理与构建在 `ops/sql/usage-history-dedupe/`：01 审计、02 导出、03 删除重叠小时的桶、04 校验去重、05 构建导入小时、06 验收入口一致性。
- 总览 P50/P95 延迟由原始样本与汇总直方图合并后按桶上界估算；统计页区间摘要/模型排名与总览页摘要/趋势/模型与上游分布共用同一数据来源，5m 区间三者一致读原始事件。
- 平均尝试次数：汇总行保存 `attempts`，读取面用 `sum(attempts)/sum(requests)` 合并原始与汇总，汇总区间不再退化为空值。
- 保留期任务的汇总在每个分块与迟到小时重算前续租；租约丢失时立即停止，不再继续先于清理写入。
- `UsageRange.Now` 固定读取参考时刻，rollup cutoff 不再在方法内读实时时钟；迟到小时标记按批单语句写入。
- 重算按整小时替换：先删该小时旧桶再重建，维度组合消失时不残留幽灵桶。但被清理切过的小时除外：该小时桶内的请求数大于存活原始行数时，桶是完整记录、剩余行只是清理没触及的残片，重建会把完整记录换成残片，因此跳过该小时。判定依据是逐小时的请求数对比（两侧都按 `request_count` 求和，不按行数），而不是从最早存活行或保留期配置推断前沿——导入接受任意旧的 `occurred_at`，一条重放行就会把推断拉低，让重建范围覆盖到真正被切过的小时。该启发式有一个已知的反向边界：被切过的小时若又累积了足够多的迟到行，使存活请求数达到桶内请求数，它会被当作完整小时重建，从而低估被清理掉的那部分。这需要同一小时内大量迟到事件，且只影响保留线所在的小时；代价是放弃幂等重建换来的，不另设增量路径。
- 原始/汇总分界按小时对齐；迟到标记用事务可见性判定清除，聚合期间提交的事件不会被误清。
- 汇总行保存的 `cost_known_requests` 由读取面显式取用，部分计价小时不再被当作全部已知成本。
- 断点游标不向前 clamp，失败窗口内的未汇总小时不会被跳过；脏小时刷新从第一个完整保留小时开始。

## 已知边界

- 2026-12-21 规范扩展（REQ-ROLLUP-006）已实现；迁移将回填游标指向现存最早保留网关小时，升级后需运行一次保留期/汇总任务（或 `api rollup`）重建保留窗口；已被原始清理切过的完整 `usage_rollup_hourly` 桶仍保持原值，但新建维度表与新增网络字节列会从存活原始片段回填一次（维度表仅在该小时为空时回填，后续不再覆盖）。
- 延迟分位数是直方图估算值，按桶上界返回，精度受固定对数桶限制。
- 被清理切过的小时只增不减：桶内请求数大于存活行数时永不重建。生产路径上唯一会减少某小时行数的是清理本身（重算与归属纠正只改列，不改 `occurred_at`），所以这个取舍不会隐藏真实变更。
- 5m 趋势没有汇总表示；早于原始保留期的 5m + `include_rollup` 请求返回 `400`，短期区间仍读原始事件。来源对比与思考等级区保持各自现有读面。
- `USAGE_ROLLUP_RETENTION_DAYS` 默认 `0`（永久保留）；显式设置后保留期任务按批删除旧小时汇总，且只删网关小时。
- 导入小时只由 05 维护，不随导入自动生成。重新导入归档或补历史后必须重跑 05，否则分界以下的旧小时停在上一版聚合；部署统一分界的读面之前必须先跑完 05，否则分界以下的导入历史会从读数中消失。
- 汇总桶按 UTC 整点切分，窗口两端各可能多覆盖至多一个小时；1d 序列的汇总侧按桶起点所在业务日期归日，业务时区偏移不是整小时（如 `Asia/Kolkata`）时日界附近最多偏移一个小时。两者都已在 `docs/api.md` 声明。

## 验证记录

- 合并前经四轮独立审查，阻断项与建议项均已修复；本轮同时移除了记录旧 HEAD 结论的阶段性审查文档。

- PostgreSQL 19.0（`postgres:19.0-alpine`）上以 CI 相同的 `TEST_DATABASE_URL` 执行 `go test -p 1 -count=1 ./...`，全部包通过。
- 集成用例覆盖断点游标、迟到小时标记、延迟直方图合并、1h/1d 趋势、来源过滤与汇总保留清理。
- 2026-12-21 审查修复：新增多模型会话 rollup 不重复计数集成用例与切过小时的维度/字节回填集成用例；迁移 `00060`/`00061` 将回填游标指向现存最早保留网关小时；`api retention prune`/`api rollup` 升级后重建保留窗口。
