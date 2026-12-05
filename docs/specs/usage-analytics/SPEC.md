# 用量统计与历史数据迁移

> 本文件是主题的长期需求契约。实现覆盖、交付进度写在 `IMPLEMENTATION.md`；生命周期与变更背景写在 `HISTORY.md`。

## Context and Scope

- Context: 控制面已有请求级用量事实，但聚合层只输出请求数、token 总量与费用；参与计费的「未缓存文本输入」「非推理文本输出」没有独立列，只能在算钱时由减法得到，明细越界时会被运行时静默改写。同时，一个独立部署的用量监控系统积累了较长时间的真实调用记录，从未进入本项目。
- In scope: token 维度独立持久化与成本去减法、外部历史事实迁移、统计聚合扩展、独立分析页。
- Out of scope: 在途调用流（Live）、prompt cache 会话追踪、请求/响应原始报文迁移、失败细类迁移、CSV 导出、定时报表、告警、按下游 Key 分账。

## Terms and Interfaces

- `Token dimension`：参与计费的一个独立 token 计数。每个维度独立持久化，不用总量减其他维度得到。定义见 `../../GLOSSARY.md`。
- `Text input tokens`：未命中缓存、也未写入缓存的文本输入。
- `Text output tokens`：既非推理、也非音频的文本输出。
- `Usage source`：写入一条用量事实的生产者。历史迁移的来源写作 `codex-monitor-xy` 与 `codex-monitor-proxy`，保留参考项目自身的统计口径。
- `Usage import batch`：一次历史迁移的台账行。
- `Imported usage`：本网关之外已经发生的调用。没有 core 与上游身份。
- Interfaces: `usage_events` 表、`POST /internal/v1/usage/batch`、`GET /api/{overview,usage/timeseries,usage/breakdown,usage/sources,requests}`、`api` 可执行文件的 `import usage` 子命令。

## Requirements

### REQ-STAT-001

- 参与计费的每个 token 维度 MUST 独立存储在 `usage_events`，MUST NOT 在运行时通过总量相减得到。
- 维度集合 MUST 覆盖未缓存文本输入、缓存输入、缓存写入、音频输入、非推理文本输出、推理、音频输出。
- Inputs: `00001_phase1.sql` 与 `00008_price_dimensions.sql` 的现有列。
- Outputs: `usage_events.text_input_tokens` 与 `usage_events.text_output_tokens`。
- covers: `../../prd.md#fr-9-用量与延迟核算`

### REQ-STAT-002

- 成本计算 MUST 只读取存储的维度，MUST NOT 包含 `input - cached - write` 或 `output - reasoning` 形式的推导。
- Inputs: `server/internal/cost/cost.go`。
- Outputs: 接收显式文本输入与文本输出的成本计算。
- covers: `../../prd.md#fr-9-用量与延迟核算`

### REQ-STAT-003

- 控制面 MUST NOT 在写入前修补上报的 token 数字；provider 口径换算 MUST 只在数据面完成，因为只有数据面能看到原始响应。
- Inputs: `server/internal/store/usage_ingest.go` 的归一化路径、`core/src/proxy/commit.rs`。
- Outputs: 入库值与上报值一致。
- covers: `../../prd.md#fr-9-用量与延迟核算`

### REQ-STAT-004

- 历史行 MUST 在数据库迁移脚本内补全两个新维度。
- 任一参与回填的维度为空、或相减结果为负时，该行两列 MUST 保持为空，MUST NOT 截断为零。
- 回填 MUST 输出计数摘要，且摘要经迁移日志可见。
- Inputs: 迁移前的 `usage_events`。
- Outputs: 补全后的表与迁移日志中的统计行。
- covers: `../../prd.md#fr-9-用量与延迟核算`

### REQ-STAT-005

- 新增维度 MUST 可空，且 MUST NOT 附加行内一致性约束；一条内部不一致的事实仍应能够入库。
- 理由：宁可记录一条真实发生过、但计数互相矛盾的用量，也不让这批数据整体无法写入。成本正确性由 REQ-STAT-002 保证，不依赖约束。
- covers: `../adr/0019-token-dimensions-stored-not-derived.md`

### REQ-STAT-006

- 外部来源的调用事实 MUST 全量迁移，逐行可对数。
- 迁移 MUST 幂等：同一来源重复执行时第二次写入为零。
- 每次迁移 MUST 留台账，且读取数 MUST 等于写入数、重复数、拒绝数之和。
- 无法迁移的行 MUST 计数并可定位，MUST NOT 静默丢弃。
- 迁移 MUST 按固定行数切片，每片独立事务；中途失败 MUST 只丢失未提交的那一片，已提交数据 MUST 在重跑时计为重复而非重新写入。切片参数属于实施细节，取值见 `PLAN.md`。
- 切片 MUST 串行推进，不并行写同一来源。
- covers: `../../prd.md#fr-9-用量与延迟核算`

### REQ-STAT-007

- 迁移 MUST 保持来源项目的时间语义，迁移后时刻 MUST NOT 偏移。
- 来源项目以 `Asia/Shanghai` 本地时间记录，且不带时区标记；迁移 MUST 按该时区解析为目标的时间点类型。
- covers: `../../prd.md#fr-9-用量与延迟核算`

### REQ-STAT-008

- 迁移 MUST NOT 重算已记录的成本，MUST NOT 为缺失成本补出数值。
- 来源项目的成本估算标记 MUST 随成本一并保留语义：估算值照原值写入，不被当作账单级事实。
- covers: `../../prd.md#fr-9-用量与延迟核算`

### REQ-STAT-009

- 迁移 MUST 区分「源未记录」与「记录为零」：源缺失的维度写空值，不写零。
- covers: `../../prd.md#fr-9-用量与延迟核算`

### REQ-STAT-010

- 导入事实 MUST NOT 被网关的保留策略删除；网关自身的清理 MUST 只作用于网关来源。
- covers: `../../prd.md#fr-9-用量与延迟核算`

### REQ-STAT-011

- 聚合端点 MUST 返回全部 token 维度、已知与未知成本计数、成功与失败计数。
- 汇总费用 MUST 只累加已知成本；未知成本 MUST 以计数形式单独给出，MUST NOT 折算为零。
- covers: `../../prd.md#fr-9-用量与延迟核算`

### REQ-STAT-012

- 控制台 MUST 提供独立分析页，MUST 与总览区分：总览回答当前状态，分析页回答选定跨度的构成。
- 分析页 MUST 默认覆盖导入数据的完整跨度，使用户无需操作控件即可看到历史数据。
- covers: `../../prd.md#fr-12-管理-web`

### REQ-STAT-013

- 分析页 MUST 呈现：区间摘要与环比、token 构成与缓存占比、模型排名与单位成本、成功失败计数、来源对比。
- 模型排名 MUST 按 `coalesce(resolved_model, requested_model)` 分组；`resolved_model` 为空的导入行按 `requested_model` 分组，避免导入历史合并为单一未知模型；历史归属更正见 [`../model-attribution-correction/SPEC.md`](../model-attribution-correction/SPEC.md)。
- covers: `../../prd.md#fr-12-管理-web`

### REQ-STAT-014

- 无数据的区间 MUST 呈现明确的空态，MUST NOT 以零值绘图。
- 环比基线无数据时 MUST 显示占位符，MUST NOT 显示零百分比。
- covers: `../../prd.md#fr-12-管理-web`

### REQ-STAT-015

- 同一指标在总览、分析页与请求详情三处 MUST 口径一致。
- covers: `../../prd.md#fr-9-用量与延迟核算`

### REQ-STAT-016

- `interval=1d` 的时间序列 MUST 按部署业务时区的本地日界分桶；DST 日可以为 23 或 25 小时。
- `5m` 与 `1h` MUST 保持 UTC 对齐，它们表达滚动窗口，不随业务时区改变相位。
- covers: `../../adr/0036-business-timezone.md`

## Verification

### VER-STAT-001

- 构造一行全部维度已知的数据，断言写入后可直接取出每个维度，且不存在依赖相减的读取路径。
- covers: `REQ-STAT-001`

### VER-STAT-002

- 构造明细之和超过总量的输入，断言成本按存储维度计算，且不出现负值费用。
- covers: `REQ-STAT-002`

### VER-STAT-003

- 断言控制面在收到内部不一致的上报时不再改写数字，入库值等于上报值。
- covers: `REQ-STAT-003`

### VER-STAT-004

- 在含负差值行为空的表上执行迁移，断言这些行两列仍为空、日志给出计数，其余行被补全。
- covers: `REQ-STAT-004`

### VER-STAT-005

- 断言迁移后仍可写入一行内部不一致的事实用量，不被约束拒绝。
- covers: `REQ-STAT-005`

### VER-STAT-006

- 对同一来源连续执行两次迁移，断言第二次写入为零、重复数等于第一次写入数。
- covers: `REQ-STAT-006`

### VER-STAT-007

- 取一条已知来源时间戳，断言迁移后的时间点等于按来源时区解析的结果。
- covers: `REQ-STAT-007`

### VER-STAT-008

- 断言源成本为空的行迁移后仍为空；断言估算成本行保留原值。
- covers: `REQ-STAT-008`

### VER-STAT-009

- 断言源缺失维度迁移后为空值，且聚合结果不把它计为零。
- covers: `REQ-STAT-009`

### VER-STAT-010

- 执行网关保留清理，断言导入事实仍存在。
- covers: `REQ-STAT-010`

### VER-STAT-011

- 断言聚合返回的已知成本之和与逐行累加一致；未知成本计数等于空成本行数。
- covers: `REQ-STAT-011`

### VER-STAT-012

- 断言分析页路由存在、默认跨度为导入数据全量、且从主导航可达。
- covers: `REQ-STAT-012`

### VER-STAT-013

- 断言五个面板在给定夹具下都有可读数值，与源数据手工核算一致；模型排名夹具包含 `requested_model` 与 `resolved_model` 不同的一行，以及一条 `resolved_model` 为空的导入行，二者分别按系统模型和请求模型呈现，不合并为 `unknown`。
- covers: `REQ-STAT-013`

### VER-STAT-014

- 断言选择无数据区间时不渲染零值图形。
- covers: `REQ-STAT-014`

### VER-STAT-015

- 同一区间下取三处数值，断言相等。
- covers: `REQ-STAT-015`

### VER-STAT-016

- 断言 `interval=1d` 的桶起点等于业务时区的本地午夜，且 `5m`/`1h` 的桶仍落在 UTC 网格。
- covers: `REQ-STAT-016`


## Related ADRs

- [ADR 0019](../../adr/0019-token-dimensions-stored-not-derived.md)
- [ADR 0035：模型归属更正原地改写事件并保留单表审计](../../adr/0035-audited-model-attribution-correction.md)
- [ADR 0038：模型归属更正使用异步费用重算](../../adr/0038-async-correction-recalculation.md)
- [ADR 0036：业务时区——KPI 日界、计划任务与进程时区](../../adr/0036-business-timezone.md)

## Visual Evidence

- ![总览趋势图（深色，台阶线与渐隐面积）](./assets/chart-trend-dark.png)
- ![总览趋势图（浅色）](./assets/chart-trend-light.png)

## References

- `../../prd.md`
- `../../api.md`
- `../../DESIGN.md`
