# 用量小时汇总

> 当前有效规范以本文件为准；实现状态与验证记录写入 `IMPLEMENTATION.md`。

## Context and Scope

- Context: 网关原始 `usage_events` 只保留 `USAGE_RETENTION_DAYS`（默认 30 天）。清理后，总览、分析页与模型/上游/下游 Key 的长期统计会一起消失；历史导入行虽然永久保留，但不能替代网关自身的长期聚合。
- In scope: 网关用量的小时汇总表、完整小时聚合、迟到事件重算、保留期清理前的聚合保护、历史回填命令、只读汇总查询；会话、上游与模型维度的 gateway 小时汇总与 duration/TTFT/TTFB 直方图。
- Out of scope: 导入源侧 rollup 的表结构（只复用同样的小时语义）；逐请求明细；响应正文；告警；按用户分账。

## Terms and Interfaces

- **Usage rollup**：`usage_rollup_hourly` 中的一行，表示一个 UTC 小时、一组维度上的某个来源用量。
- **网关小时**：由服务内写入者（保留期任务、`api rollup`、`api retention prune`）从 `usage_events` 重建的小时，`source='gateway'`。
- **导入小时**：由离线构建从去重后的非网关原始行生成的小时，一次性写入，不在请求路径内重建。
- **来源统一分界**：读取面只有一个分界（`RollupCutoff`）；分界之前的所有来源读汇总，分界及之后读原始行，同一来源的同一小时只从一侧计数。
- **Conversation rollup**：`usage_conversation_rollup_hourly` 中的一行，表示一个 UTC 小时、`(downstream_key_id, prompt_cache_key, upstream_id)` 维度上的网关用量；`upstream_id` 可空，覆盖无上游尝试的失败请求。
- **Upstream rollup**：`usage_upstream_rollup_hourly` 中的一行，表示一个 UTC 小时、`upstream_id` 维度上的网关用量。
- **Model rollup**：`usage_model_rollup_hourly` 中的一行，表示一个 UTC 小时、`(upstream_id, model)` 维度上的网关用量；`model` 为 `coalesce(resolved_model, requested_model)`。
- **Latency histogram**：固定 23 桶的对数直方图，分别记录 duration、TTFT 与上游 TTFB；百分位按桶上界返回。
- Interfaces: `usage_rollup_hourly`、`usage_rollup_latency_hourly`、`usage_conversation_rollup_hourly`、`usage_upstream_rollup_hourly`、`usage_model_rollup_hourly`、`api rollup`、`GET /api/usage/rollups`、`retention.prune`。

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

### REQ-ROLLUP-006

- 汇总 MUST 新增会话、上游与模型三个 gateway 小时维度表：`usage_conversation_rollup_hourly`、`usage_upstream_rollup_hourly` 与 `usage_model_rollup_hourly`；会话表唯一键 `(bucket_start, downstream_key_id, prompt_cache_key, upstream_id)`，其中 `downstream_key_id` 与 `prompt_cache_key` 非空、`upstream_id` 可空并使用 `nulls not distinct`；上游表唯一键 `(bucket_start, upstream_id)`，`upstream_id` 非空；模型表唯一键 `(bucket_start, upstream_id, model)`，`upstream_id` 与 `model` 非空。
- 三个表 MUST 保存请求/成功/失败计数、Token 与 paired 计数、成本与已知成本请求数、首末 `occurred_at`；会话表 MUST 额外保存 `models` 去重数组；三个表 MUST 各自保存 duration、TTFT、上游 TTFB 的 23 桶固定对数直方图，无样本时各桶计数为零且数组仍为 23 个元素，MUST NOT 伪造样本；百分位在无样本时返回空值。
- 三个表 MUST 只聚合 `source='gateway'`；导入历史 MUST NOT 进入这些汇总。会话表 MUST 只包含 `downstream_key_id` 非空且归一化 `prompt_cache_key` 非空的请求；上游/模型表 MUST 只包含 `upstream_id` 非空的尝试。
- 写入 MUST 复用现有完整小时重建、迟到小时重算、清理前汇总与 `USAGE_ROLLUP_RETENTION_DAYS` 清理；重跑 MUST 按整小时替换，MUST NOT 累加两次；`api rollup` MUST 回填现有保留期内网关数据；新增维度表或汇总列的迁移 MUST 将回填游标指向现存最早保留网关小时，使升级后的首次回填覆盖当前原始保留窗口。
- 读取面 MUST 用早于 `RollupCutoff` 的完整小时汇总加保留分界及之后的原始行合并（窗口起点早于分界时从起点所在小时开始）；`5m` MUST 读原始行；`All` MUST 读全部保留汇总加保留分界后的原始行；脏小时由回填重算；同一事实 MUST NOT 同时从汇总与原始行计数。
- 百分位 MUST 从合并后的直方图按最近秩计算，返回桶上界；`All` 延迟 MUST 精确到桶上界；读取面 MUST 支持会话聚合（跨 `upstream_id` 求和）与上游/模型过滤。
- 三个表 MUST 只保存聚合用量，MUST NOT 保存在途或瞬时状态；实时视图对它们的读取受 realtime-dashboard 主题的实时持久化例外约束。
- Inputs: `usage_events`（gateway）、现有 rollup 调度/保留期任务、`api rollup`。
- Outputs: 跨原始保留期的会话/上游/模型统计与延迟直方图。

## Verification

### VER-ROLLUP-001

- Method: 真实 PostgreSQL 上构造同一小时同一思考等级的两行网关事件与不同思考等级的两行事件，重跑汇总并核对请求数、成功/失败、Token 维度、费用与 `cost_known_requests`。
- covers: `REQ-ROLLUP-001`
- Pass condition: 同维度行合并、不同思考等级分行；未知费用不折算为零且由 `cost_known_requests` 暴露。

### VER-ROLLUP-002

- Method: 构造空模型/上游/下游 Key/思考等级事件，并写入大小写混合与超过 64 字符的思考等级。
- covers: `REQ-ROLLUP-002`
- Pass condition: 空维度保持为空、不写空串或 `unknown`；思考等级原样保存、长度上限与大小写符合契约。

### VER-ROLLUP-003

- Method: 对同一网关小时重跑汇总、向已汇总小时写入迟到事件、写入导入小时并触发网关重算；构造被保留期清理切过的小时。
- covers: `REQ-ROLLUP-003`
- Pass condition: 重跑幂等不双计、迟到小时被标记并整小时替换、导入小时不被改写、被清理切过的小时跳过且清除标记。

### VER-ROLLUP-004

- Method: 模拟汇总失败、断点重启与保留期清理；设置 `USAGE_ROLLUP_RETENTION_DAYS` 并执行清理。
- covers: `REQ-ROLLUP-004`
- Pass condition: 失败游标不被跳过、汇总失败时清理调用次数为零、回填覆盖当前保留窗口、汇总保留清理只删 `source='gateway'` 小时。

### VER-ROLLUP-005

- Method: 真实 PostgreSQL 上验证去重后构建的导入小时与原始行逐来源逐小时合计相等、缺桶计数为零；验证延迟直方图与近期原始样本合并、P95 按桶上界返回、1h/1d 序列与来源过滤、`include_rollup` 分界、`GET /api/usage/rollups`、5m 守卫与平均尝试次数。
- covers: `REQ-ROLLUP-005`
- Pass condition: 导入小时与原始行对账、缺桶为零、百分位按桶上界、序列/来源/分界正确、5m 早于保留期返回 400、平均尝试次数在汇总区间可用。

### VER-ROLLUP-006

- Method: 真实 PostgreSQL 上验证三张新表的小时重建与原始行逐维度合计相等、迟到小时重算幂等、被清理切过的小时跳过、汇总保留清理只删 gateway、回填覆盖当前保留窗口；构造可空 `upstream_id` 的会话行、模型 `coalesce(resolved_model, requested_model)` 行与跨保留期数据。
- covers: `REQ-ROLLUP-006`
- Pass condition: 三表与原始行对账、会话表可空 `upstream_id` 唯一、模型表维度正确、三个直方图按桶上界计算百分位、`5m` 读原始与 `All` 读汇总的分界不重复计数、导入历史不进入 gateway 汇总。

## Related ADRs

- [ADR 0056](../../adr/0056-session-upstream-model-usage-rollups.md)
