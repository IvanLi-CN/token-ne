# 会话亲和采用控制面持久化绑定与核心本地缓存

Status: accepted

token-ne 需要让同一对话模型尽量复用同一上游，以提高上游 prompt cache 命中并减少账号切换；但 token-ne 是多 core + Caddy 加权轮询、core 不连数据库、配置只走快照的架构。决定由控制面 PostgreSQL 保存权威 **Sticky binding**，core 只持有有界内存 **Affinity cache**：绑定命中不回源，缓存缺失时调用内部 resolve，完整成功后异步 observe，人工变更通过失效推送与配置 `affinity_manual_epoch` 收敛，启动时异步预热。自动路由只写精确模型桶，会话级 fallback 只由人工绑定创建。

## Considered Options

- 只做无状态确定性 hash：实现最轻、跨 core 一致，但没有首次成功语义、无法人工绑定，也不能在故障接管后换绑；不满足产品目标。
- 每 core 本地缓存（gpt-load 形态）：请求路径完全无控制面依赖，但 N 个副本下冷对话的亲和命中率约为 `1/N`，且人工操作无法跨实例生效。
- 共享 Redis：能实现跨实例 pin，但引入新基础设施、网络边界与运维面；控制面已经有 PostgreSQL 和内部协议，可复用现有边界。
- 把绑定内嵌进配置快照：自动绑定每次变化都会推高 revision，且绑定数量无界、快照上限 8 MiB；不可行。

## Consequences

- 新增亲和相关表、四个内部端点、配置字段与 `usage_events` 可空列；数据库仍是唯一权威源，但只在缓存缺失时进入请求路径。
- core 缓存必须精确失效：人工变更用 epoch + 失效推送 + observe correction 收敛；自动绑定不推进配置 revision。
- 冷启动预热不阻塞 readiness；控制面在启动时不可用则缓存为空，请求按 fresh 排序继续。
- 不引入账号池、健康评分、Redis、磁盘缓存或通用 `session_id` 兜底；后续 [ADR 0031](./0031-omp-session-header-affinity.md) 增加了 OMP `X-Session-Id` 的最后回退。亲和不改变候选资格、权限与计费；人工 fallback 与 `manual_seed` 硬约束只尝试一次，其余场景保持原重试预算。
