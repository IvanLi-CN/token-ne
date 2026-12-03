# Cores 管理页 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 未开始
- Lifecycle: active
- Catalog note: 需求契约已落；当前实现仍是单页四卡布局。

## Implementation Coverage

- Requirement coverage: 尚未实现 `REQ-CM-001` 至 `REQ-CM-007`。现状是 `/system/cores` 连续渲染部署进度、数据面设置、核心实例、核心版本四张卡，子导航只有三个 hash 锚点，且没有部署记录详情路由。
- Verification commands: 尚未运行；本次只落地规范与术语。实现后应以 `web/` 的 `bun run typecheck`、`bun run lint`、相关 `vitest` 文件与视觉证据覆盖 `VER-CM-001` 至 `VER-CM-007`。
- Rollout facts: 未部署。该主题只改变 Cores 管理页的信息架构，不改变 `/api/cores`、`/api/data-plane-settings` 或核心部署状态机。

## Coverage / rollout summary

- 当前尚未记录额外 rollout 事实。

## Remaining Gaps

- Cores 子导航与锚点：待实现 `REQ-CM-001`、`REQ-CM-007`。
- 版本为主行、实例为展开子行的合并清单：待实现 `REQ-CM-002`、`REQ-CM-003`。
- 部署进度摘要与最后一个不活跃版本：待实现 `REQ-CM-004`。
- 独立部署记录页与 100 条说明：待实现 `REQ-CM-005`。
- 数据面设置锚点化并移动到版本清单之后：待实现 `REQ-CM-006`。

## Related Changes

- 2026-12：需求契约创建；实现尚未开始。

## References

- `./SPEC.md`
- `./HISTORY.md`
