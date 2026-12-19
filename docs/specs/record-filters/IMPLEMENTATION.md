# 记录筛选与共享筛选条件 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 已实现；Web 共享筛选栏与 URL 状态、服务端 `/api/requests` 与 `live.records` 参数扩展同批交付，本地检查通过
- Lifecycle: active
- Catalog note: 共享 URL 状态由 `mode` 区分实时/历史，时间范围仍按各自页面管理

## Implementation Coverage

- Requirement coverage:
  - `REQ-RF-001`、`REQ-RF-004`：`web/src/features/records/filters.ts`（`readRecordFilters`/`writeRecordFilters`/`recordFiltersKey`/`liveRecordTopicFilters`）、`web/src/features/live/params.tsx`、`web/src/features/live/workspace.tsx`、`web/src/pages/requests/index.tsx`、`web/src/features/live/records-stream.ts`（在途行匹配与终态过滤）。
  - `REQ-RF-002`、`REQ-RF-003`：`web/src/features/records/record-filter-bar.tsx`（多选/单选/建模搜索/300ms 防抖/回车立即生效/IME 保护/清空筛选）、`web/src/components/multi-select.tsx`（关键词搜索）；接入点 `web/src/features/live/panels-records.tsx`、`web/src/pages/requests/index.tsx`、`web/src/styles/live.css`。
  - `REQ-RF-005`：`server/internal/httpapi/usage_routes.go`（`/api/requests` 解析 `downstream_key` 与 `outcome`）、`server/internal/store/usage_query.go`（`DownstreamKeys`/`Outcomes` 数组条件与 SQL OR/AND）、`server/internal/live/topics.go`（数组+旧标量解码、校验与归一化）、`server/internal/live/payloads.go`（话题筛选映射）。
- Verification commands: `cd web && bun run typecheck && bun run lint && bun run test`；`cd server && go test ./internal/httpapi ./internal/live`；`bun --no-install <skills>/bin/spec_contract_check.ts --path docs/specs/record-filters/SPEC.md`。
- Rollout facts: `live.records` 话题兼容旧标量参数，旧页面在控制面升级后可继续重连；历史查询新参数由 Web 同批切换。

## Coverage / rollout summary

- 两页已共用同一筛选栏与 URL 状态；历史/实时切换、刷新与前进/后退保留条件；输出速度属于 `record-table-columns`，不在此主题内。
- 测试覆盖：`web/src/features/records/filters.test.ts`、`web/src/features/live/records-stream.test.ts`、`web/src/features/live/panels-records.test.tsx`、`web/src/features/live/page.test.tsx`、`web/src/pages/live/records.test.tsx`、`web/src/pages/requests/index.test.tsx`、`web/src/pages/overview/observability.test.tsx`。

## Remaining Gaps

- 待真实 PostgreSQL 集成环境复核 `DownstreamKeys`/`Outcomes` 查询（本次本地未启动数据库）。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
