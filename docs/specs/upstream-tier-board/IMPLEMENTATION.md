# 上游档位看板与绑定档位 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR 与 Git 历史里。

## Current Status

- Implementation: 未开始
- Lifecycle: active
- Catalog note: 需求契约已落，等待实现

## Implementation Coverage

- Requirement coverage: 尚无代码覆盖。计划落在 `server/internal/store`（绑定档位列与迁移）、`server/internal/httpapi`（窄写入接口与 API 载荷）、`server/internal/cores`（snapshot 与旧 core 门禁）、`core/src/config` 与 `core/src/proxy/routing`（候选档位）、`core/src/affinity/rank`（按绑定档位排序）、`web/src/features/upstreams`（第三展示形式与看板）。
- Verification commands: 待实现后补充 `go test ./...`、`cargo test`、`bun run test`、`bun run typecheck`、`bun run build` 的实际范围。
- Rollout facts: 需要数据库迁移、snapshot schema 升级与旧 core 门禁；滚动部署期间新旧 core 的兼容边界待实现时记录。

## Coverage / rollout summary

- 当前尚未记录额外 rollout 事实。

## Remaining Gaps

- 待实现：`REQ-UTB-001` 至 `REQ-UTB-010` 全部条款。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
