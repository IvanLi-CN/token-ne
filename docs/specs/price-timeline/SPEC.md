# 价格时间轴与历史费用重算

> 本文件是主题需求契约。当前实现事实、覆盖与 rollout 见 `IMPLEMENTATION.md`；生命周期、替换与兼容性见 `HISTORY.md`。

## Context and Scope

- Context: 控制面当前用“摄入时的当前价格”计算用量费用，并只在用量事实里记录 `price_revision_id`。延迟到达、回放、旧版本和上游覆盖删除后的历史事件可能命中错误价格；外部导入的小时 rollup 是 `usage_events` 的桶行，不是单请求事实，不能按本地价格逐条重算。
- In scope: 全局默认与每个上游覆盖的价格时间轴；按开始位置插入、移除和拖动区段；事件时点计价；异步全量历史费用重算；手动单模型、多模型和全部模型批次；每区段结果与审计；当前价格 API；报价、价格同步与锁定交互；旧 `price_revisions` 到时间轴的迁移。
- Out of scope: 给 `usage_events` 增加逐行价格版本或计费模型列；默认重算导入历史；新增 rollup 表；修改 core 的转发或计费逻辑；段级锁定；任意远程价格源；按区域、批处理或按张图片的非标准计价。
- Supersession: 本 spec 取代 `../../prd.md#fr-20-价格管理` 与 `model-upstream-management` 中“改价不重算历史费用”的条款；价格档案内容、作用域优先级、报价审核和锁定确认仍沿用原契约。档案键（`(model_id, upstream_id|null)` → `(ledger_id, upstream_id|null)`）、报价目标、锁粒度、价格编辑入口与模型级 `pricing_version`（改为台账级，重算 job 直接携带台账版本，不再写入模型级版本）由 [`../price-ledger-binding/SPEC.md`](../price-ledger-binding/SPEC.md) 取代；时间轴版本与重算执行机制继续沿用。

## Terms and Interfaces

- **Price profile** (legacy): 旧的 per-model 价格档案，由 **Price ledger** / **Price ledger scope** 取代；仅用于迁移与兼容读取。
- **Price timeline** / **Price segment**: 一个价格台账作用域的有序生效区段；区段是左闭右开的时间区间，引用一条价格修订（billing/tiers 不可变；lock 为台账级元数据）。
- **Unpriced gap**: 有效价格台账作用域没有可用区段覆盖的时间；上游覆盖空洞回落到全局时间轴，只有全局也无覆盖（或覆盖区段缺少必需费率）时费用未知（`null`），不是 `0`。
- **Price timeline version**: 一次有效编辑产生的不可变区段集合快照；当前版本指向最新快照。
- **Pricing version**: 台账级单调递增计数器，用于判断重算任务是否被新编辑取代；台账任一作用域发布时在同一事务递增，并在同一事务为全部绑定模型排队重算。`models.pricing_version` 不再写入或读取；细节见 [`../price-ledger-binding/SPEC.md`](../price-ledger-binding/SPEC.md)。
- **Billing model**: 选择价格时间轴的模型；`resolved_model` 非空时只认它，否则用 `requested_model`；计价前必须先按事件 `occurred_at` 从 `model_price_ledger_bindings` 解析事件时点台账作用域；历史事件可经 [`../model-attribution-correction/SPEC.md`](../model-attribution-correction/SPEC.md) 的模型归属更正改写 `resolved_model`；费用由本 spec 的异步重算批次按事件时点规则修正。
- **Cost recalculation** / **Recalculation batch** / **Recalculation job** / **Recalculation segment result**: 异步费用重写的执行单元与结果粒度。
- Interfaces: `GET /api/models`、`GET /api/prices`、`GET|PUT /api/price-ledgers/{ledger_id}/timeline?upstream_id={id}`（写入契约）、`GET /api/models/{model_id}/price-timeline`、`GET /api/upstreams/{upstream_id}/models/{model_id}/price-timeline`（兼容读取，解析到模型绑定台账）、`POST /api/pricing/recalc`、`GET /api/pricing/recalc/batches`、`GET /api/pricing/recalc/batches/{batch_id}`、取消与重试端点。core 的 `/internal/v1` 契约不变。

## Requirements

### REQ-PTL-001

- The system MUST maintain one price timeline per `(ledger_id, upstream_id|null)` ledger scope.
- A **Price segment** MUST be half-open `[valid_from, valid_to)`, reference exactly one `price_revision` whose billing/tiers are immutable (lock is ledger-level metadata), and MUST NOT overlap another segment of the same timeline.
- Segment gaps MUST be allowed. An event is in an **Unpriced gap** only when the effective ledger scope has no covering segment: a covering upstream override wins, otherwise the global timeline applies, and only a global-timeline gap or a covering segment with a missing required rate yields `cost_usd = null`, never `0`.
- The last segment MAY have `valid_to = null`; the period before the first segment MUST NOT be extrapolated.
- Future segments MUST be allowed and MUST NOT affect the current price until their `valid_from`.
- `valid_from` and `valid_to` MUST be stored as UTC `timestamptz`; the UI MUST display the browser-local timezone at minute precision.
- The Web timeline editor and timeline PUT contract MUST expose each price segment's `valid_from` and an optional `valid_to`; an omitted `valid_to` is derived from the next segment's `valid_from`; the last segment remains open only when omitted. An explicit `valid_to` preserves an internal unpriced gap or a retained final end and MUST NOT overlap the next segment.
- Web price-start editing MUST use whole-hour boundaries: the start input, drag handles, and “从现在插入新价格” snap to the nearest/next whole hour. Historical starts already stored with finer precision remain readable; they are immutable by default.
- Historical segments MAY be rewritten only through an explicit `confirm_history=true` timeline PUT. That request MUST create a new timeline version, increment the target ledger's `pricing_version`, and enqueue a forced full-history recalculation with one child job per `(model, binding interval)` under the `重算全部历史（含改绑前）` confirmation (skipping events that resolve to another ledger); it MUST NOT additionally enqueue the automatic current-interval batch of REQ-PTL-002; the UI MUST require a separate confirmation and explain that imported history is not recalculated.
- Inputs: ledger scope key `(ledger_id, upstream_id|null)` and ordered segments with revisions.
- Outputs: a timeline that maps every covered instant to exactly one revision.
- covers: `../../prd.md#fr-20-价格管理`

### REQ-PTL-002

- Every effective timeline edit MUST create an immutable **Price timeline version** snapshot; the timeline MUST point to its current version.
- A write MUST carry `expected_version`; a mismatch MUST return `409` without changing segments.
- Insert MUST split the containing segment at the chosen instant and copy the adjacent revision; drag MUST move only the shared boundary of two adjacent segments; remove MUST delete the selected segment and merge the adjacent boundary so the preceding segment extends to the next start or becomes open.
- Editing a segment's prices MUST append or reuse an immutable price revision with the edited billing; reused revisions may retain their original source attribution.
- Editing the segment that covers "now" MUST default to splitting at now and changing only the new right-hand segment; changing the whole existing segment MUST require an explicit retroactive confirmation.
- A no-op save or a lock-only change MUST NOT create a timeline version or enqueue recalculation.
- Publishing a timeline version MUST be atomic, MUST write an audit fact, MUST increment the target ledger's `pricing_version`, and MUST enqueue the automatic recalculation batch for every bound model in the same transaction, except a `confirm_history=true` publish, which MUST enqueue only the forced full-history batch of REQ-PTL-001. The per-model counter is retired; see [`../price-ledger-binding/SPEC.md`](../price-ledger-binding/SPEC.md).
- Inputs: ledger scope key `(ledger_id, upstream_id|null)`, expected timeline version, edited segment set, confirmations.
- Outputs: new current timeline version, revision IDs, and recalculation batch ID.
- covers: `../../prd.md#fr-20-价格管理`

### REQ-PTL-003

- The **Billing model** MUST be `resolved_model` when non-null; only a null `resolved_model` MAY use `requested_model`. A present resolved model MUST NOT fall back to the requested model.
- Ingest MUST resolve the event-time ledger from `model_price_ledger_bindings` by `occurred_at` (never the model's current binding), then select the segment covering `occurred_at` in that ledger scope; a covering upstream override wins, otherwise the global timeline applies, and only a global-timeline gap or a covering segment with a missing required rate yields `cost_usd = null`. When no binding row covers `occurred_at`, the event MUST store `cost_usd = null` and be marked `ledger_unresolved`.
- Ingest MUST write the selected segment's `price_revision_id`; it MUST NOT add a per-row `priced_model` or `priced_version`.
- Imported usage (`source <> 'gateway'`) MUST be excluded from local repricing by default.
- `usage_events.price_revision_id` MUST remain the per-event pricing identity used to detect staleness.
- Inputs: usage event with `occurred_at`, `resolved_model`, `requested_model`, `upstream_id`, and token dimensions.
- Outputs: the event's cost and the exact price revision used, or an unknown cost when no segment covers the event.
- covers: `../../prd.md#fr-20-价格管理`, `../../prd.md#fr-22-模型管理与用量归因`

### REQ-PTL-004

- Recalculation MUST run asynchronously from a persistent queue with one running child job globally; all other child jobs MUST queue.
- A manual request MUST create one **Recalculation batch**. The default scope MUST create one child job per selected model over its current binding interval; the selector MUST support one model, multiple models, and all models, and `all_models` MUST snapshot the current model list at creation.
- An explicit `重算全部历史（含改绑前）` request MUST capture every binding interval of each selected model and fan out one child job per `(model, ledger interval)`, so events before the current `binding_effective_at` are repriced under the ledger that was in effect at their `occurred_at`; it MUST require the ledger-binding confirmation and write audit, and MUST NOT reprice events under a ledger they do not resolve to. Events still marked `ledger_unresolved` are selected only after an audited binding backfill gives them a covering interval; until then they stay `null` and MUST NOT be repriced under the current ledger.
- A child job MUST carry model, half-open time range, force flag, the target ledger's **Pricing version**, the captured binding interval, status, and per-segment results.
- A model ID with neither a `models` row nor any `model_price_ledger_bindings` row MUST return `422`; an ID retained only in binding history MAY host a full-history batch built from those retained intervals; a selected model with no gateway usage completes with zero scanned/updated counts; when a model is deleted after batch creation, its still-open child MUST be truncated at `released_at` and MUST finish over `[binding_effective_at, released_at)`; deletion MUST mark no child `superseded` and MUST NOT drop repricing for events in that interval; a full-history batch for a deleted model MAY be created from retained bindings.
- Automatic batches MUST be enqueued after any effective timeline change: global price save, upstream override create/update/remove, quote application, insert/remove/drag, and price edit, except a `confirm_history=true` publish, which MUST enqueue only the forced full-history batch of REQ-PTL-001. Lock-only changes, quote fetch, feature switches, and model creation MUST NOT enqueue.
- A child job MUST capture `ledger_id`, `binding_effective_at`, the next binding's effective instant, and the target ledger's **Pricing version** at enqueue, and MUST select candidate events by `resolved_model = :model OR (resolved_model IS NULL AND requested_model = :model)`, `occurred_at` in the job's range **and inside the captured binding interval**, `source = 'gateway'`, and event-time ledger resolution equal to the job's `ledger_id`. Events that resolve to another ledger MUST be skipped, never repriced under this job's ledger.
- For each event, the job MUST compute the expected segment and revision with the same precedence as ingest: the event's covering upstream override segment when present, otherwise the global segment, from the target timeline snapshot. It MUST update `cost_usd` and `price_revision_id` when the stored revision or cost differs from the expected value.
- When the expected revision is null, the default MUST preserve the stored cost; `force` MUST set cost and revision to null. A covering segment with a missing required rate also yields an unknown cost.
- Recalculation MUST NOT be one transaction. It MUST process bounded event batches with short transactions, advance a job-level cursor, and record scanned/updated/skipped/unknown counts on both the job and each recalculation segment result.
- A failure MUST NOT roll back completed event batches; the job is marked `failed`, completed segment rows keep their counters, and retry resumes from a reset cursor.
- A newer target-ledger **Pricing version** MUST supersede a queued or running child at the next batch boundary only when a newly enqueued job shares the same `model`, `ledger_id`, and captured binding interval, has `force` set or the same `force` flag as the superseded child, and its range fully covers that child's remaining range; a child whose captured binding interval or remaining range is not covered MUST continue. A superseded job is marked `superseded` and completed segment results are preserved.
- Automatic child jobs MAY be coalesced while pending only when they share the same `model`, captured `ledger_id`, binding interval and `force` flag and have overlapping or adjacent ranges; the merged job MUST pin the maximum captured **Pricing version**; manual child jobs MUST NOT be coalesced.
- Cancelling a batch MUST cancel pending children; a running child MUST stop at the next event-batch boundary.
- Inputs: model selection, range, force flag, target ledger pricing version, captured binding interval.
- Outputs: batches, child jobs, per-segment results, and updated usage costs.
- covers: `../../prd.md#fr-20-价格管理`, `../../prd.md#fr-22-模型管理与用量归因`

### REQ-PTL-005

- `GET /api/models` MUST return the segment covering now as `billing`; when no segment covers now, the billing values MUST be unknown and `pricing_gap` MUST be true.
- Model `billing_state` MUST expose the bound ledger's `pricing_version` and the bound ledger's **global scope's** `segment_count` (override timeline counts are reported separately), `effective_from` when a segment covers now, and `next_change_at` when a future segment exists, in addition to the current revision, source, lock, and timestamps; gap responses omit `effective_from`.
- `GET /api/price-ledgers/{ledger_id}/timeline?upstream_id={id}` MUST return the same current-segment and next-change fields for upstream overrides; the legacy `GET /api/prices` remains a model-keyed compatibility read, MUST resolve each row's ledger from the model's binding, MUST return `ledger_id` per row, and MUST omit rows whose model resolves to no binding ledger.
- The price timeline MUST be the authoritative read path for current and event-time pricing; `models.billing_revision_id` and `model_prices.price_revision_id` MUST become compatibility caches, not the source of event-time price selection.
- Core configuration and `/internal/v1` MUST remain unchanged.
- Inputs: ledger scope, current instant.
- Outputs: current segment, next change, pricing version, gap state, and recalculation status.
- covers: `../../prd.md#fr-20-价格管理`, `../../prd.md#fr-22-模型管理与用量归因`

### REQ-PTL-006

- A quote baseline MUST include the target ledger scope's timeline version, current segment revision, and source-mapping identity; any change MUST cause `409 stale_price_quote`. Ledger-scoped quoting and mapping identity are governed by [`../price-ledger-binding/SPEC.md`](../price-ledger-binding/SPEC.md).
- Applying a quote MUST create or reuse a revision and append or split a segment at the application instant, preserving future segments.
- Applying a quote whose price equals the current segment MUST NOT create a new revision or segment; it MUST record the application result.
- Locks MUST be ledger-level: the global timeline and every upstream override of one ledger share one lock. Timeline edits and quote application on a locked ledger MUST require explicit unlock confirmation; automatic sync MUST skip locked ledgers. See [`../price-ledger-binding/SPEC.md`](../price-ledger-binding/SPEC.md).
- An effective quote application that appends or splits a segment MUST write an audit fact and enqueue the automatic recalculation batch; an equal-price no-op MUST only record the application result.
- Inputs: quote run, selected quote IDs, reviewed quote IDs, force-locked flag.
- Outputs: applied timeline version, revision IDs, and recalculation batch.
- Supersession: 用户可见的价格更新入口由 [`../price-snapshots/SPEC.md`](../price-snapshots/SPEC.md) 定义；本节的报价应用、基线与时间轴写入继续作为该流程的内部契约。
- covers: `../../prd.md#fr-21-第三方价格获取与快捷同步`

### REQ-PTL-007

- Migration MUST build each profile's initial timeline from existing `price_revisions.created_at`, ordered per profile; adjacent revisions with identical billing MAY remain separate and are merged by readers. A live profile's latest segment MUST be open-ended; an override removed before migration keeps its history and closes immediately after its last revision.
- The period before the earliest revision MUST be an unpriced gap; phase-one revisions whose `created_at` is the migration time MUST NOT invent earlier history.
- Migration MUST NOT add columns to `usage_events` or backfill a per-row pricing version or billing model; legacy rows MUST be identified by stored revision mismatch.
- Deployment MUST NOT automatically enqueue a mass recalculation; a one-time manual "repair all history" batch MUST be available.
- Deleting a model MUST retain its `price_revisions` and historical timelines; deleting an upstream MUST retain that upstream's override timelines because historical usage may still need them. Timelines intentionally do not cascade with live model/upstream rows.
- Inputs: existing `price_revisions`, `models`, `model_prices`, `usage_events`.
- Outputs: initial timelines, retained revisions, and a manual repair path.
- covers: `../../prd.md#fr-20-价格管理`

### REQ-PTL-008

- The System → 模型 price section MUST show current price, next change, and pricing version.
- The timeline editor MUST be per ledger scope resolved from the entry point, with horizontal segment blocks, a now marker, gaps, future segments, zoom/pan, and draggable boundaries.
- Insert, remove, and drag MUST follow REQ-PTL-002; editing a segment's prices MUST open the existing price editor and support "from now" versus explicit retroactive edit.
- The editor MUST use draft/publish with unsaved-change protection and optimistic `expected_version` conflicts; past or locked edits MUST require confirmation and show the affected range.
- The editor MUST be keyboard-operable and MUST provide a table fallback on narrow screens.
- The recalculation dialog MUST support single, multiple, and all models, range, and force; the batch panel MUST show queue, progress, per-segment results, cancel, and retry.
- Saving a price change MUST show a non-blocking "已排队重算" notice.
- Inputs: ledger scope, segment edits, recalculation batch requests.
- Outputs: an observable timeline editor and recalculation panel.
- covers: `../../../DESIGN.md#系统--模型清单路由价格连续长列表`

### REQ-PTL-009

- `GET /api/usage/sources` MUST report `requests` as `sum(request_count)`, not `count(*)`.
- Breakdown grouping MUST order by `sum(request_count)`, not row count.
- The request list and detail MUST expose `request_count` and either label imported bucket rows as "小时汇总桶，代表 N 次请求" or default-filter them to `source='gateway'`.
- Attempt and latency averages MUST exclude imported rows whose `attempt_count` is a placeholder and whose latency fields are null.
- Imported rollup rows MUST continue to represent one `(hour, source)` bucket, not one request.
- Inputs: `usage_events` rows from gateway and imported sources.
- Outputs: analytics and request surfaces that distinguish bucket facts from single requests.
- covers: `../../prd.md#fr-9-用量与延迟核算`, `../../prd.md#fr-12-管理-web`

### REQ-PTL-010

- Every effective timeline version, timeline edit, quote application, recalculation batch/job terminal outcome, cancellation, and retry MUST write an audit fact; per-segment counters remain persisted on the segment rows.
- Timeline writes MUST use optimistic concurrency; quote application MUST recheck the baseline under transaction; recalculation MUST pin a target pricing version and MUST NOT hold a table-wide lock across segments.
- A superseded job MUST leave completed segment results intact and stop further work.
- Inputs: actor, ledger scope, timeline version, batch/job/segment identifiers, outcome.
- Outputs: audit facts and concurrency-safe state transitions.
- covers: `../../prd.md#fr-22-模型管理与用量归因`

## Verification

### VER-PTL-001

- Method: store and domain tests for half-open intervals, overlap rejection, gaps, open-ended last segments, future segments, and UTC/local conversion.
- covers: `REQ-PTL-001`
- Pass condition: no overlapping segment can be stored; an uncovered instant returns an unknown price; a future segment does not change the current segment; the last segment can be open-ended; the first segment does not extrapolate backwards.

### VER-PTL-002

- Method: store and HTTP tests for timeline versions, optimistic `expected_version`, insert/drag/remove, price edits, split-at-now, retroactive confirmation, no-op saves, and atomic enqueue.
- covers: `REQ-PTL-002`
- Pass condition: each effective edit creates exactly one version; a stale `expected_version` returns `409` and changes nothing; split-at-now preserves the old revision before now; retroactive edits require confirmation; no-op and lock-only saves create no version or batch; publishing writes one audit fact, increments the bound ledger's `pricing_version`, and enqueues one batch containing every bound model; a `confirm_history=true` publish enqueues only the forced full-history batch and no automatic current-interval batch.

### VER-PTL-003

- Method: ingest tests covering strict billing model attribution, event-time segment selection, upstream override precedence, gap behavior, revision writing, and imported exclusion.
- covers: `REQ-PTL-003`
- Pass condition: a non-null `resolved_model` never falls back to `requested_model`; the event-time ledger is resolved from the binding table and never from the current binding; an event before the current binding prices under the older ledger or, with no covering binding row, stores `cost_usd = null` and `ledger_unresolved`; an event outside every segment stores `cost_usd = null`; an override segment wins over the global timeline; the stored `price_revision_id` equals the selected segment's revision; an imported row is not repriced.

### VER-PTL-004

- Method: recalculation integration tests covering the single-worker queue, batch and child creation, single/multiple/all model selection, skipped reasons, revision comparison, gap and force behavior, per-segment results, retry, cancellation, restart, and supersession.
- covers: `REQ-PTL-004`
- Pass condition: only one child job runs at a time; a multi-model request creates one child per model under one batch; `all_models` snapshots the model list; unknown IDs return `422`; no-usage completes with zero counts and a deleted model's open child is truncated at `released_at` and finishes (no child superseded by deletion); only revision or cost mismatches are updated; a gap preserves the stored cost unless `force`; completed segments survive failure; a newer pricing version supersedes a pending child only when a newly enqueued job covers its captured binding interval, and an uncovered child continues; full history fans out one child per historical binding interval; a child skips events that resolve to another ledger; `ledger_unresolved` events stay `null` until an audited backfill, then a full-history job prices them; automatic batches enqueue for the listed changes, not for lock-only, quote-fetch, feature-switch, or model-create, and a `confirm_history=true` publish enqueues only the forced full-history batch; counts and the cursor advance and retry resumes; manual children never coalesce; coalesced children share the full key `(model, ledger_id, binding interval, force)`; a superseding job must share `model`, `ledger_id` and the captured binding interval and MAY differ in `force` only when the new job is forced; a cancelled batch stops pending children and lets the running child finish its current event batch.

### VER-PTL-005

- Method: HTTP contract tests for model and price responses, current segment selection, gap state, next change, pricing version, and pointer-cache behavior.
- covers: `REQ-PTL-005`
- Pass condition: `billing` is the segment covering now; a gap returns unknown billing with `pricing_gap=true` and omits `effective_from`; `next_change_at` is the next segment start; `pricing_version` equals the bound ledger's counter and `segment_count` equals that ledger's global-scope segment count (override counts reported separately); current revision, source, lock, and timestamps are present; override fields come from the ledger-scoped endpoint while the legacy `/api/prices` returns `ledger_id` on each model-keyed row and omits rows whose model resolves to no binding ledger; the core config and `/internal/v1` snapshot are unchanged; changing a compatibility pointer does not change event-time pricing.

### VER-PTL-006

- Method: price-sync tests for quote baselines, timeline-version mismatch, apply-at-now, future preservation, equal-price no-op, ledger locks, and automatic batch enqueue.
- covers: `REQ-PTL-006`
- Pass condition: a changed timeline version, current segment, or source mapping returns `stale_price_quote`; applying a quote splits at the application instant and preserves future segments; an equal price creates no revision or segment and enqueues no batch; a locked ledger requires confirmation; a successful effective apply writes one audit fact and one batch.

### VER-PTL-007

- Method: migration integration tests for timeline backfill from revisions, identical-revision merging, open-ended latest segment, pre-earliest gaps, no new `usage_events` columns, and deletion retention.
- covers: `REQ-PTL-007`
- Pass condition: each profile receives an ordered timeline; readers merge identical adjacent billing; a live profile's latest segment is open-ended and a removed override's history is closed; the period before the earliest revision is a gap; `usage_events` schema is unchanged; model deletion retains both revisions and timelines; upstream deletion retains override timelines.

### VER-PTL-008

- Method: Web component tests and visual evidence for the timeline editor, insert/drag/remove, draft/publish, optimistic conflict, recalculation dialog, batch panel, keyboard operation, and narrow-screen fallback.
- covers: `REQ-PTL-008`
- Pass condition: the editor renders current, next, gaps, and future segments; a drag cannot create an overlap; insert and remove follow the chosen semantics; past and locked edits show confirmation and the affected range; a stale version renders a conflict without losing the draft; the recalculation panel shows queue, progress, per-segment results, cancel, and retry; the layout remains operable with keyboard and at narrow width.

### VER-PTL-009

- Method: analytics store, HTTP, and Web tests for source request counts, breakdown ordering, bucket labels, gateway filtering, and attempt/latency exclusion.
- covers: `REQ-PTL-009`
- Pass condition: a rollup source reports `sum(request_count)`; breakdown rows are ordered by request count; the request list/detail labels a bucket with its request count or excludes it by default; attempt and latency averages exclude imported buckets.

### VER-PTL-010

- Method: audit and concurrency tests over timeline versions, quote application, recalculation transitions, cancellation, and retry.
- covers: `REQ-PTL-010`
- Pass condition: every mutation writes one audit fact with actor, target, and outcome; timeline and quote writes reject stale baselines; a running job does not hold a table-wide lock; supersession preserves completed segment results.

## Related ADRs

- [ADR 0034：价格重算用修订比对判定陈旧，不引入逐行价格版本](../../adr/0034-price-revision-comparison.md)
- [ADR 0035：模型归属更正原地改写事件并保留单表审计](../../adr/0035-audited-model-attribution-correction.md)
- [ADR 0038：模型归属更正使用异步费用重算](../../adr/0038-async-correction-recalculation.md)

## Visual Evidence

- None

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
- `../../adr/0034-price-revision-comparison.md`
- `../../prd.md#fr-20-价格管理`
- `../../prd.md#fr-21-第三方价格获取与快捷同步`
- `../../prd.md#fr-22-模型管理与用量归因`
- `../../prd.md#fr-9-用量与延迟核算`
- `../../prd.md#fr-12-管理-web`
- `../../../DESIGN.md#系统--模型清单路由价格连续长列表`
