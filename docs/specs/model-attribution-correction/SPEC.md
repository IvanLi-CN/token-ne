# 模型归属更正

> 本文件是主题需求契约。当前实现事实、覆盖与 rollout 见 `IMPLEMENTATION.md`；生命周期、替换与兼容性见 `HISTORY.md`。

## Context and Scope

- Context: 历史用量事件的 `resolved_model` 可能因上游模型绑定或路由目标配置错误而指向错误的系统模型。计费、统计、请求筛选和费用重算都以它为准；错误归属会让费用未知或记到错误模型。现有规格把用量事件定义为不可变事实，没有管理员更正路径。
- In scope: 对 `source='gateway'` 的历史用量事件批量改写当前系统模型归属；单表 JSONB 审计；整批撤销；同步重算费用；请求列表批量操作与更正历史界面；统计按 `resolved_model` 分组；API 与迁移。
- Out of scope: 修改模型配置、上游绑定或路由规则；修改 `requested_model`、`upstream_model`、token、时间、上游、来源等事实；更正导入历史；按筛选条件全量更正；逐事件审计索引或反查；改变价格时间轴语义；修改 core 或 `/internal/v1`。
- Supersession: 本 spec 修订 `model-upstream-management` 的 `REQ-MUM-009`：事件事实的模型归属可由管理员通过本 spec 的审计批次更正，原始值保留在更正记录中；其余字段仍不可变。`price-timeline` 的 `REQ-PTL-003` 仍以当前 `resolved_model` 为计费模型，本 spec 只改变该值的来源。

## Terms and Interfaces

- **Model attribution** (模型归属): 一条用量事件当前计入计费与统计的 **System model**；通常等于路由解析得到的 **Resolved model**，没有解析模型时回退到请求名；经 **Model attribution correction** 后为更正后的系统模型。
- **Model attribution correction** (模型归属更正): 管理员对历史用量记录发起的一次有审计、可整批撤销的 **Model attribution** 更正；只改事件当前归属与费用，不改模型配置、绑定、路由规则或原始请求名。
- **Correction batch** (更正批次): 一次模型归属更正操作的审计快照；最多包含 1000 条事件，整批应用、整批撤销。
- **Correction item** (更正条目): 更正批次 `items` JSON 数组中的一条事件记录，保存事件 ID、旧/新模型、旧/新费用和旧/新价格修订。
- Interfaces: `POST /api/usage/model-attribution-corrections`、`POST /api/usage/model-attribution-corrections/preview`、`GET /api/usage/model-attribution-corrections`、`GET /api/usage/model-attribution-corrections/{batch_id}`、`POST /api/usage/model-attribution-corrections/{batch_id}/undo`；目标模型来自现有 `GET /api/models`。core 的 `/internal/v1` 契约不变。

## Requirements

### REQ-MAC-001

- The system MUST allow an authenticated administrator to apply one **Model attribution correction** to 1–1000 explicit gateway usage events.
- Inputs: unique event IDs, one target system model ID, and a non-empty reason.
- The target model MUST exist in `models`; its `enabled` state MUST NOT block a correction.
- Every selected event MUST exist and have `source='gateway'`; imported rows MUST be rejected. A missing event ID MUST reject the whole batch.
- A no-op event whose current `resolved_model` already equals the target MUST be skipped and MUST NOT create a **Correction item**. A batch with no effective event MUST fail with `422`.
- The apply MUST be one transaction. It MUST lock the selected events, record the old `resolved_model`, `cost_usd`, and `price_revision_id`, and rewrite `resolved_model` to the target. It MUST NOT rewrite `cost_usd` or `price_revision_id` synchronously.
- The apply MUST enqueue one pricing recalculation batch with origin `correction` for the target model over the selected events' time range, and return its `recalc_batch_id`.
- Recalculation MUST use the same cost precedence as ingest: a covering upstream override wins, otherwise the global price segment applies. A covering segment with a missing required rate yields `cost_usd = null` with that segment's revision; no covering segment yields both `cost_usd = null` and `price_revision_id = null`. `null` means unknown, never `0`.
- The apply MUST NOT change `requested_model`, `upstream_model`, token counters, `occurred_at`, `upstream_id`, `source`, or any other usage fact.
- The apply MUST write exactly one **Correction batch** row and one summary `audit_events` fact in the same transaction.
- Outputs: batch ID, `recalc_batch_id`, and counts for selected, updated, no-op, and updated-with-unknown-cost events.
- covers: `../../prd.md#fr-22-模型管理与用量归因`, `../../prd.md#fr-9-用量与延迟核算`

### REQ-MAC-002

- A **Correction batch** MUST be exactly one row in `usage_model_attribution_corrections`, with `id`, `actor`, `reason`, `target_model`, `status`, `event_count`, `items`, `created_at`, `undone_at`, and `undone_by`.
- `status` MUST be `applied` or `undone`. The row's status MAY transition from `applied` to `undone`; its **Correction items** MUST NOT be mutated after commit.
- `items` MUST be a JSON array of **Correction item** objects. Each item MUST contain `event_id`, `old_model` (nullable), `new_model`, `old_cost` (decimal string or null), `old_revision_id` (UUID string or null), `new_cost` (decimal string or null), and `new_revision_id` (UUID string or null). With asynchronous repricing, `new_cost` and `new_revision_id` are null at apply time; the authoritative current cost remains on `usage_events` and is visible through the recalculation task.
- The system MUST NOT create a per-event correction row or a per-event reverse index in this phase.
- **Correction batches** MUST be permanent. Their items MUST be immutable; the batch status MAY transition from `applied` to `undone` once. The existing usage and audit prune jobs MUST NOT delete them.
- `items` MUST NOT have a foreign key to `usage_events`. A batch MUST survive usage retention, model deletion, and upstream deletion.
- `audit_events` MUST contain only a summary of the batch; it MAY be pruned and MUST NOT be required for undo.
- covers: `../../prd.md#fr-22-模型管理与用量归因`

### REQ-MAC-003

- The system MUST allow an authenticated administrator to undo one `applied` **Correction batch** by ID.
- Undo MUST be one transaction and MUST lock the batch row and every selected event.
- For every **Correction item**, the event MUST still exist. If any event was removed by usage retention, undo MUST fail with `409 event_pruned` and MUST change nothing.
- For every **Correction item**, the event's current `resolved_model` MUST be `IS NOT DISTINCT FROM` the item's `new_model`. If any event differs, undo MUST fail with `409 correction_conflict`, list the conflicting event IDs, and MUST change nothing.
- On success, undo MUST restore `resolved_model = old_model` (nullable), enqueue a correction-origin pricing recalculation batch for the restored models over the batch's event time range, and set the batch status to `undone` with `undone_at` and `undone_by`.
- If `old_model` is `null`, cost selection MUST fall back to `requested_model`. If `old_model` is non-null, undo MUST NOT require that model to still exist; its retained price timeline is used.
- Undo MUST NOT restore the stored `old_cost` or `old_revision_id` blindly. Those values are audit references only; the restored cost MUST be recomputed asynchronously under the current event-time price timeline.
- Undo MUST write one summary `audit_events` fact and MUST keep the original items.
- A second undo MUST fail with `409 correction_already_undone`. Undo of an undo and redo are out of scope.
- covers: `../../prd.md#fr-22-模型管理与用量归因`, `../../prd.md#fr-20-价格管理`

### REQ-MAC-004

- After a correction, `usage_events.resolved_model` MUST be the authoritative **Model attribution** for billing, statistics, request filtering, and recalculation. No read path may join a correction table or use a derived attribution column.
- `/api/usage/breakdown?group_by=model` MUST group by `resolved_model`. It MUST NOT group by `requested_model`.
- `/api/requests` MUST filter by `resolved_model` and expose it. `requested_model` MUST remain available as the original client request name.
- `/api/overview` and `/api/usage/timeseries` MUST remain unchanged and continue to sum stored `cost_usd`.
- Cost recalculation MUST continue selecting events by `resolved_model`. A corrected event MUST be included for the new model and excluded from the old model.
- Imported usage (`source <> 'gateway'`) MUST remain excluded from correction and local repricing.
- covers: `../../prd.md#fr-22-模型管理与用量归因`, `../../prd.md#fr-9-用量与延迟核算`, `../../prd.md#fr-12-管理-web`

### REQ-MAC-005

- The system MUST provide a no-write preview for the same inputs as apply.
- Preview MUST validate event existence, `source='gateway'`, target model existence, duplicate IDs, and the 1–1000 limit.
- Preview MUST return the selected count, no-op count, updated-with-unknown-cost count, and the target model's `model_id` and `enabled` state.
- Preview MUST NOT write usage facts, correction rows, or audit facts.
- Preview is advisory; apply MUST revalidate every precondition inside its transaction.
- covers: `../../prd.md#fr-22-模型管理与用量归因`

### REQ-MAC-006

- `GET /api/usage/model-attribution-corrections` MUST return paginated batch summaries, newest first, without `items`. It MUST support optional `status`, `actor`, `from`, and `to` filters.
- `GET /api/usage/model-attribution-corrections/{batch_id}` MUST return one batch with its `items`.
- The API MUST NOT provide a per-event reverse lookup from a usage event to correction batches in this phase.
- The API MUST require an administrator session and MUST NOT expose credentials, request bodies, or response bodies.
- covers: `../../prd.md#fr-22-模型管理与用量归因`, `../../prd.md#fr-12-管理-web`

### REQ-MAC-007

- The request list MUST allow selecting `source='gateway'` rows for a **Model attribution correction**. Imported rows MUST be disabled and MUST NOT be selectable.
- Selection MUST support the current page and a cross-page selected-ID set. One batch MUST NOT exceed 1000 events.
- The bulk action MUST open a dialog with a searchable target model picker (existing system models, enabled state shown), required reason, preview counts, and an explicit confirmation.
- A correction history surface MUST list batches, show their items, and offer batch undo with confirmation.
- `correction_conflict`, `event_pruned`, and `correction_already_undone` MUST be rendered with the affected event IDs or counts.
- After apply or undo, the UI MUST invalidate request, overview, timeseries, breakdown, and stats queries.
- `/api/usage/breakdown?group_by=model` MUST group by `coalesce(resolved_model, requested_model)`; a null `resolved_model` (for example imported history) falls back to `requested_model` and MUST NOT collapse into a single unknown bucket.
- Request detail MUST show the current `resolved_model` and `requested_model`. Per-event correction history is not required.
- The request list MUST NOT offer a “correct all matching rows” action in this phase.
- covers: `../../prd.md#fr-22-模型管理与用量归因`, `../../prd.md#fr-12-管理-web`

### REQ-MAC-008

- Apply, preview, list, detail, and undo MUST require an authenticated administrator session.
- Any administrator MAY apply or undo; no new role is introduced.
- The actor MUST come from the authenticated session. The reason MUST be required and stored.
- Every apply and undo MUST write one `audit_events` summary containing the action, batch ID, target model, counts, actor, and outcome. The summary MUST NOT contain secrets or the full `items` array.
- The dedicated **Correction batch** row is the durable audit. `audit_events` is the generic audit surface.
- covers: `../../prd.md#fr-22-模型管理与用量归因`

### REQ-MAC-009

- Apply and undo MUST each be a single transaction over at most 1000 events.
- Concurrent apply or undo touching the same event MUST serialize through row locks. A stale undo MUST fail with `409` rather than overwrite a later correction.
- A failed apply or undo MUST leave no partial batch state: no event may be rewritten without the corresponding batch row, and no batch row may exist without its complete event changes.
- The implementation MUST NOT hold a table-wide lock.
- covers: `../../prd.md#fr-22-模型管理与用量归因`

### REQ-MAC-010

- The migration MUST add only the `usage_model_attribution_corrections` table, its `recalc_batch_id` link/index, and the `correction` origin allowance on `pricing_recalc_batches`. It MUST NOT add columns to `usage_events`, backfill existing rows, or rewrite existing usage facts.
- The existing `usage_events_resolved_model_time` index MUST remain and MUST continue to serve request filters, breakdowns, and recalculation selection.
- Core and `/internal/v1` MUST NOT change.
- Deleting a model MUST remain allowed under its existing rules. A correction target MUST exist at apply time; undo MAY restore a deleted model name.
- **Correction batches** MUST survive model deletion and usage retention. Usage retention MAY delete corrected events after 30 days; undo after that MUST fail with `event_pruned`.
- `audit_events` retention (90 days) MUST NOT be required for undo.
- covers: `../../prd.md#fr-22-模型管理与用量归因`, `../../prd.md#fr-9-用量与延迟核算`

### REQ-MAC-011

- Apply and undo responses MUST include `recalc_batch_id` when a recalculation batch was created.
- The correction dialog MUST show the recalculation progress after apply, allow closing to run in the background, and link to the task detail page.
- `系统 -> 计划任务` MUST expose a 费用重算 task type and show correction-origin recalculation batches inside the shared execution-record list, with links to a detail page with progress, counters, and failure state.
- The 费用重算 task type MUST be supplied by `GET /api/plan-tasks`; its label, group, and triggerability MUST come from that catalogue.
- Its immediate-run action MUST use the price-timeline manual recalculation parameters: one or more models or all models, optional half-open time range, and force. Confirmation MUST be an anchored popover on the task card, NEVER a modal dialog; see [`../price-timeline/SPEC.md`](../price-timeline/SPEC.md) `REQ-PTL-004`、`REQ-PTL-008`.
- Correction history rows with a `recalc_batch_id` MUST link to the corresponding task detail.

## Verification

### VER-MAC-001

- Method: store and HTTP integration tests for apply validation, atomicity, no-op skipping, gateway-only filtering, cost recomputation, unknown-cost handling, and audit rows.
- covers: `REQ-MAC-001`
- Pass condition: a valid batch rewrites exactly the selected gateway events; a missing event, imported event, unknown target, duplicate ID, or empty reason rejects the whole batch; no-op events create no items; a batch with only no-ops returns `422`; cost matches the target model's event-time segment or is null with the correct revision; one batch row and one audit summary exist; no other usage field changes.

### VER-MAC-002

- Method: schema and store tests for the single-row batch shape, JSONB items, immutability, retention, and absence of a per-event table or foreign key.
- covers: `REQ-MAC-002`
- Pass condition: one batch is exactly one row; `items` contains the required fields; the batch survives deletion of the usage event and target model; usage and audit prune jobs do not delete it; no per-event correction table or event foreign key exists.

### VER-MAC-003

- Method: store and HTTP tests for undo success, conflict detection, pruned events, repeated undo, cost recomputation, and deleted old models.
- covers: `REQ-MAC-003`
- Pass condition: undo restores every old model atomically; a changed event yields `409 correction_conflict` with IDs and no writes; a pruned event yields `409 event_pruned` and no writes; a second undo yields `409 correction_already_undone`; cost is recomputed rather than restored from `old_cost`; undo to a deleted old model succeeds and uses its retained timeline or returns null cost.

### VER-MAC-004

- Method: usage query, breakdown, request filter, and recalculation integration tests after correction and undo.
- covers: `REQ-MAC-004`
- Pass condition: breakdown groups by `coalesce(resolved_model, requested_model)`; an imported row with null `resolved_model` remains grouped under its `requested_model`; request filters and responses use `resolved_model`; overview and timeseries sums change by the recomputed cost; recalculation selects the event for the new model and not the old model; imported rows remain excluded from correction and local repricing.

### VER-MAC-005

- Method: HTTP contract tests for preview and apply parity.
- covers: `REQ-MAC-005`
- Pass condition: preview writes nothing; preview and apply return the same validation errors; counts match; target model state is reported; apply revalidates after a concurrent change.

### VER-MAC-006

- Method: HTTP contract tests for batch list, detail, pagination, filters, and authorization.
- covers: `REQ-MAC-006`
- Pass condition: summaries omit items; detail includes items; pagination and filters work; unauthenticated requests are rejected; no reverse lookup endpoint exists.

### VER-MAC-007

- Method: Web component and visual tests for row selection, cross-page selection, imported-row disablement, dialog validation, preview, history, undo, and query invalidation.
- covers: `REQ-MAC-007`
- Pass condition: only gateway rows can be selected; selection survives pagination; more than 1000 selected rows is blocked; the dialog shows target, reason, and preview counts; conflict and pruned errors are visible; apply and undo refresh all affected views; no “all matching” action exists.

### VER-MAC-008

- Method: audit, authorization, and concurrency tests for apply and undo.
- covers: `REQ-MAC-008`, `REQ-MAC-009`
- Pass condition: every apply and undo writes one summary audit with the session actor; a missing session is rejected; concurrent undo on the same batch is serialized; a stale undo returns `409`; no partial batch state is observable.

### VER-MAC-009

- Method: migration integration tests and compatibility checks.
- covers: `REQ-MAC-010`
- Pass condition: the migration adds only the correction table; `usage_events` schema and indexes are unchanged; core and `/internal/v1` are untouched; correction rows survive usage prune and model deletion; undo after event prune returns `event_pruned`.

### VER-MAC-011

- Method: store/HTTP tests assert the recalc batch is created with origin `correction`; Web tests assert the dialog shows progress, closes to background, and the task page lists/detail-links the batch.
- covers: `REQ-MAC-011`
- Pass condition: attribution commits without a synchronous cost rewrite; the recalc task is visible and pollable; no-op or invalid batches create no task.

## Related ADRs

- [ADR 0035：模型归属更正原地改写事件并保留单表审计](../../adr/0035-audited-model-attribution-correction.md)
- [ADR 0038：模型归属更正使用异步费用重算](../../adr/0038-async-correction-recalculation.md)

## Visual Evidence

- ![请求页更正对话框：已选 1 条、目标模型、原因与预览计数](./assets/requests-correction-dialog.png)
- ![更正记录：已应用批次、目标模型、原因与撤销入口](./assets/requests-correction-history.png)
- ![撤销确认：整批撤销并重算费用](./assets/requests-correction-undo.png)
- ![撤销后的更正记录：状态为已撤销，审计保留](./assets/requests-correction-undone.png)
- ![更正对话框：目标系统模型支持搜索过滤](./assets/correction-model-search.png)
- ![更正对话框：模型归属已更正，显示异步费用重算进度](./assets/correction-recalc-progress.png)
- ![计划任务页：费用重算任务与共享执行记录](./assets/recalc-tasks-list.png)
- ![费用重算任务：立即运行支持模型、时间范围与 force 参数](./assets/recalc-run-parameters.png)
- ![费用重算任务详情：进度、计数与模型区段](./assets/recalc-task-detail.png)

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
- `../../adr/0035-audited-model-attribution-correction.md`
- `../model-upstream-management/SPEC.md`
- `../price-timeline/SPEC.md`
- `../usage-analytics/SPEC.md`
- `../../prd.md#fr-22-模型管理与用量归因`
- `../../prd.md#fr-20-价格管理`
- `../../prd.md#fr-9-用量与延迟核算`
- `../../prd.md#fr-12-管理-web`
- `../../api.md`
