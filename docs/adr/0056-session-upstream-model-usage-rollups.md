# 会话、上游与模型用量采用小时汇总与直方图

实时界面需要把会话、上游和模型的请求数、Token、成本与延迟分位数延伸到原始 `usage_events` 保留期之外（默认 30 天），而现有 `usage_rollup_hourly` 缺少 `prompt_cache_key`，延迟直方图也只按 `source` 汇总，不按上游或模型拆分。决定在用量 rollup 域新增三张 gateway 小时汇总表：`usage_conversation_rollup_hourly`（键含可空 `upstream_id`，按 `nulls not distinct` 唯一）、`usage_upstream_rollup_hourly` 与 `usage_model_rollup_hourly`，保存请求/成功/失败计数、Token 与 paired 计数、成本、首末时间与 duration/TTFT/TTFB 三个固定对数桶直方图；早于保留分界 `RollupCutoff` 的小时读汇总（窗口起点早于分界时从起点所在小时开始），保留分界及之后的小时与 `5m` 读原始行，`All` 读全部保留汇总加保留分界后的原始行；脏小时由回填重算；保留期跟随 `USAGE_ROLLUP_RETENTION_DAYS`（默认永久），回填现有保留期内的网关数据。长窗口与 `All` 的实时统计读取这些汇总；`5m`、保留分界及之后的小时与逐条终态调用仍读取原始 `usage_events`；在途状态不写入数据库，逐条终态调用仍受原始保留期限制。

## Considered Options

- 只读原始 `usage_events`：拒绝；原始保留期默认 30 天，`All` 会随时间丢失历史，且长窗口反复扫描原始行成本不可接受。
- 只把会话维度留作未来扩展：拒绝；当前统计需要跨保留期的会话与上游数据，未来再补会让已清理的历史无法回填。
- 只存计数与成本、不存直方图：拒绝；`All` 的 avg/p95 延迟无法从计数推导，只能显示未知。
- 把直方图并入现有 `usage_rollup_hourly`：拒绝；该表唯一键已包含模型、上游、下游 Key 与思考等级，且现有行没有直方图；在每一行上新增三个 23 桶数组会显著放大表体积，同时仍缺少 `prompt_cache_key`。

## Consequences

- 三张新表与现有汇总共用完整小时重建、迟到小时重算、清理前汇总与保留期清理；会话/上游/模型的 `All` 聚合与延迟分位数不再受原始保留期限制。
- 会话 × 上游 × 小时的直方图行数随会话基数增长，写入与存储成本高于只存计数；这是 `All` 延迟精确的代价。
- 汇总只覆盖网关事件；导入历史不进入 gateway 汇总。会话汇总不包含无 `prompt_cache_key` 的请求。
- 逐条终态调用仍来自原始 `usage_events`；超过原始保留期后无法逐条显示，只能用聚合统计。
- `REQ-LIVE-021` 的实时持久化限制增加例外：实时状态仍在内存，但允许读取 usage rollup 域的新增汇总表。
