# 价格台账绑定与共享 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR 或 Git 历史里。

## Current Status

- Implementation: 未开始
- Lifecycle: active
- Catalog note: 共享价格台账、模型多对一绑定、按作用域价格源映射与模型编辑页内联新建。

## Implementation Coverage

- Requirement coverage: `REQ-PLB-001` 到 `REQ-PLB-009` 尚未实现；现有 `model-upstream-management` 与 `price-timeline` 仍按模型作用域运行。
- Verification commands: 待实现后补充；`SPEC.md` 的 `VER-PLB-001` 到 `VER-PLB-008` 是验收边界。
- Rollout facts: 无；本主题当前是需求契约，尚未进入实现或迁移。

## Schema Naming

- 新表：`price_ledgers`。
- 新表：`price_ledger_source_mappings(ledger_id, upstream_id nullable, source_id, source_model_id)`；`(ledger_id, upstream_id)` 唯一（`NULLS NOT DISTINCT`），`(source_id, source_model_id)` 非唯一索引。
- `models` 新增 `price_ledger_id` 外键与 `price_ledger_bound_at`（binding effective instant）；绑定历史写审计，不单独建 binding 表。
- `price_timelines` 保留表名，`model_id` 改为 `ledger_id`（`text` → `uuid`），`upstream_id` 保留；唯一约束改为按台账作用域。
- `price_timeline_versions`、`price_timeline_segments`、`price_revisions` 保留表名。
- `model_prices` 降级为兼容缓存并在迁移后移除；`models.billing_revision_id` 保留为当前区段缓存。
- 报价载荷使用 `ledger_id` + `upstream_id`；`price_sync_runs` 保留表名，旧运行记录只读兼容。
- `pricing_recalc_batches` 记录 origin `ledger_id` / `upstream_id`，供删除引用检查与审计；全量历史重算从绑定审计解析事件时点的台账。
- 台账有历史引用时拒绝硬删，MAY 归档/软删除；不得删除仍被引用的 `price_revisions` 或时间轴。

## Coverage / rollout summary

- 当前尚未记录额外 rollout 事实。

## Remaining Gaps

- 共享价格台账、按作用域映射与模型绑定尚未建立。
- 模型编辑页的台账下拉、只读预览、内联新建与源价填入尚未实现。
- 作用域级报价、台账级锁、绑定模型重算 fan-out 与改绑 epoch 尚未实现。
- 从按模型档案到共享台账的迁移、删除历史保护与重建复用尚未实现。

## Related Changes

- ADR 0039: 共享价格台账与按作用域价格源映射。

## References

- `./SPEC.md`
- `./HISTORY.md`
