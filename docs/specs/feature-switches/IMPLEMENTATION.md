# 功能配置中心、功能生命周期与生图门禁 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史中。

## Current Status

- Implementation: 已实现类型化控件、普通/实验性生命周期、`images.generate` 注册与生图门禁迁移。
- Lifecycle: active
- Catalog note: 现有注册表包含 `prices.sync`（普通）、`routing.conversation_affinity`（普通，默认开启）与 `images.generate`（实验性）。

## Implementation Coverage

- Requirement coverage:
  - `REQ-FEAT-001`：`server/internal/config/config.go`、`server/internal/httpapi/{models,upstreams,catalog,version}.go`。
  - `REQ-FEAT-002`/`003`/`010`：`server/internal/features`、`server/internal/store/{features.go,types.go}`、`server/migrations/00031_feature_lifecycle_and_model_kind.sql`、`server/internal/httpapi/features.go`。
  - `REQ-FEAT-004`/`005`/`006`：`web/src/features/features/*`、`web/src/features/prices/{page,feature}.tsx`、`web/src/app/{system-nav,system-layout,shell}.tsx`。
  - `REQ-FEAT-007`：`server/internal/httpapi/{price_sync,price_catalog}.go`。
  - `REQ-FEAT-008`：`server/migrations/00019_feature_states.sql`。
  - `REQ-FEAT-009`：`web/src/features/cores/data-plane-settings.tsx` 保持本地控件，功能中心不注册该 key。
  - `REQ-FEAT-011`：`server/internal/features/features.go`、`server/internal/features/features_test.go`。
  - `REQ-FEAT-012`：`server/internal/features/features.go`、`server/internal/store/features.go`、`server/cmd/api/main.go`。
  - `REQ-FEAT-013`：`server/internal/features/features.go`、`server/internal/httpapi/features.go`、`web/src/features/features/feature-switch.tsx`。
  - `REQ-FEAT-014`：`server/internal/cores/snapshot.go`、`core/src/server.rs`、`core/src/proxy/routing.rs`、`server/internal/features/features.go`。
- Verification commands:
  - `cd server && go test ./...`
  - `cd core && cargo test && cargo clippy --all-targets -- -D warnings`
  - `cd web && bun run typecheck && bun run lint && bun run test && bun run build`
  - 需要数据库的迁移/集成用例使用 `TEST_DATABASE_URL` 显式执行。
- Rollout facts: `IMAGE_GENERATION_ENABLED` 只作为 `images.generate` 缺失时的种子；已有记录后由数据库唯一决定。生产当前默认关闭。

## Coverage / rollout summary

- 布尔功能中心、类型化控件、实验性生命周期与生图门禁均已交付。
- 实验性功能到期由 `server/internal/features` 的测试在 CI 中阻止。

## Remaining Gaps

- 真实 PostgreSQL 的迁移与 HTTP 集成用例仍应在带 `TEST_DATABASE_URL` 的 CI 上执行。
- Web 截图资产仍停留在布尔开关版本；实验性分区截图未生成。

## Related Changes

- `server/migrations/00031_feature_lifecycle_and_model_kind.sql`
- `core/src/config.rs`、`core/src/server.rs`、`core/src/proxy/routing.rs`

## References

- `./SPEC.md`
- `./HISTORY.md`
