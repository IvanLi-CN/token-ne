# 路由轨迹与逐尝试观测 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 主链路已实现；逐尝试、决策快照（含解析规则、亲和选择、候选顺序、排除原因与协议不匹配）、转发前拒绝采集与预算、请求/会话/上游轨迹与读面已落
- Lifecycle: active
- Catalog note: 逐尝试、决策快照与拒绝事实独立存储；终态记账不变；功能开关 `routing.route_trace` 默认启用

## Implementation Coverage

- Requirement coverage: 已实现逐尝试事实（core 采集、事件摄入、`request_attempts`、请求详情 `attempts`）、决策快照（`route_trace`、`request_routes`、实时 routing 摘要）、请求/会话/上游轨迹读面与功能开关；以下为落点。
  - `REQ-TRACE-001`、`REQ-TRACE-002`、`REQ-TRACE-003`、`REQ-TRACE-004`：`core/src/proxy/{routing,retry,usage}.rs`、`core/src/server.rs`、`core/src/config`、`core/src/live.rs`；`resolution`（规则/作用域/position/match）、`affinity`（source/epoch/generation/target/binding_source/recent_upstreams/hard/blocked）与候选 `tier`/`order` 随快照记录，并在轨迹卡片展示实际排序依据（绑定目标、最近成功、档位、确定性哈希）；测试在 `core/tests/{routing,forwarding,usage}.rs`。
  - `REQ-TRACE-001`：候选与排除项补显当前名称，复用目录或通过 `GET /api/upstreams/names` 按需批查；前端覆盖优先级、缺失、失败、缓存回收及目录回收后切换到批查，HTTP 契约覆盖权限、批量参数、混合有效与错误编码的查询串和归档过滤。
  - `REQ-TRACE-005`、`REQ-TRACE-006`、`REQ-TRACE-008`、`REQ-TRACE-012`：`web/src/features/route-trace/route-trace.tsx`、`web/src/features/requests/detail-drawer.tsx`、`web/src/features/live/{conversation-detail,upstream-detail,panels-signals}.tsx`、`web/src/demo/mock/transport-routes-route-trace.ts`；测试计划在对应 `*.test.tsx` 与 `web/e2e/`。
  - `REQ-TRACE-007`：`server/internal/store/{usage_query,live}.go`、`server/internal/live/{payloads_insights,payloads_upstream_detail,topics}.go`、`server/internal/httpapi/usage_routes.go`、`web/src/features/live/upstream-detail.tsx`。
  - `REQ-TRACE-009`：`server/internal/features/features.go`、`server/internal/cores/snapshot.go`、`web/src/features/features/*`、`web/src/pages/live/*`。
  - `REQ-TRACE-010`、`REQ-TRACE-011`：`server/migrations/00050_route_trace.sql`、`00051_route_trace_request_id.sql`、`server/internal/store/{usage_ingest,usage_query,route_trace,route_ingest,rejection_ingest}.go`、`server/internal/retention`、`docs/schemas/usage-batch.schema.json`、`docs/fixtures/route-trace.v1.json`、`docs/api.md`。
- Verification commands: `cd core && cargo test`；`cd server && go test ./... && go vet ./...`；`cd web && bun run typecheck && bun run lint && bun run test && bun run build`；`cd web && bun run test:e2e`；`bun --no-install <skills>/bin/spec_contract_check.ts --path docs/specs/route-trace/SPEC.md`。
- Rollout facts: 推荐先部署迁移与 API，再部署声明 `route_trace` 能力的 core；旧 core 不发送新字段，控制面按空事实处理。功能默认启用，可在系统 → 功能关闭。

## Coverage / rollout summary

- 本主题的主链路 REQ 已实现；core/server 全量单元测试与 web 相关用例通过，web 全量套件的既有 settings 超时与真实 PostgreSQL 容量验证仍在 Remaining Gaps 中跟踪。
- 终态记账不变；尝试、轨迹与拒绝事实只进入路由可观测面。

## Remaining Gaps

- 真实 PostgreSQL 迁移与保留期验证待补。
- 实时 routing 只对无记录快照的事件重算候选；有记录快照时使用记录候选。当前 core 因 8 KiB 上限丢弃快照时，该事件按 `recomputed` 标注，而不是伪装成 recorded。
- web 全量单元套件存在与本次改动无关的 `general-settings` 超时，单独运行通过；`bun run test:e2e` 已通过。
- 容量与分区阈值需要在真实 PostgreSQL 上验证。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
- `./contracts/events.md`
- `./contracts/http-apis.md`
- `./contracts/db.md`
