# 路由轨迹与逐尝试观测 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 未开始；需求契约与线协议契约已落
- Lifecycle: active
- Catalog note: 逐尝试、决策快照与拒绝事实独立存储；终态记账不变；功能开关 `routing.route_trace` 默认启用

## Implementation Coverage

- Requirement coverage: 以下为计划落点，尚未实现。
  - `REQ-TRACE-001`、`REQ-TRACE-002`、`REQ-TRACE-003`、`REQ-TRACE-004`：`core/src/proxy/{routing,retry,usage}.rs`、`core/src/server.rs`、`core/src/config`、`core/src/live.rs`；测试计划在 `core/tests/{routing,forwarding,usage}.rs`。
  - `REQ-TRACE-005`、`REQ-TRACE-006`、`REQ-TRACE-008`、`REQ-TRACE-012`：`web/src/features/live/route-trace.tsx`、`web/src/features/requests/detail-drawer.tsx`、`web/src/features/live/{conversation-detail,upstream-detail,panels-signals}.tsx`、`web/src/demo/mock/live.ts`；测试计划在对应 `*.test.tsx` 与 `web/e2e/`。
  - `REQ-TRACE-007`：`server/internal/store/{usage_query,live}.go`、`server/internal/live/{payloads_insights,payloads_upstream_detail,topics}.go`、`server/internal/httpapi/usage_routes.go`、`web/src/features/live/upstream-detail.tsx`。
  - `REQ-TRACE-009`：`server/internal/features/features.go`、`server/internal/cores/snapshot.go`、`web/src/features/features/*`、`web/src/pages/live/*`。
  - `REQ-TRACE-010`、`REQ-TRACE-011`：新增迁移（下一个可用编号）、`server/internal/store/usage_ingest.go`、`server/internal/retention`、`docs/protocol.md`、`docs/schemas/usage-batch.schema.json`、`docs/fixtures/usage-batch.v1.json`、`openapi.yaml`、`docs/api.md`。
- Verification commands: `cd core && cargo test`；`cd server && go test ./... && go vet ./...`；`cd web && bun run typecheck && bun run lint && bun run test && bun run build`；`cd web && bun run test:e2e`；`bun --no-install /Users/ivan/.agents/skills/bin/spec_contract_check.ts --path docs/specs/route-trace/SPEC.md`。
- Rollout facts: 推荐先部署迁移与 API，再部署声明 `route_trace` 能力的 core；旧 core 不发送新字段，控制面按空事实处理。功能默认启用，可在系统 → 功能关闭。

## Coverage / rollout summary

- 全部 REQ 尚未实现；契约已固定线协议、API、存储与保留期边界。
- 终态记账不变；尝试、轨迹与拒绝事实只进入路由可观测面。

## Remaining Gaps

- core 逐尝试采集、决策快照、拒绝事实与能力声明。
- 控制面摄入、三张新表、保留期、请求/上游 API 与实时 topic 增量。
- Web 轨迹组件、四个展示面、功能开关与 demo fixture。
- 容量与分区阈值需要在真实 PostgreSQL 上验证。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
- `./contracts/events.md`
- `./contracts/http-apis.md`
- `./contracts/db.md`
