# 绑定档位以上游档位为缺省

ADR 0044 把档位做成上游级字段，一个上游在所有模型上只能共享同一个档位；按“系统模型 × 档位”调整路由时无法表达“同一上游在模型 A 是主力、在模型 B 是兜底”，而既有的绑定启用布尔又是第二个独立的关闭开关。我们决定把档位下移到 **Upstream model binding**：`upstream_models.tier` 可空，`NULL` 继承上游自身的 **Upstream tier**，非空即 **Tier override**；有效 **Binding tier** 为 `coalesce(binding.tier, upstream.tier)`。既有 `enabled` 折叠进档位，`enabled=false` 迁移为 `disabled`，不再保留独立开关。候选按 **Binding tier** 判定与排序；批量目录同步仍由上游缺省档位为 `disabled` 决定，绑定级 `blocked` 与 `disabled` 只影响该模型的路由。

## Considered Options

- 保持上游级档位，只做透视看板：改动最小，但拖动会跨模型同步，无法表达按模型独立的路由档位。
- 在绑定上新增独立“优先级”字段，与档位并存：能表达按模型排序，但两个关闭开关与两套排序语义会让候选规则和界面都难以解释。
- 新建 `(upstream, model, tier)` 表：身份与既有绑定完全重复；直接复用 `upstream_models` 的 `(upstream_id, model_id)` 唯一键即可。

## Consequences

- 需要数据库迁移、core snapshot schema 升级与旧 core 门禁；滚动部署期间旧 core 不能接收会产生不同路由的快照。
- 管理 API 的绑定载荷从 `enabled` 改为可空 `tier`；上游级 `enabled` 保留为 `tier != 'disabled'` 的派生值。
- 上游缺省档位仍承担“整台上游默认关闭并停止批量目录同步”的职责；绑定级关闭不再有同步副作用。
- 看板拖动写显式覆盖，恢复默认才清除；同一档位内的先后仍由 core 的亲和排序决定，看板不提供列内手工排序。
