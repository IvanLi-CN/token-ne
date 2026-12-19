# 一级导航收敛与实时视图提升 · 实现状态

## 当前状态

Web 已完成：7 项一级导航、共享实时工作区、总览/记录/分析的实时与历史合并、上游实时/列表/模型展示形式、系统 → 访问密钥、旧路径重定向、demo 场景与测试同步。本地 `bun run test`、`bun run typecheck`、`bun run build` 通过；`bun run lint` 仅剩仓库既有的样式与超长测试文件告警。

## 交付切片

1. **共享实时工作区与路由骨架** — 已实现
   - `features/live/params.tsx` 持有 URL 驱动的实时控件与 `LiveParamsProvider`；`features/live/workspace.tsx` 暴露唯一的 `LiveWorkspace`，为 `/`、`/live/*` 与 `/upstreams` 提供单一 `LiveProvider`。详情页共享该 provider，只按自身参数补充 topic。
   - `/`、`/live/*`、`/upstreams` 挂载同一个 workspace；详情页只按自身参数新增 topic，不重建共享连接。
   - 覆盖：`REQ-NAV-002`、`REQ-NAV-010`。

2. **总览 + 分析合并** — 已实现
   - `/` 使用 `scope=live|history`，实时侧复用 `LiveView view="overview"`，历史侧保留原历史总览。
   - `/live/analytics` 使用 `scope=live|history`，历史侧复用原统计页；`/stats` 重定向到历史范围。
   - 覆盖：`REQ-NAV-003`、`REQ-NAV-006`。

3. **记录 + 上游合并** — 已实现
   - `/live/records` 使用 `mode=live|history`；历史侧内嵌原请求页，列偏好继续按 `requests` 与 `live.records` 分开。
   - `/live/records?mode=history&request=<id>` 为请求详情深链；`/requests` 重定向到该形式。
   - `/upstreams` 使用 `presentation=live|list`（`model` 展示形式由 `upstream-tier-board` 主题承载）；一级导航进入实时，裸 `/upstreams` 重定向到 `?presentation=list`，并保留兼容查询。列表侧内嵌原上游管理页；上游详情统一为 `/upstreams/:upstream_id/:tab`（对话/模型/记录/路由/设置），设置分区承载完整编辑器；旧 `/upstreams/:upstream_id/edit` 与 `/live/upstreams/:upstream_id?section=` 重定向到对应分区。会话页移除上游子视图。
   - 覆盖：`REQ-NAV-004`、`REQ-NAV-005`、`REQ-NAV-008`。

4. **导航收敛 + 访问密钥 + 收尾** — 已实现
   - `system-nav.ts` 固定 7 项；桌面导航按路径匹配 active；移动抽屉与命令面板同源；页面标题与导航名一致。
   - `/system/access-keys` 页面同时承载系统 API Key 与下游密钥两个区块；子导航“访问密钥”下为两个锚点子项；旧 `/system/api-keys`、`/system/downstream-keys` 与 `/keys` 重定向。
   - demo 场景、e2e 深链、DESIGN/PRD/realtime/request-detail 契约与术语已同步。
   - 覆盖：`REQ-NAV-001`、`REQ-NAV-009`、`REQ-NAV-011` 与全部 VER。

## 已确认边界

- 未改后端 API、SSE topic、OpenAPI、数据库 schema 或 core。
- 未合并 `requests` 与 `live.records` 的列偏好。
- 上游详情已按路径分区并为设置提供统一编辑入口，见 ADR 0054。
- 未增加历史会话检索。
- 上游保留一级导航；会话与上游不合并。
- 上游的“模型”展示形式由 `upstream-tier-board` 主题承载；本主题只把 `model` 列入 Presentation 枚举，不实现看板。

## 验证入口

- `web`：`bun run test`（98 文件 / 721 测试）、`bun run typecheck`、`bun run build`、`bun run build:demo`、`bunx playwright test e2e/upstream-hub-handoff-page.spec.ts`（6 个用例）。
- 路由与导航：`web/src/app/router.test.tsx`。
- 实时连接与工作集：`web/src/features/live/page.test.tsx`、`web/src/features/live/panels-performance.test.tsx`。
- demo：`web/src/demo/*.test.tsx`。
- 文档：`DESIGN.md`、`docs/prd.md`、`docs/specs/realtime-dashboard/SPEC.md`、`docs/specs/request-detail/SPEC.md`、`GLOSSARY.md`、ADR 0050、ADR 0054。
