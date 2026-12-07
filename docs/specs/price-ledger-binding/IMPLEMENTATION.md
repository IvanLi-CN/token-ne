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

- 新表：`price_ledgers(id uuid pk, name text, locked boolean, pricing_version bigint, created_at, updated_at, archived_at, archived_by, archive_reason)`；`UNIQUE(name) WHERE archived_at IS NULL`；`DELETE /api/price-ledgers/{id}` 与 `POST /api/price-ledgers/{id}/archive` 表示 Archive，**不提供** purge/硬删路径（台账时间轴、区段与 `price_revisions` 受不可变价格历史保护）；归档台账仍可被事件时点解析与全量重算读取。
- 新表：`price_ledger_source_mappings(ledger_id, upstream_id nullable, source_id, source_model_id)`；`(ledger_id, upstream_id)` 唯一（`NULLS NOT DISTINCT`），`(source_id, source_model_id)` 非唯一索引。
- 新表：`model_price_ledger_bindings(id, model_id, ledger_id, effective_at, released_at, created_at)`；`UNIQUE(model_id, effective_at)`、`UNIQUE(model_id) WHERE released_at IS NULL`、`CHECK (released_at IS NULL OR released_at >= effective_at)`、`EXCLUDE USING gist (model_id WITH =, tstzrange(effective_at, coalesce(released_at, 'infinity')) WITH &&) DEFERRABLE INITIALLY DEFERRED`（需 `btree_gist`）。有效区间为 `[effective_at, released_at)`，改绑在同一事务把旧行 `released_at` 置为新绑定的 `effective_at` 并插入新行；事件时点解析与全量重算按该区间，绑定表是唯一解析权威，审计只作过程证据。写入前 MUST 用该模型最近一条绑定行（含已释放行）校验 `binding_effective_at` 严格更晚，相等或更早由 API 以 `422 invalid_binding_effective_at` 拒绝，不落到约束报错。删除模型只写 `released_at`，MUST NOT 删除这些行。`models.price_ledger_id` 与 `models.price_ledger_bound_at` 为当前绑定的冗余快照，均 `NOT NULL`，创建/迁移/改绑时写入。迁移绑定使用 `-infinity` 或模型最早区段开始时刻。
- `price_revisions` 的 `model_id` 改为 `ledger_id`（`text` → `uuid`），唯一键与复合外键重建为`(id, ledger_id, scope)` / `(id, ledger_id, scope, upstream_id)`。
- `models.billing_revision_id` 与 `billing_revision_scope` 重建为对 `price_revisions(id, ledger_id, scope)` 的三列外键（`foreign key (billing_revision_id, price_ledger_id, billing_revision_scope) references price_revisions(id, ledger_id, scope) deferrable initially deferred`），复用第 22 行的 `UNIQUE(id, ledger_id, scope)`，MUST NOT 再引入 `UNIQUE(id, ledger_id)`；`billing_revision_scope` 与 `billing_revision_id` 同事务写入，CHECK 取值为 `'global'`，上游覆盖不写入该列。它只表示最近一次改绑或时间轴发布事务写入的全局作用域区段快照，仅作兼容读缓存；`billing_state` 的当前修订 MUST 在读取时按时间轴计算。改绑与任一时间轴发布 MUST 在同一事务写入该快照，空洞时置 `null`。
- `price_timelines` 保留表名，`model_id` 改为 `ledger_id`（`text` → `uuid`），`upstream_id` 保留；唯一约束改为按台账作用域。未定价空洞无需持久列或伪区段：它就是“现在无区段覆盖”，`pricing_gap=true` 由读取时计算。
- 迁移 MUST `drop trigger models_fill_billing_revision`、`drop function fill_models_billing_revision()`、`alter table models alter column billing_revision_id drop not null`：旧触发器会在 `billing_revision_id` 为空时伪造一条 manual 修订，且其函数体引用已改名的 `price_revisions.model_id`，与空洞语义冲突；`docs/api.md` 的“不可为 `null`”同步改为空洞时可为 `null`。
- `price_timeline_versions`、`price_timeline_segments` 保留表名。
- `model_prices` 降级为兼容缓存并在迁移后移除。
- 新表：`price_quote_targets(quote_run_id, ledger_id, upstream_id nullable, quote_id, baseline_revision_id, baseline_timeline_version, baseline_source_id, baseline_source_model_id)`；`unique (quote_run_id, ledger_id, upstream_id) nulls not distinct` 保证每个作用域每 run 至多一条报价；删除保护与审计读取 target 表；`price_sync_runs.quotes` 保留 JSONB 快照，基线 MUST 以 target 表列为准；旧运行按迁移的 model → ledger 映射回填。
- `pricing_recalc_batches` 记录 origin `ledger_id` / `upstream_id`；新表 `pricing_recalc_batch_ledgers(batch_id, ledger_id)` 记录批次涉及的全部台账，删除保护按它检查。`pricing_recalc_jobs` 增加 `ledger_id`、`binding_id`、`binding_effective_at`、`binding_next_effective_at`、`ledger_pricing_version`；job 只处理解析到该台账且落在绑定区间内的事件。
- REQ-PLB-009 的审计动作写入 `audit_events`：`price_ledger.create|rename|archive|restore|lock|unlock`、`price_ledger.source_mapping.set|delete`、`price_ledger.timeline.publish`、`model.price_ledger.bind`（payload 含 operator、model_id、旧/新 `ledger_id`、`binding_effective_at`、结果）、`price_quote.apply`、`pricing.recalc.enqueue`、`pricing.recalc.all_history.confirm`、`model_price_ledger_binding.backfill`；审计只作过程证据，事件时点解析与全量重算读取绑定表。
- 台账 `pricing_version` 取代按模型的 `pricing_version` 作为重算取代依据；任一时间轴发布在同一事务递增台账版本并为全部绑定模型排队。取代只作用于绑定区间被新 job 覆盖的排队或运行中任务。`models.pricing_version` 迁移后废弃，不再被写入或读取。
- `pricing_recalc_jobs.target_version`（`NOT NULL`）由 `ledger_pricing_version` 取代；迁移 MUST 删除该列并重建 `pricing_recalc_jobs`（或保留列但 `DROP NOT NULL` 并停止读写），新 job MUST NOT 写入模型级目标版本。
- `usage_events` 新增 `price_resolution_state`（`resolved` / `ledger_unresolved` / `unpriced_gap`），由摄取写入，供可观测与审计补写绑定后的全量重算选择 `ledger_unresolved` 事件；补写前它们不属于任何 job 的处理范围；每次成功写入 `cost_usd`/`price_revision_id` 的摄取或重算 MUST 在同一条更新里把状态写为 `resolved`（空洞为 `unpriced_gap`）；不新增逐行台账 ID。
- 迁移 MUST 按 model → ledger 映射回填 `price_quote_targets`、`pricing_recalc_batches.origin ledger_id`、`pricing_recalc_batch_ledgers` 与 `pricing_recalc_jobs.ledger_id`；无法映射的旧行在删除保护中按原 `model_id` join 检查。
- 台账 MUST NOT 提供硬删路径，只能归档（`archived_at`）；不得删除仍被引用的 `price_revisions`、时间轴或绑定区间。

## Coverage / rollout summary

- 当前尚未记录额外 rollout 事实。

## Remaining Gaps

- 共享价格台账、按作用域映射、绑定历史表与模型绑定尚未建立。
- 模型编辑页的台账下拉、只读预览、内联新建与源价填入尚未实现。
- 作用域级报价、台账级锁、台账 `pricing_version`、绑定模型重算 fan-out 与改绑 epoch 尚未实现。
- 从按模型档案到共享台账的迁移、删除历史保护与重建复用尚未实现。

## Related Changes

- ADR 0040: 共享价格台账与按作用域价格源映射。

## References

- `./SPEC.md`
- `./HISTORY.md`
