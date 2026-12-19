# 请求详情与上游错误观测 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: `REQ-RD-001`…`REQ-RD-012` 已实现；布局契约由 Playwright 在 1440×900、1000×900、390×844 下验证（`web/e2e/request-detail-layout.spec.ts`）
- Lifecycle: active
- Catalog note: 历史行不回填；`rewritten_code` 与 `reasoning_effort` 随迁移 `00043`/`00044` 落地

## Implementation Coverage

- Requirement coverage:
  - `REQ-RD-001`、`REQ-RD-004`、`REQ-RD-005`：`web/src/pages/requests/index.tsx`、`web/src/features/requests/detail-drawer.tsx`、`web/src/features/requests/api.ts`、`web/src/features/requests/presentation.tsx`、`web/src/features/live/panels-records.tsx`、`web/src/demo/entry.tsx`、`web/src/demo/mock/usage.ts`；测试在 `web/src/pages/requests/index.test.tsx`、`web/src/features/requests/detail-drawer.test.tsx`、`web/src/pages/overview/observability.test.tsx`、`web/src/demo/entry.test.tsx`。
  - `REQ-RD-002`：`core/src/proxy/sse.rs`、`core/src/proxy/commit/{observation,gate,body,converted}.rs`、`core/src/proxy/retry/prepare.rs`、`core/src/proxy/usage.rs`；测试在 `core/src/proxy/sse.rs`、`core/src/proxy/commit/tests.rs`、`core/tests/usage.rs`。
  - `REQ-RD-003`、`REQ-RD-006`：`server/migrations/00033_usage_upstream_error.sql`、`server/internal/usage/event.go`、`server/internal/store/usage_ingest.go`、`server/internal/store/usage_query.go`、`openapi.yaml`、`docs/api.md`；测试在 `server/internal/usage/event_test.go`、`server/internal/store/usage_query_integration_test.go`。
  - `REQ-RD-008`、`REQ-RD-009`：`core/src/proxy/{retry.rs,retry/deliver.rs,attempt.rs,usage.rs,commit/observation.rs,retry/setup.rs}`、`core/tests/forwarding/pipeline.rs`、`core/tests/usage.rs`、`server/migrations/00043_usage_rewritten_code.sql`、`server/internal/{usage/event.go,store/usage_ingest.go,store/usage_query.go}`、`openapi.yaml`、`docs/{api,protocol}.md`、`docs/{fixtures/usage-batch.v1.json,schemas/usage-batch.schema.json}`。
  - `REQ-RD-010`…`REQ-RD-012`：`web/src/features/requests/detail-drawer.tsx`（「输出速度」复用 `web/src/features/records/output-speed.tsx` 的 `OutputSpeed`，分母为 `duration_ms - ttft_ms`）、`web/src/styles/request-detail.css`、`web/src/demo/mock/{fixtures,usage}.ts`、`web/src/features/live/panels-records.tsx`、`web/src/features/live/panels-signals.tsx`、`web/e2e/request-detail-layout.spec.ts`、`core/src/proxy/body.rs`、`core/src/server.rs`、`core/src/proxy/usage.rs`、`server/migrations/00044_usage_reasoning_effort.sql`、`server/internal/{usage/event.go,store/usage_ingest.go,store/usage_query.go}`。
  - `REQ-RD-007`：`web/src/pages/requests/index.tsx`、`web/src/components/data-table.tsx`、`server/internal/httpapi/usage_routes.go`、`server/internal/httpapi/validation.go`、`openapi.yaml`、`docs/api.md`；测试在 `web/src/pages/requests/index.test.tsx`、`web/src/components/data-table.test.tsx`、`server/internal/httpapi/validation_test.go`、`server/internal/httpapi/contract_test.go`。
- Verification commands: `cd core && cargo test && make -C .. lint-core`；`cd server && go test ./... && go vet ./...`；`cd web && bun run typecheck && bun run lint && bun run test && bun run build`；`cd web && bun run test:e2e`（Playwright：`web/e2e/request-detail-layout.spec.ts`）。最后一项由 CI 的阻塞式 `web-e2e` 作业执行，本地同一命令。
- Rollout facts: 先部署 API 与迁移 `00033`、`00043`、`00044`，再部署 Core；旧 Core 的事件保持这些字段为 `null`。v1 摄入忽略未知字段，因此新 Core 先于 API 不会导致摄入失败。

## Coverage / rollout summary

- 全部 REQ 已实现；迁移只增加可空列，不回溯历史行。
- 下游错误契约未改变；上游字段只进入管理面请求详情。

## Remaining Gaps

- 真实上游 SSE error 的端到端验证与生产部署尚未执行。
- 历史请求 `01a23f92-71ae-73c5-8f59-9b15af975b59` 不会回填上游字段，仍显示 `—`。
- Spec 结构检查已通过 topic-spec 的 `spec_contract_check.ts`。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
