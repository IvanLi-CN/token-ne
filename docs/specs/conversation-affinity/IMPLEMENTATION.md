# 会话亲和 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；内部接口与存储以 `./contracts/affinity.md` 为准。这里记录实现覆盖、验证命令与 rollout 事实。

## Current Status

- Implementation: 基础亲和链路已实现；Live 可见性扩展待实现
- Lifecycle: active
- Catalog note: 绑定表、内部协议、core LRU 缓存、失效推送、功能开关与 Live 抽屉均已落地；部署后的多 core 收敛仍需环境验证；每模型 chip、切换瞬态、详情页 URL 与上游亲和统计已纳入需求，尚未实现。

## Implementation Coverage

| 需求 | 状态 | 实现与证据 |
| --- | --- | --- |
| REQ-AFF-001 | 已实现 | core 依次读取根/`metadata` 的 prompt/sticky 别名与请求头；显式键缺失时回退 OMP 的 `x-session-id`；trim、空值、256 截断；仅 chat/responses 启用亲和。 |
| REQ-AFF-002 | 已实现 | `epochs`/`fallbacks`/`bindings`/`observations` 四表与 resolve 顺序；自动写入只建精确桶，fallback 只由人工写入。 |
| REQ-AFF-003 | 已实现 | 终态成功才 observe；`(epoch, generation)` CAS、first-success-wins、fault 替换与 manual_seed 保护。 |
| REQ-AFF-004 | 已实现 | 绑定/清除/reset 单事务、推进 epoch、写审计；人工目标不可路由时 core 直接 503。 |
| REQ-AFF-005 | 已实现 | SHA-256 16 字节 `Affinity rank`；精确桶优先，剩余候选按 rank，人工目标为硬约束。 |
| REQ-AFF-006 | 已实现 | 自动精确桶不可路由时 fault failover；目标可用但尝试失败记 temporary；manual/manual_seed 不切换。 |
| REQ-AFF-007 | 已实现 | 10,000 个会话-模型条目/16 MiB 有界 LRU；自动条目先淘汰、pinned 最后；命中 touch、字节预算、60s 负缓存、配置 epoch 清空。 |
| REQ-AFF-008 | 已实现 | resolve 500ms 超时、4,096 条/4 MiB 有界 observe 队列、异步 worker、correction 回写与控制面不可达降级。 |
| REQ-AFF-009 | 已实现 | 启动/首次请求预热、10 页/5s/2s 预算、失败指数退避与恢复后重试、预热期间 epoch 变化中止。 |
| REQ-AFF-010 | 已实现 | 人工操作推进 `affinity_manual_epoch`；控制面只向正在服务且声明能力的 core 推送 invalidate，2s 超时、3 次尝试（2 次重试）与失败计数；core 处理 epoch/定向失效。 |
| REQ-AFF-011 | 已实现 | resolve 失败 fresh 继续；observe 队列满/字节超限丢弃计数，传输失败/超时单独计数；`manual_unknown`、resolve 错误、observe 拒绝与缓存指标已暴露。 |
| REQ-AFF-012 | 已实现 | 每日分轮清理 30 天 `automatic` 精确桶与 7 天 observe 幂等账本；fallback/manual_seed 不自动清理；上游删除自动桶可级联、人工引用返回 409。 |
| REQ-AFF-013 | 已实现 | `routing.conversation_affinity` 默认启用；core `/meta` 声明能力；快照下发 feature 与 manual epoch；关闭时保留数据。 |
| REQ-AFF-014 | 部分实现 | `usage_events` 现有四列、摄入校验、请求详情与 Live 记录展示；`affinity_previous_upstream_id` 未落地，切换旧目标暂不可观测。 |
| REQ-AFF-015 | 部分实现 | 现有 Live 会话卡片入口与抽屉；展示 fallback 来源/更新时间、精确桶/来源/generation/last_used；绑定、清除、reset 均二次确认，功能关闭时只读。详情页、URL 深链与调用记录区域待实现。 |
| REQ-AFF-016 | 部分实现 | 内部端点复用控制面 Token/协议头；审计与日志不含正文。详情 URL 携带原始 key 与 `Referrer-Policy` 尚未落地，访问日志脱敏需复核。 |
| REQ-AFF-017 | 未实现 | 计划在 5 分钟工作集快照中下发每模型有效目标与切换态，新增会话卡片多 chip、tooltip、上游亲和计数/模型目标与虚拟列表。 |

- Requirement coverage: 13 / 17 已实现；3 部分实现（REQ-AFF-014、REQ-AFF-015、REQ-AFF-016）；1 未实现（REQ-AFF-017）；0 阻塞。
- Verification commands:
  - `cd core && cargo test`
  - `cd core && cargo test key_aliases_prefer_body_then_headers_and_bound_at_256`
  - `cd core && cargo test request_registers_with_omp_session_header`
  - `cd server && go test ./...`
  - `cd server && TEST_DATABASE_URL=... go test -p 1 ./...`
  - `cd web && bun run test && bun run build && bun run lint`
- Rollout facts:
  - 新增迁移 `00030_conversation_affinity.sql`：epochs/fallbacks/bindings/observations 四张亲和表与 `usage_events` 四个可空列。
  - 配置快照新增 `features.conversation_affinity` 与 `affinity_manual_epoch`，不改变 `config_schema_version`。
  - core `/meta` 新增 `conversation_affinity`；未声明的实例收到 `false`。
  - 内部协议新增 resolve/observe/snapshot/invalidate 四个端点；管理 API 为 `/api/affinity-bindings/...`。

## Remaining Gaps

- 真实多 core 环境下的推送失败、网络分区和缓存收敛窗口仍需部署验证；自动化测试覆盖客户端协议与存储语义，未模拟跨主机网络断开。
- LRU 的 `16 MiB` 预算是按 key 与绑定字符串估算，不包含 HashMap 容器本身开销；预算边界以实测为准。
- 观测队列 worker 顺序发送；控制面高延迟时依赖队列/字节上限丢弃，不提供批处理或优先级。
- Live 会话详情当前是本地状态抽屉，尚未迁移为含原始 key 的 URL 页面；原始 key 出现在管理 API 路径、内部协议、Live 列表/记录载荷与详情 URL；访问日志与审计需要脱敏。
- `(downstream_key_id, prompt_cache_key, occurred_at DESC, event_id DESC)` 索引与 `/api/affinity-bindings/.../requests` 子资源尚未实现；无注册表、无需迁移回填。
- `GET /api/affinity-bindings/{downstream_key_id}/{encodedPromptCacheKey}` 对无 epoch 行仍返回 `404`、对超过 256 字符的路径值仍返回 `422`；按契约应分别返回 `epoch=0` 空快照与同一归一化后的查找。现有 `affinity_test.go` 断言旧行为，需随 URL 深链实现更新。
- 现有服务端、OpenAPI 与 Web 仍返回/展示 `prompt_cache_key_fingerprint`（`server/internal/httpapi/affinity.go`、`openapi.yaml`、`web/src/lib/api.ts`、`web/src/features/live/conversation-affinity-parts.tsx`），需随契约移除。
- `affinity_previous_upstream_id` 尚未写入捕获与摄入校验，`usage-batch` schema、`openapi.yaml`、`docs/api.md` 与 `docs/protocol.md` 需同步。
- 在途活跃快照尚未携带亲和字段：`affinity_upstream_id`/`affinity_previous_upstream_id` 是首次尝试与前次绑定事实，`affinity_source` 必须是当前值（首次尝试失败后变为 `temporary_failover`），否则切换态在终态前不可见。需要 core 活跃登记表与 `/internal/v1/live` 同步扩展。
- `live.upstream-detail` 的对话/模型列表与批量指标尚未实现；上游卡片 `affinity_targets` 尚未实现。

- 每模型 chip、切换瞬态与上游亲和计数尚未实现；会话列表已窗口化，模型/记录长列表仍需虚拟化。

## Related Changes

- `docs/protocol.md`、`docs/api.md`、`openapi.yaml` 与 `docs/schemas/usage-batch.schema.json` 已同步既有亲和字段与管理接口；`affinity_previous_upstream_id`、`/requests` 子资源与 4.1 移除 `prompt_cache_key_fingerprint` 尚未同步，见 Remaining Gaps。

## References

- `./SPEC.md`
- `./contracts/affinity.md`
- `./HISTORY.md`
