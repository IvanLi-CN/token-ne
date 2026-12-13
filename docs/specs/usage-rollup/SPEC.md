# 用量小时汇总

> 当前有效规范以本文件为准；实现状态与验证记录写入 `IMPLEMENTATION.md`。

## Context and Scope

- Context: 网关原始 `usage_events` 只保留 `USAGE_RETENTION_DAYS`（默认 30 天）。清理后，总览、分析页与模型/上游/下游 Key 的长期统计会一起消失；历史导入行虽然永久保留，但不能替代网关自身的长期聚合。
- In scope: 网关用量的小时汇总表、完整小时聚合、迟到事件重算、保留期清理前的聚合保护、历史回填命令、只读汇总查询。
- Out of scope: 导入 `codex-vibe-monitor` 的 rollup 表；逐请求明细；响应正文；告警；按用户分账。

## Terms and Interfaces

- **Usage rollup**：`usage_rollup_hourly` 中的一行，表示一个 UTC 小时、一组维度上的网关用量。
- **Gateway-only**：汇总只包含 `source='gateway'` 的 `usage_events`。导入历史永久保留在原始表，汇总不复制它，避免与原始行重复计数。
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
- 导入行 MUST NOT 进入汇总，MUST 继续由 `usage_events` 提供。

### REQ-ROLLUP-004

- 保留期清理前 MUST 先完成对应小时的汇总；汇总失败时 MUST NOT 删除原始事件。
- 回填 MUST 持久化失败游标；重启或下一轮运行 MUST 从失败小时继续，MUST NOT 跳过未完成的小时直接清理。
- 首次在已有部署上运行时 MUST 至少回填当前保留窗口；之后每次运行 MUST 刷新最近两个完整小时。
- 汇总表与延迟直方图表 MUST NOT 受 `USAGE_RETENTION_DAYS` 删除；`api rollup --from/--to` MUST 可手动回填任意合法区间。
- `USAGE_ROLLUP_RETENTION_DAYS` MUST 默认为 `0`（永久保留）；设置后保留期任务 MAY 按批删除更旧的小时汇总，操作者需明确接受长期统计随之下沉。

### REQ-ROLLUP-005

- `GET /api/usage/rollups` MUST 按 `group_by=model|upstream|downstream_key|reasoning_effort|source` 返回长期汇总，`limit` 为 1–100。
- `include_rollup=true` 与 `interval=5m` 且区间早于原始保留期时 MUST 返回 `400`，MUST NOT 静默漏计旧网关事件。
- 读取面 MUST NOT 把导入行混入汇总；需要导入历史时继续使用现有 `usage_events` 查询。
- `GET /api/overview`、`GET /api/usage/timeseries` 与 `GET /api/usage/breakdown` MUST 支持 `include_rollup=true`：保留期之前的网关小时读汇总，近期网关事件与导入历史读原始表；同一事实 MUST NOT 同时从两处计数。
- 1h/1d 趋势 MUST 使用汇总；5m 没有汇总表示，MUST 继续读原始事件。
- 总览延迟 MUST 由原始样本与汇总直方图合并后计算；直方图桶 MUST 为固定对数桶，分位数按桶上界返回，MUST 在文档中说明这是估算值。
- 平均尝试次数 MUST 在汇总区间仍然可用：汇总行保存该桶自身的 attempts，读取面按 `sum(attempts)/sum(requests)` 合并原始与汇总两侧，MUST NOT 因缺少原始行而退化为空值。
- 统计页的区间摘要与模型排名 MUST 使用汇总模式；总览页在 1h/1d 区间 MUST 让摘要、趋势与模型/上游分布共用同一数据来源，5m 区间三者一致读原始事件，MUST NOT 出现摘要读汇总而趋势读原始的自相矛盾。

## Verification

- 真实 PostgreSQL 上验证：网关两行同一小时同一思考等级合并、不同思考等级分行、导入行不进入汇总、重跑幂等。
- 真实 PostgreSQL 上验证：延迟直方图与近期原始样本合并、P95 按桶上界返回、1h/1d 序列与来源过滤、迟到小时标记与汇总保留清理。
- `server/internal/retention` 验证失败游标不会被跳过，且汇总失败时清理调用次数为零。

## Related ADRs

None
