# 用量小时汇总 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准。

## 已实现

- `00052_usage_rollup_hourly.sql`：小时汇总表、维度唯一索引与小时索引。
- `store.RollupUsage`：按 UTC 小时聚合网关事件，整桶 upsert，包含全部 token 维度、费用与 `reasoning_effort`。
- `store.RollupFloor`：保留期任务用它判断是否需要首次回填。
- `retention.prune`：清理前先汇总；汇总失败时跳过本次清理。
- `api rollup --from/--to`：手动回填，默认最近 24 小时。
- `GET /api/usage/rollups`：按模型、上游、下游 Key、思考等级或来源读取长期汇总。

## 已知边界

- 汇总不保存逐请求延迟，因此 P95/P50 延迟仍只来自原始 `usage_events`；长期区间的延迟分位数需要后续直方图设计。
- 统计页已接入“思考等级（网关）”汇总区；总览、模型排名与来源对比仍读原始事件，长期区间的自动切换待接入。
- 导入历史不进入汇总，避免与永久保留的原始行重复计数。
