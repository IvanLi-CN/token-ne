# 价格时间轴与历史费用重算实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 已落地核心范围；时间轴、事件时点计价、异步重算、API、Web 抽屉与独立模型编辑页可用。
- Lifecycle: active
- Catalog note: 价格时间轴、事件时点计价与异步历史费用重算。

## Implementation Coverage

- Requirement coverage: `REQ-PTL-001` 到 `REQ-PTL-010` 的实现映射如下。
- `REQ-PTL-001` / `REQ-PTL-007`: `server/migrations/00032_price_timeline.sql` 新增时间轴、版本、区段与重算表；按 `price_revisions.created_at` 回填现有修订，首段前保留空洞；读取时合并相邻相同价格块，数据库保留原始修订边界。
- `REQ-PTL-002`: `server/internal/store/timeline.go` 提供时间轴读取、版本发布、历史不可改写校验与当前区段兼容缓存同步；no-op 与 lock-only 保存不写版本、不 bump `pricing_version`、不排队重算。
- `REQ-PTL-003`: `server/internal/store/usage_ingest.go` 严格以非空 `resolved_model` 作为计费模型，只有空值使用 `requested_model`；按 `occurred_at` 选择覆盖区段或全局区段，空洞保留未知费用，不丢弃事件；空 upstream 时间轴视为 tombstone，回落全局。
- `REQ-PTL-004` / `REQ-PTL-010`: `server/internal/store/recalc.go` 实现批次、每模型任务、每区段结果、job 级游标恢复、取消/重试、租约/取消 fencing、每个 batch boundary 的 `pricing_version` 取代判断；job 终态写入审计事实。仅处理 `source='gateway'`。历史改写通过 `confirm_history=true` 显式放行，并强制排队重算。
- `REQ-PTL-005`: `GET /api/models` 与 `GET /api/prices` 以时间轴为权威读路径；空洞时清零兼容价格但保留 `billing_state` 的定价版本、区段数和下一次变更。
- `REQ-PTL-006`: `server/internal/store/price_quotes.go` 以上游时间轴版本与当前区段修订作为报价基线；删除 override 后保留的时间轴不再导致永久 stale，应用前重检版本与修订。
- `REQ-PTL-008`: `server/internal/httpapi/price_timeline.go`、`recalc.go` 与 `server/internal/httpapi/router.go` 提供时间轴读写、时间轴列表、重算批次创建/查询/取消/重试；`web/src/features/prices/timeline.tsx` 提供抽屉与内联编辑器，`recalc.tsx` 提供单/多/全部模型、范围、force 的批次面板。
- `REQ-PTL-009`: `/api/usage/sources` 使用 `sum(request_count)`，breakdown 按 `sum(request_count)` 排序，请求列表/详情暴露 `request_count`，尝试均值只统计 `source='gateway'`；延迟均值不按 source 过滤，导入的汇总桶行因延迟字段为空而不参与。


- Schema compatibility: `models.billing_revision_id` 与 `model_prices.price_revision_id` 保留为当前区段兼容缓存；`price_revisions` 的 billing/tiers 保持不可变，lock 作为档案级元数据可原地更新但不创建新版本。读取路径在兼容缓存比时间轴更新时短暂保留旧写路径的值，下一次时间轴写入时收敛。
- Migration behavior: 迁移按修订创建时间生成区段；相邻相同 `Billing` 在 API 读取时合并，数据库保留原始修订边界以保留审计身份。活跃档案的最新段开放结束，迁移前已删除的覆盖在最后一条修订后闭合，首段之前为空洞；部署不自动全量重算。
- Verification: `cd server && TEST_DATABASE_URL=postgres://tokenne:tokenne@127.0.0.1:5432/tokenne?sslmode=disable go test ./...` 通过（含 PostgreSQL 集成测试）；`cd web && bun run typecheck && bun run lint && bun run test && bun run build` 通过；`bunx --bun @redocly/cli@latest lint openapi.yaml` 通过。
- Rollout facts: core 与 `/internal/v1` 不需要变更；时间轴与重算只在控制面。导入历史默认不重算，`source='gateway'` 可先上线观察后执行手动全量修复。Web 演示模式不依赖真实后端。

## Change Surface

| Surface | Change |
|---|---|
| `usage_events` | 不新增列；重算读写 `cost_usd` 与 `price_revision_id`，仅 `source='gateway'` |
| `models` | `billing_revision_id` 降级为当前区段兼容缓存；新增 `pricing_version` |
| `model_prices` | `price_revision_id` 降级为当前覆盖缓存；删除覆盖时截断时间轴、保留历史 |
| `price_revisions` | 保持不变，继续作为不可变价格快照 |
| `price_sync_runs` | 报价应用成功后写入时间轴并入队重算批次 |
| New tables | `price_timelines`、`price_timeline_versions`、`price_timeline_segments`、`pricing_recalc_batches`、`pricing_recalc_jobs`、`pricing_recalc_segments` |
| API | 模型/上游时间轴读写、时间轴列表、当前区段字段、重算批次创建/查询/取消/重试 |
| Web | 价格区时间轴抽屉、模型编辑页内联时间轴、当前价/下一次变更、草稿发布与冲突、重算批次面板 |
| Docs | PRD、DESIGN、architecture、api/openapi、model-upstream-management、usage-analytics |

## Remaining Gaps

- 迁移不在数据库层合并相邻相同 `Billing`；读取 API 合并显示，原始修订边界仍可在重算区段结果中看到。若需要数据库层归并，可在后续迁移中处理。
- 报价基线已持久化 `base_timeline_version` 与 `base_price_revision_id`；时间轴版本或当前修订任一变化都会拒绝过期报价。

## Related Changes

- 见 `./HISTORY.md` 的 Related Changes：`docs/prd.md`、`DESIGN.md`、`docs/architecture.md`、`docs/api.md`、`docs/protocol.md`、`docs/feasibility.md`、`openapi.yaml`、`docs/specs/model-upstream-management/SPEC.md`、`docs/specs/usage-analytics/HISTORY.md` 与 ADR 0034。

## References

- `./SPEC.md`
- `./HISTORY.md`
