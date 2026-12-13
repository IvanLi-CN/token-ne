# 上游档位看板与绑定档位 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR 与 Git 历史里。

## Current Status

- Implementation: 已实现；本地 Go、Rust、Web 测试通过，视觉证据已确认
- Lifecycle: active
- Catalog note: 已实现，视觉证据已确认；CI 通过

## Implementation Coverage

- Requirement coverage:
  - `REQ-UTB-001` / `REQ-UTB-002`: `server/migrations/00054_upstream_binding_tiers.sql` 增加可空 `upstream_models.tier`，回填 `enabled=false -> disabled`、`enabled=true -> NULL`，删除 `enabled`；`server/internal/store` 负责有效档位与绑定读写。
  - `REQ-UTB-003` / `REQ-UTB-004`: `web/src/features/upstreams/tier-board.tsx`、`index.tsx`、`api.ts` 与 `web/src/styles/tier-board.css`；第三展示形式 `presentation=model`。
  - `REQ-UTB-005`: `web/src/features/upstreams/binding-editor.tsx` 的继承/覆盖选择。
  - `REQ-UTB-006`: `server/internal/httpapi/upstreams.go` 的 `PUT /api/upstreams/{id}/models/{model_id}/tier` 窄写入与 `capabilities_revision` 冲突处理。
  - `REQ-UTB-007`: `core/src/config`、`core/src/proxy/routing.rs`、`core/src/proxy/retry`、`core/src/affinity/rank.rs` 按绑定档位排序与重试。
  - `REQ-UTB-008`: `server/internal/cores/snapshot_build.go`、`snapshot_validation.go`、`protocol.go`；snapshot schema 4 携带绑定档位，旧 schema 在档位会产生不同路由时被门禁。
  - `REQ-UTB-009` / `REQ-UTB-010`: 看板复用管理查询与权限；绑定载荷改为可空档位，上游 `enabled` 仍为 `tier != 'disabled'` 的派生值；`openapi.yaml` 同步。
- Verification commands:
  - `cd server && go test ./...`
  - `cd core && cargo test`
  - `cd web && bun run typecheck && bun run build && bun run test`
  - `cd web && bunx biome check src build vite.config.ts`
- Rollout facts:
  - 数据库迁移 `00054_upstream_binding_tiers.sql`；绑定表新增可空 `tier`，删除 `enabled`。
  - core snapshot schema 4；schema <4 的旧 core 在绑定档位会改变路由时被门禁，滚动部署需先升级 core。
  - 看板只读写 `(上游, 系统模型)` 绑定档位，不新增绑定或删除绑定。

## Coverage / rollout summary

- 当前本地单测、类型检查、构建与 Web 全量测试通过；CI 的 `server` 与 `closure` 已覆盖 PostgreSQL 迁移集成与端到端。
- 视觉证据已确认并落 `docs/specs/upstream-tier-board/assets/`，同时写入 `SPEC.md` 的 Visual Evidence。

## Remaining Gaps

- 真实滚动升级未在本机演练；上线时需先升级 core（schema 4），再滚动 server。

## Related Changes

- PR #151: feat(upstreams): add binding tier board and tier-aware routing.

## References

- `./SPEC.md`
- `./HISTORY.md`
