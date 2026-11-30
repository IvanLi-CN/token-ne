# 功能配置中心与价格同步开关 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 已实现代码、迁移、API、Web、OpenAPI 与部署文档。
- Lifecycle: active
- Catalog note: `SECOND_PHASE_MODEL_MANAGEMENT` 已删除；功能中心只注册 `prices.sync`。

## Implementation Coverage

- Requirement coverage:
  - `REQ-FEAT-001`：`server/internal/config/config.go`、`server/internal/httpapi/{models,upstreams,catalog,version}.go`、`ops/compose.yaml`。
  - `REQ-FEAT-002`/`003`/`010`：`server/internal/features`、`server/internal/store/{features.go,types.go}`、`server/migrations/00016_feature_states.sql`、`server/internal/httpapi/features.go`。
  - `REQ-FEAT-004`/`005`/`006`：`web/src/features/features/*`、`web/src/features/prices/{page,feature}.tsx`、`web/src/app/{system-nav,system-layout,shell}.tsx`。
  - `REQ-FEAT-007`：`server/internal/httpapi/{price_sync,price_catalog}.go`。
  - `REQ-FEAT-008`：`server/migrations/00016_feature_states.sql`。
  - `REQ-FEAT-009`：`web/src/features/cores/data-plane-settings.tsx` 保持本地开关，功能中心不注册该 key。
- Verification commands:
  - `cd server && go test ./internal/httpapi ./internal/config ./internal/store ./migrations`
  - `cd web && bun run typecheck && bun run lint && bun run test && bun run build`
  - 需要数据库的迁移/集成用例使用 `TEST_DATABASE_URL` 显式执行。
- Rollout facts: 移除 `SECOND_PHASE_MODEL_MANAGEMENT` 是破坏性 API 契约变更，必须按项目版本规则提升主版本，并在发布说明中列出；旧环境变量只在启动时告警。

## Coverage / rollout summary

- 当前尚未记录额外 rollout 事实。

## Remaining Gaps

- 需要真实 PostgreSQL 的迁移与 HTTP 集成用例仍应在带 `TEST_DATABASE_URL` 的 CI 上执行。
- 已从 demo 运行时生成功能中心与 Prices 本地开关的开启/关闭截图，见 `SPEC.md` Visual Evidence。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
