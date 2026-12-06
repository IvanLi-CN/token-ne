# 请求详情与上游错误观测 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: `REQ-RD-001`、`REQ-RD-003`、`REQ-RD-006`、`REQ-RD-007`、`REQ-RD-008`、`REQ-RD-009` 已实现；`REQ-RD-002` 的改写路径分支随之完成；`REQ-RD-004` 的失败链改写待 `REQ-RD-010`；`REQ-RD-005` 部分实现（路由决策抽屉仍用 `?model=`）；`REQ-RD-010`…`REQ-RD-012` 未实现
- Lifecycle: active
- Catalog note: 历史行不回填；上游错误字段已存在，`rewritten_code` 与 `reasoning_effort` 需等对应迁移落地

## Implementation Coverage

- Requirement coverage:
  - `REQ-RD-001`、`REQ-RD-004`、`REQ-RD-005`：`web/src/pages/requests/index.tsx`、`web/src/features/requests/detail-drawer.tsx`、`web/src/features/requests/api.ts`、`web/src/features/requests/presentation.tsx`、`web/src/features/live/panels-records.tsx`、`web/src/demo/entry.tsx`、`web/src/demo/mock/usage.ts`；测试在 `web/src/pages/requests/index.test.tsx`、`web/src/features/requests/detail-drawer.test.tsx`、`web/src/pages/overview/observability.test.tsx`、`web/src/demo/entry.test.tsx`。
  - `REQ-RD-002`：`core/src/proxy/sse.rs`、`core/src/proxy/commit/{observation,gate,body,converted}.rs`、`core/src/proxy/retry/prepare.rs`、`core/src/proxy/usage.rs`；测试在 `core/src/proxy/sse.rs`、`core/src/proxy/commit/tests.rs`、`core/tests/usage.rs`。
  - `REQ-RD-003`、`REQ-RD-006`：`server/migrations/00033_usage_upstream_error.sql`、`server/internal/usage/event.go`、`server/internal/store/usage_ingest.go`、`server/internal/store/usage_query.go`、`openapi.yaml`、`docs/api.md`；测试在 `server/internal/usage/event_test.go`、`server/internal/store/usage_query_integration_test.go`。
  - `REQ-RD-008`、`REQ-RD-009`：`core/src/proxy/{retry.rs,retry/deliver.rs,attempt.rs,usage.rs,commit/observation.rs,retry/setup.rs}`、`core/tests/forwarding/pipeline.rs`、`core/tests/usage.rs`、`server/migrations/00036_usage_rewritten_code.sql`、`server/internal/{usage/event.go,store/usage_ingest.go,store/usage_query.go}`、`openapi.yaml`、`docs/{api,protocol}.md`、`docs/{fixtures/usage-batch.v1.json,schemas/usage-batch.schema.json}`。
  - `REQ-RD-010`…`REQ-RD-012`：尚未实现；涉及 `core/src/proxy/retry.rs`、`core/src/proxy/retry/deliver.rs`、`core/src/proxy/body.rs`、`core/src/server.rs`、`core/src/proxy/conversion/request_to_chat.rs`、`server/migrations/00036_*.sql`、`server/internal/usage/event.go`、`server/internal/store/usage_ingest.go`、`server/internal/store/usage_query.go`、`openapi.yaml`、`docs/api.md`、`docs/errors.md`、`docs/protocol.md`、`docs/schemas/usage-batch.schema.json`、`web/src/features/requests/api.ts`、`web/src/features/requests/detail-drawer.tsx`、`web/src/features/live/panels-records.tsx`。
  - `REQ-RD-007`：`web/src/pages/requests/index.tsx`、`web/src/components/data-table.tsx`、`server/internal/httpapi/usage_routes.go`、`server/internal/httpapi/validation.go`、`openapi.yaml`、`docs/api.md`；测试在 `web/src/pages/requests/index.test.tsx`、`web/src/components/data-table.test.tsx`、`server/internal/httpapi/validation_test.go`、`server/internal/httpapi/contract_test.go`。
- Verification commands: `cd core && cargo test && make -C .. lint-core`；`cd server && go test ./... && go vet ./...`；`cd web && bun run typecheck && bun run lint && bun run test && bun run build`；`cd web && bun run test:e2e`（Playwright 配置与 e2e 用例随 `REQ-RD-010` 一并补充）。
- Rollout facts: 先部署 API 与迁移 `00033`，再部署 Core；旧 Core 的事件保持新字段为 `null`。v1 摄入忽略未知字段，因此新 Core 先于 API 不会导致摄入失败。

## Coverage / rollout summary

- `REQ-RD-001`、`REQ-RD-003`、`REQ-RD-006`…`REQ-RD-009` 已实现；`REQ-RD-004`、`REQ-RD-005` 部分实现；`REQ-RD-010`…`REQ-RD-012` 待实现。迁移只增加可空列，不回溯历史行。
- 下游错误契约未改变；上游字段只进入管理面请求详情。

## Remaining Gaps

- `REQ-RD-004`：抽屉仍为并列的网关/上游分区且固定 640px，失败链待 `REQ-RD-010`。
- `REQ-RD-005`：路由决策抽屉仍有 `/requests?model=` 链接（`web/src/features/live/panels-signals.tsx`），应改为 `?request=<request_id>`；`REQ-RD-008` 的 `status_rewritten_from` 需覆盖 401/403 等本地合成状态。
- 五段式布局、失败因果链与 Live 抽屉合并尚未实现（`REQ-RD-010`、`REQ-RD-011`）。
- 思考等级（`reasoning_effort`）的采集、持久化与展示尚未实现（`REQ-RD-012`）。
- 真实上游 SSE error 的端到端验证与生产部署尚未执行。
- 历史请求 `01a23f92-71ae-73c5-8f59-9b15af975b59` 不会回填上游字段，仍显示 `—`。
- Spec 结构检查已通过 topic-spec 的 `spec_contract_check.ts`。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
