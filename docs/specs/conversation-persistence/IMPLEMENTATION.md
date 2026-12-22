# 持久化会话 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 已实现核心链路（迁移、摄入增量计数、报告端点、列表/详情 API、`live.sessions`、Web 持久会话区块与 OMP 详情、可选 OMP 插件与 marketplace 清单）；真实 PostgreSQL 集成与实机 OMP 安装待验证
- Lifecycle: active
- Catalog note: 取代 `realtime-dashboard` 与 `navigation-ia` 中「会话只在内存、只来自工作集」的相关条款；工作集实时视图保留为「实时」范围

## Implementation Coverage

- Requirement coverage: 全部 REQ-CONV-* 有代码实现；VER-CONV-001/002/004/005/009/012 的真实 PostgreSQL 集成与 OMP 实机验证待完成。
- Verification commands:
  - `cd server && go build ./... && go test ./internal/live ./internal/httpapi ./internal/retention ./internal/config ./internal/store`
  - `cd web && bun run lint && bun run typecheck && bun run test && bun run build`
  - `cd extensions/omp-session-reporter && bun test`
- Rollout facts: 迁移 `00059_conversations.sql`；System API Key scope `conversations:write`；配置项 `CONVERSATION_RETENTION_DAYS`（默认 30）、`CONVERSATION_IDLE_AFTER_MINUTES`（默认 5）、`CONVERSATION_END_AFTER_MINUTES`（默认 30）；插件包 `extensions/omp-session-reporter` 与 `.omp-plugin/marketplace.json`。

| 需求 | 状态 | 实现与证据 |
| --- | --- | --- |
| REQ-CONV-001 | 已实现（待验证） | `server/migrations/00059_conversations.sql` 建 `conversations`（唯一键 `(downstream_key_id, session_key)`）与 `conversation_reports`；`server/internal/store/conversations.go` 读写；无正文列 |
| REQ-CONV-002 | 已实现（待验证） | `usage_ingest.go` 在摄入事务内调用 `upsertConversationsTx`，仅对 `result.Inserted` 增量累加；重复事件由 `usage_events` 的 `event_id` 去重跳过 |
| REQ-CONV-003 | 已实现 | `server/internal/httpapi/conversations.go` 的 `reportConversation`：Bearer + `conversations:write`、64 KiB 上限、120 次/分钟限流、内容字段拒绝、最新快照覆盖 |
| REQ-CONV-004 | 已实现（待验证） | `conversation_reports` 暂存；`SaveConversationReport` 按 `omp_session_id::text = session_key` 合并全部匹配行；`upsertConversationsTx` 对后到的用量行调用 `mergeConversationReportsTx(..., true)` 合并先到报告；报告不创建会话行；列表与详情 API 返回 `metadata_linkage`，同键暂存报告未命中时 UI 显示「元数据未关联」，显式键不同源时显示「无 OMP 元数据」 |
| REQ-CONV-005 | 已实现（待验证） | `AdvanceConversationStatuses` 在 `retention.prune` 与独立状态 tick（≤1 分钟）中推进 active/idle/ended；无插件只产生 active/idle/unknown 推断，详情标 `status_inferred` |
| REQ-CONV-006 | 已实现 | `GET /api/conversations` 支持 range/status/source/model/q/sort/cursor/limit；`live.sessions` 复用工作集同 tick 亲和快照，工作集外键回退有界查询，不可用为 `null` |
| REQ-CONV-007 | 已实现 | `GET /api/conversations/{downstream_key_id}/{session_key}`；详情页复用亲和记录接口；`web/src/features/live/conversation-detail.tsx` 新增 OMP 区块 |
| REQ-CONV-008 | 已实现 | `live.sessions` 话题加入 `topics.go` 与 `payloads_sessions.go`，复用 Live channel 的快照/增量/不可用语义；`live.conversations` 不变 |
| REQ-CONV-009 | 已实现（待验证） | `extensions/omp-session-reporter`（`package.json#omp.extensions`、托管定时器、有界队列与退避、shutdown best-effort）与 `.omp-plugin/marketplace.json`；设置优先，未配置时回退 `TOKENNE_URL`/`TOKENNE_SYSTEM_API_KEY` |
| REQ-CONV-010 | 已实现 | `src/reporter.ts` 字段白名单与隐私开关（`enabled` 总开关默认开、`report_title` 默认关、`report_cwd` 默认基名、扩展 metadata 仅 `context_used`/`context_window`），仅元数据 |
| REQ-CONV-011 | 已实现 | `system_api_keys.go` 加入 `conversations:write`；`systemAPIKeyPath` 豁免报告端点同源校验；读接口仅管理员会话；限流/体积上限已实现 |
| REQ-CONV-012 | 已实现（待验证） | `retention.go` 在 `retention.prune` 计划任务中调用 `PruneConversations`，默认 30 天；计数存于 `conversations` 列，独立于 `usage_events` 保留期 |
| REQ-CONV-013 | 已实现 | Spec 取代标注与 ADR 0055 已落地；无插件部署只产生 `source=gateway` 行；旧 URL/亲和/工作集话题未改 |

## Coverage / rollout summary

- 后端：新增迁移、存储层、报告/列表/详情接口、scope 与限流、`live.sessions` 话题、独立状态 tick 与 `retention.prune` 保留期清理。
- Web：会话页新增持久会话区块（`live.sessions`），详情页新增 OMP 元数据区块；卡片显示 OMP 标记、标题与推断/实测状态。
- 插件：`token-ne-omp-session-reporter` 通过 OMP 插件设置或 `TOKENNE_URL`/`TOKENNE_SYSTEM_API_KEY` 配置；主会话上报，subagent 跳过。
- 未在真实 PostgreSQL 上执行迁移与 SQL 集成测试；隔离 OMP 环境已验证 marketplace 安装与插件配置，真实 OMP 会话端到端验证仍待执行。
- 当前发布以仓库 marketplace 为准，隔离环境已验证 marketplace 安装；本地 `omp plugin link` 仅为开发路径，不作为发布门禁。

## Remaining Gaps

- 真实 PostgreSQL 迁移与 `conversations`/`conversation_reports` SQL 集成测试（CI 或部署环境）。
- 真实 OMP 会话端到端验证：handler 触发、心跳、`session_shutdown` 合并与状态流转。
- 本地 `omp plugin link` 开发路径的实机验证（不阻塞 marketplace 发布）。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
- `../../../extensions/omp-session-reporter/README.md`
- `../../../extensions/omp-session-reporter/AGENTS.md`
