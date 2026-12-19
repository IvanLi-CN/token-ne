# 记录表列偏好与共享列注册表 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 已实现；Web 与 API 同批改动，本地检查通过，所有者已确认视觉证据，待真实环境验证
- Lifecycle: active
- Catalog note: 列偏好只存本机 `localStorage`；历史用量行不回填新字段

## Implementation Coverage

- Requirement coverage:
  - `REQ-RTC-001`、`REQ-RTC-002`、`REQ-RTC-003`、`REQ-RTC-005`、`REQ-RTC-006`：`web/src/features/requests/record-columns.tsx`（唯一列注册表、顺序解析、固定列集、行内缓存命中率）、`web/src/features/requests/column-preference.ts`（`token-ne.table-columns.v1` 读写、修剪、恢复默认、`useColumnPreference`）、`web/src/components/column-settings.tsx`（Radix Popover 面板：复选、拖拽、键盘上移/下移、恢复默认，固定列与「至少保留一列」锁定）；接入点 `web/src/pages/requests/index.tsx`、`web/src/features/live/panels-records.tsx`，窄屏卡片模式经 `web/src/features/models/management-table.tsx` 沿用同一 `columns` 数组。测试：`web/src/features/requests/column-preference.test.ts`、`web/src/components/column-settings.test.tsx`。
  - `REQ-RTC-004`：`web/src/features/requests/column-preference.ts`；键名、形状与修剪规则与 SPEC 一致。
  - `REQ-RTC-007`：`record-columns.tsx` 的上游列改用 `web/src/features/live/upstream-label.tsx` 的名优先口径并把 ID 留在 tooltip；demo 夹具 `web/src/demo/mock/fixture-kit.ts`、`request-samples.ts`、`live.ts` 补齐 `upstream_name` 与 `upstream_archived`。
  - `REQ-RTC-008`、`REQ-RTC-011`：`server/internal/store/usage_query.go`（`RequestSummary` 新增 7 个可空字段、`requestColumns`/`fields()` 同步、`RequestDetail` 与 `live.go` 的重复列清理）、`openapi.yaml`、`docs/api.md`、`web/src/features/requests/api.ts`、`web/src/features/live/contract.ts`（`LiveRecord` 收敛为 `RequestSummary`）；测试在 `server/internal/store/usage_query_integration_test.go`、`server/internal/httpapi/contract_test.go`。
  - `REQ-RTC-009`：窗口口径在 `server/internal/store/usage_query.go`（新增成对输入总量）与 `web/src/features/stats/derive.ts`；行级口径在 `record-columns.tsx` 的 `cacheRateLabel`。
  - `REQ-RTC-010`：`record-columns.tsx` 自带 `compressionRatioText`（上游字节 ÷ 解码后字节）；压缩词汇在 `web/src/lib/compression.ts`。demo 行由 `web/src/demo/mock/fixture-kit.ts` 的传输事实统一生成与详情共享。
  - `REQ-RTC-012`：`web/src/components/data-table.tsx` 与其 props 未改动。
  - `REQ-RTC-013`：`web/src/features/records/output-speed.tsx`（唯一公式 `outputSpeedValue(output_tokens, duration_ms, ttft_ms)` 与共享 `OutputSpeed` 渲染组件）、`web/src/features/requests/record-columns.tsx`（`output_speed` 列，两表可用且默认隐藏）、`web/src/features/requests/detail-drawer.tsx`（「输出速度」复用同一组件）；测试 `web/src/features/records/output-speed.test.ts`、`web/src/features/requests/column-preference.test.ts`。
- Verification commands: `cd web && bun run typecheck && bun run lint && bun run test && bun run build`；`cd server && go build ./... && go vet ./... && go test ./internal/store/ ./internal/httpapi/ ./internal/live/`（集成测试需 `TEST_DATABASE_URL`）；`bun --no-install <skills>/bin/spec_contract_check.ts --path docs/specs/record-table-columns/SPEC.md`。
- Rollout facts: 纯增字段变更，API 与 Web 可独立上线；Web 先于 API 时新增列显示 `—`，旧 Core 事件的新字段为 `null`。列偏好只存在浏览器，清除站点数据即回到默认。

## Coverage / rollout summary

- 全部 `REQ-RTC-*` 已实现；`VER-RTC-001`–`VER-RTC-008` 由上述测试与本地浏览器核对覆盖；下游 Key 的已归档行内标记暂无 demo 样本，由代码路径保证、未纳入浏览器核对。
- 浏览器实机核对：两张表的默认表头逐列等于变更前；隐藏/启用列即时生效且写入 `token-ne.table-columns.v1`；恢复默认清空分区；窄屏（600px）卡片字段与可见列同集合；概览页「最近请求」预览保持固定四列不受偏好影响；上游列显示目录名（ID 在 tooltip）。
- 服务端本地用临时 PostgreSQL 18 跑过完整包集：`TEST_DATABASE_URL=… go test -p 1 -count=1 ./...` → 25 个包全部通过（含新增的列表载荷集成测试）。

## Remaining Gaps

- 视觉证据已采集并落盘，所有者已确认（`SPEC.md` 的 `## Visual Evidence`）。
- CI 的 server 作业用 `postgres:19` 跑完整集成测试；closure 作业用同一镜像跑端到端 closure 脚本；本地另有临时 PostgreSQL 18 实例的完整包集核对。
- 有意未做：列宽与行密度、表头排序、列预设、表格导出、服务端/账号级偏好同步。

## Related Changes

- PR #118（`th/界面优化` → `main`）：服务端载荷扩展与 Web 列偏好同批交付。

## References

- `./SPEC.md`
- `./HISTORY.md`
