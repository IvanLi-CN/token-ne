# Upstream tiers and affinity-aware retry

> 档位作用域由 [ADR 0052](0052-binding-tier-default-and-override.md) 取代：档位下移到绑定，上游档位成为缺省值；本 ADR 的亲和重试行为仍然有效。

上游的 `enabled` 布尔值无法表达主力、普通、兜底和禁入，也让亲和对话在失败时只能切换到其他上游，丢掉 prompt cache。我们决定用 **Upstream tier**（`primary / standard / last_resort / blocked / disabled`）替代上游级启用开关：`blocked` 保留目录同步但不参与自动路由，`disabled` 停止批量目录同步；候选先按兜底/非兜底分组；非兜底组内按 **Recent upstream**、档位（主力先于普通）、**Affinity rank** 和稳定 ID 决定。存在亲和目标时，401/403/1xx/3xx 原地重试一次后切换，5xx/connect 重试到预算最后一次才换；自动绑定在故障接管或临时失败切换后完整成功时按 **Failover rebinding** 改写，`last_resort` 成功只产生临时绑定，有主力/普通候选时让位。文本尝试预算默认 3，存在 `last_resort` 候选时为 4；手动绑定仍是硬约束，只尝试一次且永不改写。

## Consequences

- 快照 schema 升到 v3；旧 core 只在全部上游为 `standard`/`disabled` 时接收等价的 v2 快照，否则保持权重 0。
- 路由规则作用域命中后仍锁定该上游；目标为 `blocked`/`disabled` 时返回 503，不回落全局。
- 同渠道重试沿用提交前重试的计费假设；首字节/空闲超时和 408 不做同渠道重试，避免把可能已生成的请求重复发送。
- `blocked` 与 `disabled` 的区别只在批量目录同步；两者都不产生候选。
