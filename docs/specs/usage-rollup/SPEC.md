# 用量小时汇总

> 当前有效规范以本文件为准；实现状态与验证记录写入 `IMPLEMENTATION.md`。

## Context and Scope

- Context: 网关原始 `usage_events` 只保留 `USAGE_RETENTION_DAYS`（默认 30 天）。清理后，总览、分析页与模型/上游/下游 Key 的长期统计会一起消失；历史导入行虽然永久保留，但不能替代网关自身的长期聚合。
- In scope: 网关用量的小时汇总表、完整小时聚合、迟到事件重算、保留期清理前的聚合保护、历史回填命令、只读汇总查询。
- Out of scope: 导入源侧 rollup 的表结构（只复用同样的小时语义）；逐请求明细；响应正文；告警；按用户分账。

## Terms and Interfaces

- **Usage rollup**：`usage_rollup_hourly` 中的一行，表示一个 UTC 小时、一组维度上的某个来源用量。
- **网关小时**：由服务内写入者（保留期任务、`api rollup`、`api retention prune`）从 `usage_events` 重建的小时，`source='gateway'`。
- **导入小时**：由离线构建从去重后的非网关原始行生成的小时，一次性写入，不在请求路径内重建。
- **来源统一分界**：读取面只有一个分界（`RollupCutoff`）；分界之前的所有来源读汇总，分界及之后读原始行，同一来源的同一小时只从一侧计数。
- Interfaces: `usage_rollup_hourly`、`api rollup`、`GET /api/usage/rollups`、`retention.prune`。

## Requirements

### REQ-ROLLUP-001

- 汇总表 MUST 按 UTC 小时分桶，MUST 只聚合完整小时。
- 汇总 MUST 覆盖请求数、成功/失败数、已知成本请求数、总 token、全部 token 维度与费用。
- 费用 MUST 只累加已知值；未知费用 MUST 通过 `cost_known_requests` 暴露，MUST NOT 折算为零。

### REQ-ROLLUP-002

- 汇总维度 MUST 包含 `source`、`requested_model`、`resolved_model`、`upstream_id`、`downstream_key_id` 与 `reasoning_effort`（思考等级）。
- 维度为空 MUST 保持为空，MUST NOT 用空串或 `unknown` 写入汇总表；读取面可把空值展示为 `unknown`。
- `reasoning_effort` MUST 原样保存，最多 64 个字符，大小写不折叠。

### REQ-ROLLUP-003

- 同一维度组合的小时桶 MUST 可重复计算；重跑 MUST 用源数据整体替换该桶，MUST NOT 累加两次。
- 迟到事件落入已汇总小时时，下一次刷新 MUST 重算该小时并覆盖旧桶；摄取 MUST 记录待重算的小时。被保留期清理切过的小时是例外：当桶内请求数大于存活原始行所能解释的请求数时，重建只会用残片覆盖完整记录，因此该小时 MUST 跳过并清除标记，落在这类小时里的迟到事件不会被计入。这是保持重算幂等的代价，实现文档 MUST 说明该边界及其反向情形。
- 服务内写入者 MUST 只重建 `source='gateway'` 的小时；迟到重算与整小时替换 MUST NOT 删除或改写导入小时。
- 导入小时 MUST 由离线构建从去重后的原始行生成，MUST 与在线写入者使用相同的维度、列表达式与延迟桶函数；重新导入归档后 MUST 重跑构建。

### REQ-ROLLUP-004

- 保留期清理前 MUST 先完成对应小时的汇总；汇总失败时 MUST NOT 删除原始事件。
- 回填 MUST 持久化失败游标；重启或下一轮运行 MUST 从失败小时继续，MUST NOT 跳过未完成的小时直接清理。
- 首次在已有部署上运行时 MUST 至少回填当前保留窗口；之后每次运行 MUST 刷新最近两个完整小时。
- 汇总表与延迟直方图表 MUST NOT 受 `USAGE_RETENTION_DAYS` 删除；`api rollup --from/--to` MUST 可手动回填任意合法区间。
- `USAGE_ROLLUP_RETENTION_DAYS` MUST 默认为 `0`（永久保留）；设置后保留期任务 MAY 按批删除更旧的小时汇总，操作者需明确接受长期统计随之下沉。
- 汇总保留清理 MUST 只删除 `source='gateway'` 的小时桶；导入小时 MUST NOT 被清理任务删除——分界以下的原始行仍在，但读取面只认汇总，删桶等于丢历史。

### REQ-ROLLUP-005

- `GET /api/usage/rollups` MUST 按 `group_by=model|upstream|downstream_key|reasoning_effort|source` 返回长期汇总，`limit` 为 1–100。
- `include_rollup=true` 与 `interval=5m` 且区间早于原始保留期时 MUST 返回 `400`，MUST NOT 静默漏计旧网关事件。
- 读取面 MUST 用同一保留期分界处理所有来源：分界之前的每个来源读汇总，分界及之后的读原始表；同一事实 MUST NOT 同时从两处计数。
- 分界以下的每个来源每小时 MUST 有汇总桶；缺桶 MUST 作为数据缺口在验收中失败，MUST NOT 静默丢小时。
- `GET /api/overview`、`GET /api/usage/timeseries` 与 `GET /api/usage/breakdown` MUST 支持 `include_rollup=true` 并按上述分界取数。
- 匿名公开端点 `GET /api/public/metrics/v1/token-ne` 的 90 天活动 MUST 按同一分界取数：分界以下的每个来源读小时汇总，分界及以上读原始事件；`tokensPerMinute`、`parallelCalls` 与今日序列 MUST 继续只读网关状态，不混入导入历史。
- 1h/1d 趋势 MUST 使用汇总；5m 没有汇总表示，MUST 继续读原始事件。
- 总览延迟 MUST 由原始样本与汇总直方图合并后计算；直方图桶 MUST 为固定对数桶，分位数按桶上界返回，MUST 在文档中说明这是估算值。
- 平均尝试次数 MUST 在汇总区间仍然可用：汇总行保存该桶自身的 attempts，读取面按 `sum(attempts)/sum(requests)` 合并原始与汇总两侧，MUST NOT 因缺少原始行而退化为空值。
- 统计页的区间摘要与模型排名 MUST 使用汇总模式；总览页在 1h/1d 区间 MUST 让摘要、趋势与模型/上游分布共用同一数据来源，5m 区间三者一致读原始事件，MUST NOT 出现摘要读汇总而趋势读原始的自相矛盾。

## Verification

- 真实 PostgreSQL 上验证：网关两行同一小时同一思考等级合并、不同思考等级分行、网关重算不触碰导入小时、重跑幂等。
- 真实 PostgreSQL 上验证：去重后构建的导入小时与原始行逐来源逐小时合计相等、缺桶计数为零。
- 真实 PostgreSQL 上验证：延迟直方图与近期原始样本合并、P95 按桶上界返回、1h/1d 序列与来源过滤、迟到小时标记与汇总保留清理。
- `server/internal/retention` 验证失败游标不会被跳过，且汇总失败时清理调用次数为零。

## Related ADRs

None
