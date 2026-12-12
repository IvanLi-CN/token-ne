# 一级导航收敛与实时视图提升 · 实现状态

## 当前状态

未开始。本 spec 是目标契约；Web 代码与测试仍处于变更前状态，DESIGN/PRD/realtime-dashboard/request-detail 与 GLOSSARY 已同步为目标契约，按下方切片推进。

## 交付切片

1. **共享实时工作区与路由骨架**
   - 新增共享 layout 与单 `LiveProvider`，让总览、会话、记录、分析、运行态与上游共用连接。
   - 建立新路由骨架与重定向表；旧导航暂不变，确保每片可回滚。
   - 覆盖：`REQ-NAV-002`、`REQ-NAV-010` 的路由骨架。

2. **总览 + 分析合并**
   - `/` 增加 `scope=live|history`，合并实时概览与历史总览。
   - `/live/analytics` 增加 `scope=live|history`，合并实时分析与历史统计。
   - 旧 `/live?view=overview|insights` 与 `/stats` 保持可用或重定向；导航仍可暂留旧项。
   - 覆盖：`REQ-NAV-003`、`REQ-NAV-006`。

3. **记录 + 上游合并**
   - `/live/records` 合并实时记录与请求历史，保留双模式、双列偏好与深链。
   - `/upstreams` 增加 `presentation=live|list`；会话页移除上游子视图。
   - 旧 `/requests`、`work_set=upstreams` 与上游管理路由兼容。
   - 覆盖：`REQ-NAV-004`、`REQ-NAV-005`、`REQ-NAV-008`。

4. **导航收敛 + 下游密钥 + 收尾**
   - 切换到 7 项一级导航，更新页面标题、active 状态、移动抽屉与命令面板。
   - `/system/downstream-keys` 与 `/keys` 重定向；系统子导航加入“下游密钥”。
   - 更新 DESIGN/PRD/realtime/request-detail 契约、术语、测试与视觉证据。
   - 覆盖：`REQ-NAV-001`、`REQ-NAV-009`、`REQ-NAV-011` 与全部 VER。

## 已确认边界

- 不改后端 API、SSE topic、OpenAPI、数据库 schema 或 core。
- 不合并 `requests` 与 `live.records` 的列偏好。
- 不合并上游运行态详情与配置编辑页。
- 不增加历史会话检索。
- 上游保留一级导航；会话与上游不合并。

## 验证入口

- `web`：`bun run test`、`bun run typecheck`、`bun run lint`、`bun run build`。
- 路由与导航：`web/src/app/router.test.tsx`、`web/src/app/system-nav.ts` 相关测试。
- 实时连接：共享 layout 的连接计数与在途快照测试。
- 记录：`web/src/features/requests/*`、`web/src/features/live/panels-records.test.tsx`。
- 上游：`web/src/features/upstreams/*`、实时上游详情测试。
- 文档：`DESIGN.md`、`docs/prd.md`、`docs/specs/realtime-dashboard/SPEC.md`、`docs/specs/request-detail/SPEC.md`、`GLOSSARY.md`。
