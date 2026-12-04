# 用量统计与历史数据迁移主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整取舍保留在 `docs/adr/`。规范正文以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 主题以本次任务引入，当前生命周期为 `active`。
- 迁移是增量的：新增两列可空，不需要重写既有行；回填只补历史行，不改列定义之外的结构。
- `source` 由迁移 `00016` 引入：网关行沿用默认值 `gateway`，导入行写来源名。
- 线协议保持 `protocol_version=1`；`/internal/v1/usage/batch` 新增两个可选字段。core 与迁移必须协同升级：旧 core 不发送这两个维度时，成本按未知处理，不再用减法回退。

## Replacements / Background

- 早期方案是继续用 `input − cached − write` 推导未缓存输入。被否决的原因写在 ADR 0019：减法会为负，越界时被运行时静默改写，事后无法判断某行是否被改过。
- 早前实现（已丢弃）把迁移设计成「网关之外的历史用量导入」，并附带来源过滤。本次任务的目标不同：迁移对象是外部系统的完整调用表，其中一部分来源的统计口径来自更早的号池统计。来源过滤能力被并入本主题的 `Usage source`。
- 曾考虑迁入 `stats_source_snapshots` 与 `stats_source_deltas`。被排除：用户明确这两张表不在迁移范围，且它们是无逐条事实支撑的外部抓取汇总。
- 曾考虑迁入 `invocation_rollup_hourly` 与 `invocation_failure_rollup_hourly`。被排除：rollup 是源项目的性能产物，可缺失、可重算，不作为迁移对象。
- 曾考虑为目标表加行内一致性约束。被否决：宁可记录一条内部不一致的事实，也不让真实用量无法入库；成本正确性由「不再依赖减法」保证，而不是由约束保证。

## Coverage Boundary

- 来源数据存在日期空洞，且空洞长度随部署而异。分析界面必须把空区间呈现为空态，不得画零值。
- 来源数据的最晚时间早于当前时间；此后的时间范围在本项目中没有对应事实。

## Related Changes

- ADR 0019：token 维度独立存储，成本不再依赖减法。
- ADR 0024：延迟字段按测量作用域命名；`attempt_*` 取代 `upstream_*`，v1 保留兼容别名（issue #52）。
- 导入 rollup 桶在 `GET /api/usage/sources` 的 `requests`、breakdown 排序、请求列表/详情桶标注与尝试/延迟均值排除，由 `../price-timeline/SPEC.md` 的 `REQ-PTL-009` 接管。
