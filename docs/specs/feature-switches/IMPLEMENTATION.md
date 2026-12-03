# 功能配置中心与价格同步开关 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史中。

## Current Status

- Implementation: 布尔功能中心、数据库状态、revision/审计、`prices.sync` 与 Web 设置页已实现；类型化控件、实验性生命周期、`images.generate` 迁移尚未实现。
- Lifecycle: active
- Catalog note: 现有实现只注册 `prices.sync`；新需求要求增加实验性功能分区、`toggle/select/number` 控件与生图门禁迁移。

## Implementation Coverage

- Requirement coverage:
  - `REQ-FEAT-001`：`server/internal/config/config.go`、`server/internal/httpapi/{models,upstreams,catalog,version}.go`、`ops/compose.yaml`。
  - `REQ-FEAT-002`/`003`（仅现有布尔部分）、`010`：`server/internal/features`、`server/internal/store/{features.go,types.go}`、`server/migrations/00019_feature_states.sql`、`server/internal/httpapi/features.go`。
  - `REQ-FEAT-004`/`006`：`web/src/features/features/*`、`web/src/features/prices/{page,feature}.tsx`、`web/src/app/{system-nav,system-layout,shell}.tsx`。
  - `REQ-FEAT-005`（仅现有单列表界面）：`web/src/features/features/*`。
  - `REQ-FEAT-007`：`server/internal/httpapi/{price_sync,price_catalog}.go`。
  - `REQ-FEAT-008`：`server/migrations/00019_feature_states.sql`。
  - `REQ-FEAT-009`：`web/src/features/cores/data-plane-settings.tsx` 保持本地开关，功能中心不注册该 key。
  - `REQ-FEAT-002`（lifecycle/control/default 扩展）、`003`（`value` 与旧 `enabled` 兼容）、`005`（普通/实验性分区与实验性元数据）、`011`-`014`：尚未实现。
- Verification commands:
  - `cd server && go test ./internal/httpapi ./internal/config ./internal/store ./migrations`
  - `cd web && bun run typecheck && bun run lint && bun run test && bun run build`
  - 需要数据库的迁移/集成用例使用 `TEST_DATABASE_URL` 显式执行。
- Rollout facts: 移除 `SECOND_PHASE_MODEL_MANAGEMENT` 是破坏性 API 契约变更，必须按项目版本规则提升主版本，并在发布说明中列出；旧环境变量只在启动时告警。
- `images.generate` 迁移前，生产仍以 `IMAGE_GENERATION_ENABLED=false` 关闭生图。

## Coverage / rollout summary

- 现有布尔开关行为已交付。
- 新需求尚未进入实现；不得把实验性生命周期、类型化控件或生图 403 行为视为已上线。

## Remaining Gaps

- 注册表需要承载 `lifecycle`、`control`、`default_value`、`owner`、`exit_criteria`、`remove_after`。
- API 需要支持类型化 `value`、旧 `enabled` 兼容写入与实验性元数据。
- Web 需要按控件类型渲染，并分普通/实验性两区。
- 需要用 `images.generate` 替换生图环境变量门禁，并实现关闭时的 `/v1/models` 过滤与 `403 feature_disabled`。
- 需要迁移测试、CI 过期检查与删除实验性功能后的 `404` 行为。
- 需要真实 PostgreSQL 的迁移与 HTTP 集成用例在带 `TEST_DATABASE_URL` 的 CI 上执行。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
