# 用量小时汇总 生命周期

> 主题局部背景：为何存在、如何演进、兼容性如何保持。完整取舍理由见 `SPEC.md`。

## 背景

`usage_events` 默认只保留 30 天，超过窗口的网关用量会随清理消失，长期统计没有数据来源。小时汇总在清理之前把网关用量折叠为每小时的计数、token 与成本，让趋势、模型排名与 P50/P95 估算在原始事件被删除之后仍然可用。

## 兼容性

- 汇总只覆盖 `source = 'gateway'`；导入历史永久保存在 `usage_events`，不进入汇总，读取面继续走原始表。
- `overview`、`usage/timeseries` 与 `usage/breakdown` 默认不启用汇总，`include_rollup` 显式开启后才改变数据来源。`usage/sources` 与 `usage/rollups` 属于汇总读面：前者把网关覆盖范围延伸到汇总历史，后者的网关门禁读汇总，调用方看到的结果与升级前不同。
- 新增四张表（`usage_rollup_hourly`、`usage_rollup_latency_hourly`、`usage_rollup_progress`、`usage_rollup_dirty_hours`）与 `USAGE_ROLLUP_RETENTION_DAYS`（默认 `0` 表示永久保留），未设置时不删除任何汇总。

## 演进

- 迁移版本随 `main` 上的迁移推进而重编号；汇总表结构变更一律新增迁移，不改已发布脚本。
- 迟到事件通过 `usage_rollup_dirty_hours` 标记并在后续运行重算；重算按整小时整体替换旧桶，不依赖 upsert 覆盖旧维度组合。
