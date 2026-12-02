# 价格时间轴与历史费用重算实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 未开始；需求契约已落。
- Lifecycle: active
- Catalog note: 价格时间轴、事件时点计价与异步历史费用重算。

## Implementation Coverage

- Requirement coverage: `REQ-PTL-001` 到 `REQ-PTL-010` 均未开始；实现后在此逐项映射到 migration、store、HTTP、core 与 Web 模块。
- Planned schema: 新增 `price_timelines`、`price_timeline_versions`、`price_timeline_segments`、`pricing_recalc_batches`、`pricing_recalc_jobs`、`pricing_recalc_segments`；`usage_events` 不新增列，继续使用现有 `price_revision_id`。
- Planned schema compatibility: `models.billing_revision_id` 与 `model_prices.price_revision_id` 保留为当前区段兼容缓存，不再作为事件时点价格的权威来源；`price_revisions` 保持不可变。
- Planned API: `GET /api/models` 与 `GET /api/prices` 增加当前区段、下一次变更、`pricing_version`、`pricing_gap` 和重算状态；新增模型/上游时间轴读写端点与 `POST /api/pricing/recalc` 批次端点。
- Planned Web: 系统 → 模型价格区的模型时间轴抽屉、全局/上游切换、插入/拖动/移除、草稿发布、冲突确认、重算批次面板与每区段结果。
- Planned migration: 按 `price_revisions.created_at` 回填初始时间轴；相同 `Billing` 的相邻修订合并；最新段开放结束；首段之前保留空洞；部署时不自动全量重算，提供一次性手动修复。
- Verification commands: `cd server && go vet ./... && go test ./...`；`cd web && bun run typecheck && bun run lint && bun run test && bun run build`；`bunx --bun @redocly/cli@latest lint openapi.yaml`；数据库往返测试由 PostgreSQL 19 集成测试覆盖。
- Rollout facts: core 不需要变更；时间轴与重算只在控制面。导入历史默认不重算，`source='gateway'` 先上线观察后再执行手动全量修复。

## Change Surface

| Surface | Planned change |
|---|---|
| `usage_events` | 不新增列；重算读写 `cost_usd` 与 `price_revision_id`，并以 `source='gateway'` 限定范围 |
| `models` | `billing_revision_id` 降级为当前区段兼容缓存；时间轴成为当前价与事件时点价的权威来源 |
| `model_prices` | `price_revision_id` 降级为当前覆盖缓存；删除覆盖时截断时间轴，删除未来区段、保留历史区段 |
| `price_revisions` | 保持不变，继续作为不可变价格快照 |
| `price_sync_runs` | 报价基线加入时间轴版本；应用成功后入队重算批次 |
| New tables | `price_timelines`、`price_timeline_versions`、`price_timeline_segments`、`pricing_recalc_batches`、`pricing_recalc_jobs`、`pricing_recalc_segments` |
| API | 模型/上游时间轴读写、当前区段字段、`POST /api/pricing/recalc` 与批次查询/取消/重试 |
| Web | 价格区时间轴抽屉、当前价/下一次变更、草稿发布与冲突、重算批次面板 |
| Docs | PRD、DESIGN、architecture、api/openapi、model-upstream-management、usage-analytics |

## Coverage / rollout summary

- 当前尚未记录额外 rollout 事实；实现开始后在此补充 migration、API 与 Web 的交付顺序。

## Remaining Gaps

- 全部 `REQ-PTL-001` 到 `REQ-PTL-010` 待实现。
- 文档同步已完成：`docs/prd.md`、`docs/DESIGN.md`、`docs/architecture.md`、`docs/api.md`、`docs/protocol.md`、`docs/feasibility.md`、`model-upstream-management` 与 `usage-analytics`；`openapi.yaml` 待实现端点落地后同步。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
