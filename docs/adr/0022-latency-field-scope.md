# ADR 0022: 延迟字段按测量作用域命名

## Status

Accepted.

## Context

`usage_events` 的四个延迟字段描述的是两组测量区间，而不是“上游/下游”两侧的对应物：

| 字段 | 起点 | 终点 | 作用域 |
| --- | --- | --- | --- |
| `duration_ms` | 请求进入网关 | 响应结束 | 请求 |
| `ttft_ms` | 请求进入网关 | 下游收到首个语义增量 | 请求，仅流式 |
| `upstream_ttfb_ms` | 产生终态的上游尝试开始 | 该次尝试收到上游首字节 | 终态尝试 |
| `upstream_duration_ms` | 产生终态的上游尝试开始 | 该次尝试的上游响应结束 | 终态尝试 |

`Observation::semantic()` 用 `self.started.elapsed()`，`core/src/proxy/retry.rs` 的 `upstream_ttfb` 用 `attempt_started.elapsed()`。`upstream_` 前缀描述的是“侧”，而字段之间的真实差别是“范围”；`ttft` 与 `ttfb` 连终点也不同（语义增量 vs 首字节），所以它们不是同一指标的粗细版本。

## Decision

- 延迟字段按测量作用域命名：无范围前缀表示请求级（从请求进入网关起算），`attempt_` 前缀表示终态上游尝试级（从该次尝试开始起算）。作用域与上下游方向无关。
- `upstream_ttfb_ms`、`upstream_duration_ms` 改名为 `attempt_ttfb_ms`、`attempt_duration_ms`；`ttft_ms`、`duration_ms` 保持原名，字段说明写清请求级与仅流式约束。
- 四个字段都保留。`ttft_ms` 覆盖排队、选路、建连、重试与语义增量检测，无法由尝试级字段派生；尝试级字段在非流式请求和没有首增量的流式失败上仍然可用。
- 改名走协议增量兼容：控制面先同时接受新旧字段名，core 在一个迁移窗口内双写，数据库列在独立迁移中重命名，旧名字在主版本提升时删除。
- 将来的客户端观测使用新的作用域前缀，不复用 `attempt_`。

## Considered Options

- 只补文档、不改名：拒绝。OpenAPI 与数据库 schema 是使用者直接读的契约，注释不能消除 `upstream_` 的错误暗示。
- 删除一个字段、另一个改为派生值：拒绝。两个区间不互相包含，派生会丢信息。
- 四个字段都加 `request_` / `attempt_` 前缀：未采用。`ttft_ms` 与 `duration_ms` 已经是请求级默认口径，只改两个误导字段可以让 v1 兼容成本最小；若将来决定显式标注请求级，四个字段应一起改。

## Consequences

- 字段名与测量起点一致，读 schema 不再需要猜“上游”指方向还是范围。
- 改名波及 core 上报、控制面摄入、OpenAPI、前端与已有数据，必须独立于 token 维度修复与历史数据迁移。
- 迁移窗口内同一事件可能同时携带新旧字段，聚合只读其中一个名字。
- `p50_ttft_ms`、`p95_ttft_ms` 名称不变，但必须说明它只覆盖流式且已观测到首增量的事件。
