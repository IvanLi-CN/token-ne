# 用量小时汇总 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准。

## 已实现

- `00052_usage_rollup_hourly.sql`：小时汇总表、维度唯一索引与小时索引。
- `00053_usage_rollup_latency.sql`：固定对数桶的延迟/首字节直方图与 TTFT 总和。
- `store.RollupUsage`：按 UTC 小时聚合网关事件，整桶 upsert，包含全部 token 维度、费用、`reasoning_effort` 与延迟直方图。
- `store.RollupFloor`：保留期任务用它判断是否需要首次回填。
- `retention.prune`：清理前先汇总；汇总失败时跳过本次清理。
- `api rollup --from/--to`：手动回填，默认最近 24 小时。
- `GET /api/usage/rollups`：按模型、上游、下游 Key、思考等级或来源读取长期汇总。
- `GET /api/overview?include_rollup=true`、`GET /api/usage/timeseries?include_rollup=true` 与 `GET /api/usage/breakdown?include_rollup=true`：近期网关读原始事件，保留期之前读小时汇总，导入历史继续读原始事件；1h/1d 趋势使用汇总，5m 仍读原始事件。
- 总览 P50/P95 延迟由原始样本与汇总直方图合并后按桶上界估算；统计页区间摘要/模型排名与总览页摘要/趋势/模型与上游分布已使用汇总模式。

## 已知边界

- 延迟分位数是直方图估算值，按桶上界返回，精度受固定对数桶限制。
- 5m 趋势没有汇总表示，仍读原始事件；来源对比与思考等级区保持各自现有读面。
- 导入历史不进入汇总，避免与永久保留的原始行重复计数。
