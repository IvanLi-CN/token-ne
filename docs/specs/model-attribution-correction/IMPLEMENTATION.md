# 模型归属更正实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 已实现迁移、存储、HTTP API、请求页批量选择/预览/应用、更正记录与撤销、异步费用重算进度、计划任务列表/详情和 demo 路由；本地 Go/Web/OpenAPI 检查通过，PostgreSQL 集成测试由 CI 的 `server` job 覆盖。
- Lifecycle: active
- Catalog note: 历史用量记录的系统模型归属更正、单表 JSONB 审计与整批撤销。

## Implementation Coverage

| Requirement | Implementation | Tests |
| --- | --- | --- |
| `REQ-MAC-001` | `server/internal/store/model_attribution.go` 的 `ApplyModelAttributionCorrection`，同步改写归属并创建 correction-origin 重算批次；`server/internal/httpapi/model_attribution.go` 的 apply 路由 | `model_attribution_integration_test.go`、`model_attribution_test.go` |
| `REQ-MAC-002` | `server/migrations/00034_model_attribution_corrections.sql` 与 `00035_correction_recalc_batch.sql`；单表 `items` JSONB，无 `usage_events` 外键，批次保存 `recalc_batch_id` | `migrations/migrations_test.go`、`model_attribution_integration_test.go` |
| `REQ-MAC-003` | `UndoModelAttributionCorrection`，恢复归属并创建新的 correction-origin 重算批次；HTTP undo 路由 | `model_attribution_integration_test.go`、`model_attribution_test.go` |
| `REQ-MAC-004` | `server/internal/store/usage_query.go` 的 model breakdown 改为 `coalesce(resolved_model, requested_model)`；请求页展示 `resolved_model` | `usage_query_integration_test.go`、`web/src/pages/requests/index.test.tsx` |
| `REQ-MAC-005` | `PreviewModelAttributionCorrection` 与 preview 路由 | `model_attribution_test.go`、请求页测试 |
| `REQ-MAC-006` | `ModelAttributionCorrections`、`ModelAttributionCorrection` 与 list/detail 路由 | `model_attribution_integration_test.go`、HTTP 测试 |
| `REQ-MAC-007` | `web/src/pages/requests/index.tsx`、`correction-dialog.tsx`、`correction-history.tsx`、`data-table.tsx` | `web/src/pages/requests/index.test.tsx` |
| `REQ-MAC-008` | `auditFor` 与 store 内 `writeAudit`；每批一条摘要 | `model_attribution_integration_test.go` |
| `REQ-MAC-009` | apply/undo 单事务、事件行锁、批次行锁 | `model_attribution_integration_test.go` |
| `REQ-MAC-010` | 迁移只新增更正表/批次链接；不新增 `usage_events` 列；core 不变 | `migrations/migrations_test.go`、CI `server` job |
| `REQ-MAC-011` | `recalc-progress.tsx`、更正对话框进度视图、`system/tasks` 中的费用重算任务/执行记录与 `system/tasks/recalc/:batch_id` 详情 | `web/src/pages/requests/index.test.tsx`、`web/src/features/tasks/tasks.test.tsx`、demo 浏览器验证 |

## Change Surface

| Surface | Change |
|---|---|
| `usage_events` | 选中网关事件原地改写 `resolved_model`；`cost_usd` / `price_revision_id` 由异步重算批次更新；不新增列 |
| New table | `usage_model_attribution_corrections`，每批一行，`items` 为 JSONB 数组 |
| API | apply、preview、list、detail、undo；apply/undo 返回 `recalc_batch_id` |
| Web | 请求页行选择/跨页已选、更正对话框及重算进度、更正记录与撤销、详情展示 `resolved_model`；计划任务页重算列表与详情 |
| Statistics | `group_by=model` 使用 `coalesce(resolved_model, requested_model)` |
| Audit | 每批一条 `audit_events` 摘要；更正批次永久保留 |
| Core / internal API | 不变 |
| Demo | `web/src/demo/mock` 提供更正预览、应用、列表、详情、撤销和重算批次路由 |

## Verification Commands

- `cd server && go test ./...`
- `cd server && /Users/ivan/go/bin/golangci-lint run ./...`
- `cd web && bun run typecheck && bun run lint && bun run test && bun run build`
- `bunx --bun @redocly/cli@latest lint openapi.yaml`
- PostgreSQL 集成测试由 CI 的 `server` job 使用 `postgres:19.0-alpine` 和 `TEST_DATABASE_URL` 执行；本机没有数据库服务端时，相关用例自动 skip。

## Remaining Gaps

- 逐事件反查更正批次不在本期范围；需要时再加 GIN 索引或派生 items 表。
- 按筛选条件“全部更正”不在本期范围；需要独立预览契约和批量提交。
- 撤销的撤销与 redo 不在本期范围。
- 本机未启动 PostgreSQL，`model_attribution_integration_test.go` 的数据库路径由 CI 验证。

## Related Changes

- `docs/api.md`：新增模型归属更正 API 与 breakdown 回退说明。
- `openapi.yaml`：新增更正路径、请求/响应 schema。
- `docs/specs/usage-analytics/SPEC.md` 与 `IMPLEMENTATION.md`：模型排名按有效模型分组。
- `GLOSSARY.md`、`docs/specs/model-upstream-management/SPEC.md`、`docs/specs/price-timeline/SPEC.md`：沿用主题契约。

## References

- `./SPEC.md`
- `./HISTORY.md`
- `../../adr/0035-audited-model-attribution-correction.md`
