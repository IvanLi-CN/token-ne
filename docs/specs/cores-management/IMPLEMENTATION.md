# Cores 管理页 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 已实现；本地类型检查、构建与测试通过，浏览器视觉证据待 owner 确认。
- Lifecycle: active
- Catalog note: `/system/cores` 已改为部署摘要、版本清单、数据面设置三段；部署记录页已独立。

## Implementation Coverage

- Requirement coverage:
  - `REQ-CM-001`、`REQ-CM-007`：`web/src/app/system-nav.ts`、`web/src/pages/cores/index.tsx`。
  - `REQ-CM-002`、`REQ-CM-003`：`web/src/features/cores/version-inventory.tsx`、`web/src/components/data-table.tsx`、`web/src/features/models/management-table.tsx`。
  - `REQ-CM-004`：`web/src/features/cores/deployment-summary.tsx`、`web/src/features/cores/deployment-summary.css`（5 秒桶完成请求数 + 24 小时配置权重多轨道图）；`server/internal/store/usage_query.go`、`server/internal/cores/http.go`（`/api/cores/traffic` 从既有 `usage_events` 按完成时间聚合请求数，不新增高频持久化表）。
  - `REQ-CM-005`：`web/src/pages/cores/deployments.tsx`、`web/src/features/cores/deployment-columns.tsx`。
  - `REQ-CM-008`：`web/src/features/cores/status.ts`、`status.test.ts`、`version-inventory.tsx`、`deployment-summary.tsx`（单 chip 复合状态投影）。
  - `REQ-CM-006`：`web/src/features/cores/data-plane-settings.tsx`、`web/src/pages/cores/index.tsx`。
- Verification commands:
  - `cd web && bun run typecheck`
  - `cd web && node ./node_modules/vitest/vitest.mjs run`（38 files / 295 tests）
  - `cd web && bun run build`
  - `cd web && bunx biome check <changed files>`
  - `web/src/pages/cores/cores.visual-fixture.tsx` 浏览器截图：Cores 桌面、部署记录桌面、Cores 移动端顶部与版本清单。
- Rollout facts: 未部署。改动只涉及 Web 管理页与路由；`/api/cores`、`/api/data-plane-settings` 和核心部署状态机未变。

## Coverage / rollout summary

- Cores 页保持单页锚点结构，子导航为“部署进度 → 核心实例与版本 → 数据面设置”。
- 版本清单按语义版本降序、每页 10 个版本；活跃版本默认展开，实例操作位于展开行。
- 部署摘要只显示活跃版本、最后一个不活跃版本与进行中部署；完整记录移至 `/system/cores/deployments`。
- 部署记录页沿用最近 100 条上限，并明确披露该边界。

## Remaining Gaps

- `REQ-CM-008` 已实现：版本主行与摘要图例只显示一个复合 chip；实例状态为普通文本。
- Owner 尚未确认本轮浏览器视觉证据；确认后再把截图写入 `SPEC.md` 的 `## Visual Evidence`。
- 未执行真实部署环境的端到端验证；本地验证使用 mock fixture。

## Related Changes

- 2026-12：首次实现 Cores 管理页信息架构与导航。

## References

- `./SPEC.md`
- `./HISTORY.md`
