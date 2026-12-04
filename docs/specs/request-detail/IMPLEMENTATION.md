# 请求详情与上游错误观测 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 未开始
- Lifecycle: active
- Catalog note: None

## Implementation Coverage

- Requirement coverage:
  - `REQ-RD-001`、`REQ-RD-004`、`REQ-RD-005`：`web/src/pages/requests/index.tsx`、`web/src/features/requests/detail-drawer.tsx`、`web/src/features/requests/api.ts`、`web/src/features/live/panels-records.tsx`。
  - `REQ-RD-002`：`core/src/proxy/sse.rs`、`core/src/proxy/commit/observation.rs`、`core/src/proxy/usage.rs`。
  - `REQ-RD-003`、`REQ-RD-006`：`server/migrations/`、`server/internal/usage/event.go`、`server/internal/store/usage_ingest.go`、`server/internal/store/usage_query.go`、`openapi.yaml`、`docs/api.md`。
- Verification commands: 按 SPEC 的 VER 条目在 core、server、web 各自运行对应测试；迁移测试使用 `server/internal/migrations`。
- Rollout facts: 先部署 API 与迁移，再部署 Core；旧 Core 的事件保持新字段为 `null`。v1 摄入忽略未知字段，因此新 Core 先于 API 不会导致摄入失败。

## Coverage / rollout summary

- 当前尚未开始实现。

## Remaining Gaps

- 全部 REQ 尚未实现。
- Spec 结构检查已通过 topic-spec 的 `spec_contract_check.ts`。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
