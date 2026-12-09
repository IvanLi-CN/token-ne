# 会话亲和 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；内部接口与存储以 `./contracts/affinity.md` 为准。这里记录实现覆盖、验证命令与 rollout 事实。

## Current Status

- Implementation: 15 / 18 已实现，3 项部分实现（REQ-AFF-014、REQ-AFF-016、REQ-AFF-017；见 Implementation Coverage 与 Remaining Gaps）
- Lifecycle: active
- Catalog note: 绑定表、内部协议、core LRU 缓存、失效推送、功能开关与 Live 抽屉均已落地；部署后的多 core 收敛仍需环境验证；每模型 chip、切换瞬态、上游亲和统计、会话详情 URL 与 scoped 调用记录均已随实时主题落地。

## Implementation Coverage

| 需求 | 状态 | 实现与证据 |
| --- | --- | --- |
| REQ-AFF-001 | 已实现 | core 依次读取根/`metadata` 的 prompt/sticky 别名与请求头；显式键缺失时回退 OMP 的 `x-session-id`；trim、空值、256 截断；仅 chat/responses 启用亲和。 |
| REQ-AFF-002 | 已实现 | `epochs`/`fallbacks`/`bindings`/`observations` 四表与 resolve 顺序；自动写入只建精确桶，fallback 只由人工写入。 |
| REQ-AFF-003 | 已实现 | 终态成功才 observe；`(epoch, generation)` CAS、first-success-wins、fault/temporary/tier_preference 成功换绑、`last_resort` 临时绑定与 manual_seed 保护；精确绑定保存 `last_input_tokens` 与最多 4 个 Recent upstream。 |
| REQ-AFF-004 | 已实现 | 绑定/清除/reset 单事务、推进 epoch、写审计；人工目标不可路由时 core 直接 503。 |
| REQ-AFF-005 | 已实现 | 候选先按兜底分组，再按 `Recent upstream`、主力/普通档位、SHA-256 16 字节 `Affinity rank`、稳定 ID；精确桶优先，人工目标为硬约束；文本预算 3，存在兜底候选时 4；档位阈值只决定自动精确桶是否让位。 |
| REQ-AFF-006 | 已实现 | 自动精确桶不可路由或为 `last_resort` 且满足兜底阈值时 fault failover；`standard` 满足普通阈值时以 `tier_preference` 升主力；目标可用但尝试失败记 temporary，切换后的上游完整成功时按 Failover rebinding 改写；上游故障（不含客户端错误）写入 core 本地 30s **Candidate fault**，窗口内该候选排到最后、档位偏好不提升故障候选，故障绑定触发 fault failover；manual/manual_seed 不切换。 |
| REQ-AFF-007 | 已实现 | 10,000 个会话-模型条目/16 MiB 有界 LRU；自动条目先淘汰、pinned 最后；命中 touch、字节预算、60s 负缓存、配置 epoch 清空。 |
| REQ-AFF-008 | 已实现 | resolve 500ms 超时、4,096 条/4 MiB 有界 observe 队列、异步 worker、correction 回写与控制面不可达降级。 |
| REQ-AFF-009 | 已实现 | 启动/首次请求预热、10 页/5s/2s 预算、失败指数退避与恢复后重试、预热期间 epoch 变化中止。 |
| REQ-AFF-010 | 已实现 | 人工操作推进 `affinity_manual_epoch`；控制面只向正在服务且声明能力的 core 推送 invalidate，2s 超时、3 次尝试（2 次重试）与失败计数；core 处理 epoch/定向失效。 |
| REQ-AFF-011 | 已实现 | resolve 失败 fresh 继续；observe 队列满/字节超限丢弃计数，传输失败/超时单独计数；`manual_unknown`、resolve 错误、observe 拒绝与缓存指标已暴露。 |
| REQ-AFF-012 | 已实现 | 每日分轮清理 30 天 `automatic` 精确桶与 7 天 observe 幂等账本；fallback/manual_seed 不自动清理；上游删除自动桶可级联、人工引用返回 409。 |
| REQ-AFF-013 | 已实现 | `routing.conversation_affinity` 默认启用；core `/meta` 声明能力；快照下发 feature、manual epoch 与 `affinity_preferences`；关闭时保留数据。 |
| REQ-AFF-014 | 部分实现 | `usage_events` 现有四列、摄入校验、请求详情与 Live 记录展示；`affinity_previous_upstream_id` 未落地，切换旧目标暂不可观测。 |
| REQ-AFF-015 | 已实现 | Live 会话卡片入口、抽屉与可深链详情页（`/live/conversations/:downstream_key_id/:prompt_cache_key`）；展示有效目标与切换、纪元、fallback 来源/更新时间、精确桶/来源/generation/last_used；绑定、清除、reset 在深链上同样可用并二次确认，功能关闭时只读；scoped 调用记录首屏 50、游标更早，实时尾部本地匹配。整卡导航与“复制会话键”菜单项已随实时主题落地。 |
| REQ-AFF-016 | 部分实现 | 内部端点复用控制面 Token/协议头；审计与日志不含正文；详情页已加文档级 `no-referrer`，管理 API 路径段沿用同一归一化。响应头形式的 `Referrer-Policy` 与访问日志脱敏仍未完成（审计字段已落地：操作者、脱敏亲和键散列、目标上游与旧/新 epoch 均已写入）。 |
| REQ-AFF-017 | 部分实现 | 5 分钟工作集亲和快照在 `internal/live` 每 tick 生成，按精确桶→fallback→待分配解析每模型有效目标，并用最近终态尝试推导 `temporary_failover`/`fault_failover`/`tier_preference`；`live.conversations[].affinity[]`、`live.upstreams.{affinity_conversations,affinity_models}` 与共享 `captured_at` 已下发，会话卡片渲染每模型 chip 与每模型一行 tooltip，上游卡片显示亲和对话数/模型。未完成：`fault_failover` 的 `from`（契约要求取 `affinity_previous_upstream_id`；列、摄入校验、用量读取投影、`RequestSummary`/`LiveEvent` 字段与前端渲染整条链路都未落地）。 |
| REQ-AFF-018 | 已实现 | 两个全局阈值（默认 100k/50k）通过数据面设置与增量快照下发；按精确桶 `last_input_tokens` 判定，缺失时回退旧行为；`standard → primary` 使用 `tier_preference`；manual/blocked/disabled/fresh 不受影响；**Candidate fault** 窗口内的候选不被提升，故障绑定覆盖阈值，完整成功或过期后恢复。 |

- Requirement coverage: 15 / 18 已实现；3 部分实现（REQ-AFF-014、REQ-AFF-016、REQ-AFF-017）；0 未实现；0 阻塞。
- Verification commands:
  - `cd core && cargo test`
  - `cd core && cargo test key_aliases_prefer_body_then_headers_and_bound_at_256`
  - `cd core && cargo test request_registers_with_omp_session_header`
  - `cd server && go test ./...`
  - `cd server && TEST_DATABASE_URL=... go test -p 1 ./...`
  - `cd web && bun run test && bun run build && bun run lint`
- Rollout facts:
  - 新增迁移 `00030_conversation_affinity.sql` 与 `00049_affinity_last_input_tokens.sql`：epochs/fallbacks/bindings/observations 四张亲和表、`usage_events` 亲和列与精确桶 `last_input_tokens`。
  - 配置快照新增 `features.conversation_affinity`、`affinity_manual_epoch` 与可选 `affinity_preferences`，不改变 `config_schema_version`。
  - core `/meta` 新增 `conversation_affinity`；未声明的实例收到 `false`。
  - 内部协议新增 resolve/observe/snapshot/invalidate 四个端点；管理 API 为 `/api/affinity-bindings/...`。

## Remaining Gaps

- 真实多 core 环境下的推送失败、网络分区和缓存收敛窗口仍需部署验证；自动化测试覆盖客户端协议与存储语义，未模拟跨主机网络断开。
- LRU 的 `16 MiB` 预算是按 key 与绑定字符串估算，不包含 HashMap 容器本身开销；预算边界以实测为准。
- 观测队列 worker 顺序发送；控制面高延迟时依赖队列/字节上限丢弃，不提供批处理或优先级。
- 原始 key 出现在管理 API 路径、内部协议、Live 列表/记录载荷与详情 URL；详情页只有文档级 `no-referrer`，响应头级策略与访问日志脱敏仍待服务端补齐；绑定审计已使用散列 `target_id`，不记录原始 key。
- `(downstream_key_id, prompt_cache_key, occurred_at DESC, event_id DESC)` 索引（`00046`）与 `/api/affinity-bindings/.../requests` 子资源已实现；无注册表、无需迁移回填。
- `affinity_previous_upstream_id` 尚未写入捕获与摄入校验，`usage-batch` schema、`openapi.yaml`、`docs/api.md` 与 `docs/protocol.md` 需同步。
- 在途活跃快照尚未携带亲和字段：`affinity_upstream_id`/`affinity_previous_upstream_id` 是首次尝试与前次绑定事实，`affinity_source` 必须是当前值（首次尝试失败后变为 `temporary_failover`），否则切换态在终态前不可见。需要 core 活跃登记表与 `/internal/v1/live` 同步扩展。
- `fault_failover` 的切换 `from` 依赖 `usage_events.affinity_previous_upstream_id`（契约已定，列、捕获、摄入校验、用量读取投影与在途快照字段均未落地），当前该侧为 `null`，前端以“绑定失效 → new”呈现，不回推已被覆盖的绑定行。

## Related Changes

- `docs/protocol.md`、`docs/api.md`、`openapi.yaml`、`docs/schemas/config.schema.json` 与 `docs/schemas/usage-batch.schema.json` 已同步既有亲和字段、`affinity_preferences`、`tier_preference` 与管理接口；`affinity_previous_upstream_id` 尚未同步，见 Remaining Gaps。

## References

- `./SPEC.md`
- `./contracts/affinity.md`
- `./HISTORY.md`
