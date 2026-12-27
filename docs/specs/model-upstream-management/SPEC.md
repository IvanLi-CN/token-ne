# 模型与上游管理

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: token-ne needs to discover models exposed by OpenAI-compatible upstreams, decide which global models each upstream may serve, resolve aliases through exact and Glob name routing, and manage prices without allowing discovery or external quotes to change production traffic implicitly.
- In scope: upstream model catalog synchronization, explicit import and binding, upstream allow/deny policy, exact and Glob model-name routing, global and upstream-scoped prices, third-party price quote review, configuration publication, usage attribution, and owner-facing management surfaces.
- Out of scope: OAuth account pools, non-OpenAI protocol translation, automatic health scoring, arbitrary remote price-source URLs, historical cost recalculation, and multi-tenant authorization.
- Supersession: 价格档案的共享与绑定、报价目标、匹配方式（`upstream_exact`/`model_exact`/`normalized`/`none`）与归一化条款、锁语义（含 `price_profile_locked` → `price_ledger_locked`）与价格编辑入口由 [`../price-ledger-binding/SPEC.md`](../price-ledger-binding/SPEC.md) 取代；`VER-MUM-003` 的 `normalized` 用例随之失效。价格更新的固定远程快照由 [`../price-snapshots/SPEC.md`](../price-snapshots/SPEC.md) 定义；本 spec 的 “arbitrary remote price-source URLs” 仍指管理员自定义 URL，内置价目表仍按发布期构建。本 spec 其余条款继续有效。

## Terms and Interfaces

- `System model` (界面「系统模型」): one entry of the user-configured global preset namespace; its `model_id` is what downstream requests and `/v1/models` use, and it owns enablement and the global default price.
- `Upstream model catalog`: the last successful discovery result from one upstream; catalog membership does not create a routable binding.
- `Upstream model`: the model ID an upstream really reports; the upstream receives it verbatim.
- `Upstream model binding`: the conversion from one system model to the model ID an upstream really reports, with its own switch. Within one upstream, a system model appears at most once, while one upstream model MAY serve multiple system-model bindings. The binding decides routing candidates and is the only source of the model name sent to the upstream; there is no second naming layer.
- `Binding group` (界面分组): the editor grouping of one upstream model's bindings; it is derived from rows that share `upstream_model_id` and is not a stored entity.
- `Preset creation on save`: a system model typed into a binding that does not exist yet is created disabled by the same save; nothing is created while the form is only being edited.
- `Model route rule`: an exact or Glob rule that resolves a requested model name to a system model. Each rule belongs to one route scope (global, or one upstream); upstream-scoped rules override global ones, and rules are tried in scope order.
- `Upstream model policy`: an upstream-level allow/deny filter over global model IDs; deny matches take precedence over allow matches.
- `Price profile` (legacy): a global default or upstream-scoped set of all billing token dimensions plus context tiers in USD per million tokens. The shared entity and binding are now **Price ledger** / **Price ledger scope**; see [`../price-ledger-binding/SPEC.md`](../price-ledger-binding/SPEC.md) and [`GLOSSARY.md`](../../../GLOSSARY.md).
- `Price quote` (ledger scope): a source-attributed price candidate for one ledger scope with an explicit source mapping; see [`../price-ledger-binding/SPEC.md`](../price-ledger-binding/SPEC.md).
- `Catalog sync mark`: the owner's recorded intent that one price-source catalog row keeps a global model present. It is independent of catalog discovery, global model existence, and model acceptance.
- `Model acceptance`: `Model.enabled`; whether the system serves the model to downstream `/v1` traffic. It is never inferred from a catalog sync mark.
- Interfaces: management API under `/api`, core configuration snapshots under `/internal/v1`, OpenAI-compatible downstream requests under `/v1`, and the System → 模型 list, route and price surfaces plus Upstreams.

## Requirements

### REQ-MUM-001

- The system MUST keep upstream model discovery separate from system models and upstream model bindings.
- Inputs: a successful OpenAI-compatible `GET /v1/models` response from one configured upstream.
- Outputs: an upserted catalog snapshot with first-seen, last-seen, sync, and stale metadata; no system model, binding, route, policy, or price is enabled implicitly.
- covers: `../../prd.md#fr-16-上游模型目录同步`

### REQ-MUM-002

- The system MUST preserve the last successful catalog snapshot when a synchronization attempt fails or returns an invalid response.
- Inputs: network failure, upstream HTTP failure, malformed JSON, duplicate model IDs, or invalid model fields.
- Outputs: an addressable sync run with terminal status and error details. A later successful sync marks formerly discovered items it omits as stale. Catalog reads expose the latest run separately from the last successful data. A batch request returns one `started` or `skipped` entry per non-`disabled` upstream and never fails because one upstream already has an active run.
- covers: `../../prd.md#fr-16-上游模型目录同步`

### REQ-MUM-003

- The system MUST require an explicit owner action to import a catalog item as a new global model or bind it to an existing global model.
- Inputs: a selected catalog item and an explicit target model ID.
- Outputs: one binding per system model within the upstream; a catalog item MAY be linked to multiple bindings. A newly created global model begins disabled. A new upstream binding carries the raw catalog ID and inherits the upstream's tier unless an explicit tier is chosen. Binding an existing binding preserves its upstream model ID and enablement. An update whose `capabilities_revision` is outdated fails with `409` and can be reconciled against the latest collection.
- The upstream form binds an upstream model (from the fetched list or typed) to a system model (from the system-model list or typed). A new row MUST use `tier=null` so it inherits the upstream's current tier; it does not start disabled. A new row's system model defaults to an exact normalized ID match, or to a unique provider/date-canonical match only when any dates present on both IDs agree. Ambiguous, differently dated, or absent candidates MUST NOT be auto-selected; the owner can choose an existing model or explicitly keep the typed upstream ID as a new system model. A new system model is created disabled at save time. The selector lists configured system models, supports fuzzy ranking, and marks unavailable or already-used models as warnings. Either side empty blocks the save. Within one upstream the system model is unique: a save whose bindings reuse a system model MUST be blocked before the request, both rows of a conflicting pair MUST be marked `绑定冲突` with a short `系统模型重复` label that never repeats the shared ID (five duplicates stay one line), the full rule in a hover tooltip, and a jump that scrolls to and flashes the other row, and the system-model options already used by another row MUST name their holder. Reusing an upstream model ID across bindings is valid and MUST NOT be reported as a conflict. A `422` whose `details[].path` is `models[i].upstream_model_id` or `models[i].model_id` MUST render on row i, mark that row invalid and scroll it into view, in addition to the block-level error list that keeps the server path and request ID. A name taken by a route rule fails as a field error without creating anything.
- Compatibility: every upstream response provides the current `capabilities_revision`, and every update request must supply it. There is no phase-one payload branch.
- covers: `../../prd.md#fr-17-模型导入与绑定管理`

### REQ-MUM-004

- The system MUST evaluate each upstream model policy against the resolved global model ID using full-string Glob matching, with deny matches taking precedence over allow matches.
- Inputs: `default_action`, allow patterns, deny patterns, and a resolved global model ID.
- Outputs: an allow or deny decision; policy decisions never create missing bindings. An upstream with no stored policy row is equivalent to `default_action=allow` with empty lists and MUST NOT inherit a policy from a previous snapshot.
- covers: `../../prd.md#fr-18-上游承接策略`

### REQ-MUM-005

- The system MUST resolve a requested model name to one and only one system model before checking downstream model permissions and selecting candidates.
- Inputs: the requested name, the enabled route rules of the request's upstream scope, and the enabled global route rules.
- Outputs: `requested_model`, `resolved_model`, and the upstream set the binding step later narrows. Resolution tries each upstream's scope in ascending `upstream_id` order, in that scope's stored order, and locks the first matching upstream; when no scope matches it tries the global scope's stored order, and when neither matches it falls back to the system model ID before `404`. Ascending `upstream_id` between scopes is a deterministic tie-break, not a priority. A matching scoped rule whose upstream has no serving enabled binding fails the request with `503` instead of falling back. There is no exact-before-Glob tier, and a system model ID no longer short-circuits resolution. Route Glob patterns use the same restricted language as policies (only `*` and `?`, case-sensitive, brackets, braces, backslash, and control characters rejected). Downstream key permission passes when either the requested name or the resolved system model is allowed, so allowing a public model name survives a route redirect while allowing only the target still permits aliases. `/v1/models` lists system model IDs.
- Uniqueness: the system MUST NOT impose a machine uniqueness or overlap constraint on route patterns. Identical or overlapping patterns are allowed within a scope and are decided by order; the surface may warn but MUST NOT block the save. A pattern equal to an existing system model ID is not a conflict.
- Catalog visibility: `/v1/models` and `/v1/models/{model}` MUST list a system model only when the key explicitly allows its own `model_id`, its own `model_id` resolves to an enabled system model, and that resolved model has at least one routable candidate; every advertised ID remains callable by its own name.
- Order: the surface MUST let the owner drag rules within a scope, and one reorder MUST submit the whole scope's new order atomically through `POST /api/model-routes/reorder` with `{upstream_id, route_ids}`; a partial order after a failure is forbidden. Create appends to its scope's end and update never moves a rule, so `position` is written only by reorder. Because positions turn sparse after a non-tail delete, a reorder MUST clear the scope's current maximum rather than the submitted count before rewriting `0..n-1`.
- Scope is immutable: an update that names a different `upstream_id` MUST be rejected with a `422` on that field instead of silently moving the rule, which would leave a gap in the source scope and could collide in the target outside that scope's lock.
- covers: `../../prd.md#fr-19-模型名称路由`

### REQ-MUM-006

- The system MUST select a candidate only when the global model, upstream, binding, and upstream policy all allow the request.
- Inputs: a resolved system model, routable upstreams (`primary`/`standard`/`last_resort`), bindings, and policy decisions.
- Outputs: candidates in **Upstream tier** then stable `upstream_id`/`upstream_model_id` order, or `503 no_upstream_available`; `blocked` and `disabled` never become candidates. Request-level **Recent upstream** and **Affinity rank** may reorder the eligible set later. A route rule MUST NOT target a raw upstream model without a binding. Billing, candidate selection and usage attribution follow the resolved system model, never the upstream model ID; downstream key permission accepts the requested name or the resolved system model.
- covers: `../../prd.md#fr-19-模型名称路由`

### REQ-MUM-007

- The system MUST treat the price timeline as the authoritative source for current and event-time pricing. `models.billing_revision_id` remains a compatibility cache written by rebind and publish transactions; `model_prices` is removed after migration per [`../price-ledger-binding/SPEC.md`](../price-ledger-binding/SPEC.md). The segment covering `occurred_at` (override first, otherwise global) selects the price. A missing segment yields unknown cost. `null` means unknown and `0` means free.
- The ledger scope MUST price every token dimension providers bill: uncached input, cache reads, cache writes, image input, cached image input, image output, audio input, audio output, reasoning and output. A provider context tier replaces the base rates once the prompt reaches its threshold; dimensions a tier omits keep the base rate. Usage events carry the matching token counts; reasoning without its own rate bills at the output rate, and a dimension with tokens but no price makes the cost unknown rather than zero.
- Inputs: resolved global model, selected upstream, ledger scope, and usage token details.
- Outputs: a cost calculated with the effective ledger scope for the new event. Historical recalculation and timeline-based selection are governed by [`../price-timeline/SPEC.md`](../price-timeline/SPEC.md); this requirement keeps ledger-scope contents and scope precedence; lock semantics are governed by [`../price-ledger-binding/SPEC.md`](../price-ledger-binding/SPEC.md).
- Compatibility: every model response includes `billing_state` with the current revision read from the timeline at read time (the revision covering now, or `null` when no segment covers now; the stored `models.billing_revision_id` snapshot MUST NOT be treated as current) and lock state; when no segment covers now the response sets `pricing_gap=true`. The phase-two migration backfills one `scope=global`, `source=manual`, `locked=false` revision per existing model; the price-timeline migration then rebuilds each ledger scope's ordered timeline from existing `price_revisions.created_at`, leaving adjacent identical-billing revisions as separate segments for readers to merge, leaving a live profile's latest segment open-ended, closing a removed override after its last revision, and preserving an unpriced gap before the earliest revision. Creating a new model by the manual form or a catalog install creates the initial timeline version, an open-ended segment covering creation time, and one revision in the same transaction; an upstream-preset or inline-ledger creation instead follows `REQ-PLB-001` and creates an unpriced gap until the first segment is saved; re-creating a previously deleted model ID reuses the retained unarchived ledger without rebuilding a priced segment, keeps an unpriced gap when no segment covers the creation instant, and MUST NOT delete future segments (they may still serve other bound models). `billing_state.price_revision_id` is non-null at migration completion, but a later timeline edit may leave "now" in an unpriced gap and return `pricing_gap=true`.
- covers: `../../prd.md#fr-20-价格管理`

### REQ-MUM-008

- The system MUST treat third-party price synchronization as a reviewable quote workflow rather than an unconditional overwrite.
- Inputs: a controlled price source, source-attributed quotes, explicit scope mappings, and a selected set of changes.
- Outputs: a diff containing current value, proposed value, source, source mapping identity `(source_id, source_model_id)`, and conflict state for internal quote generation; the user-visible approval surface lists only unambiguous synced candidates, while conflicts, missing source rows, and ambiguous prices are excluded from selection. Mapped quotes may be batch-applied; missing or unchanged source rows preserve existing prices, and locked ledgers are not overwritten by ordinary sync. The only match method is `explicit`; name matching and `normalized` are retired by [`../price-ledger-binding/SPEC.md`](../price-ledger-binding/SPEC.md).
- Concurrency: every quote captures the target ledger scope's current segment revision, price timeline version, and explicit source mapping identity `(source_id, source_model_id)` at generation; a null revision means the scope had no current segment (timeline version also null), or it was in an unpriced gap (timeline version non-null). Applying a quote whose target revision, timeline version, or source mapping changed since generation MUST fail without modifying current prices; see [`../price-ledger-binding/SPEC.md`](../price-ledger-binding/SPEC.md) and [`../price-timeline/SPEC.md`](../price-timeline/SPEC.md).
- Supersession: 用户可见的“获取报价”入口由 [`../price-snapshots/SPEC.md`](../price-snapshots/SPEC.md) 的远程快照手动批准流程替换；本节报价匹配、基线校验与时间轴写入继续作为该流程的内部契约。
- covers: `../../prd.md#fr-21-第三方价格获取与快捷同步`

### REQ-MUM-009

- The system MUST attribute each usage event to the requested name, resolved global model, selected upstream model name, upstream, and applied price revision when those values exist.
- Inputs: a routed request and its terminal usage event.
- Outputs: an event fact that preserves routing and pricing context without storing request or response bodies; an administrator MAY correct the current model attribution through [`../model-attribution-correction/SPEC.md`](../model-attribution-correction/SPEC.md), which preserves the original values in a durable correction audit.
- Supersession: the “immutable event fact” clause is amended only for audited model attribution corrections; a correction rewrites `resolved_model` and queues asynchronous pricing recalculation for `cost_usd` and `price_revision_id` per [`../model-attribution-correction/SPEC.md`](../model-attribution-correction/SPEC.md), while `requested_model`, `upstream_model`, token counters, time, upstream, source, and every other usage fact remain immutable.
- covers: `../../prd.md#fr-22-模型管理与用量归因`

### REQ-MUM-010

- The system MUST publish second-phase routing and policy semantics only to core instances that advertise the required protocol capabilities and schema range.
- Inputs: core meta capabilities and a configuration snapshot containing route rules or upstream policies.
- Outputs: compatible instances receive the snapshot; incompatible instances remain out of traffic rather than silently ignoring routing or policy semantics. Price source, price quote, and price revision facts remain control-plane responsibilities.
- covers: `../../prd.md#fr-23-配置发布与兼容性`

### REQ-MUM-011

- The system MUST record an audit event for every second-phase management mutation and require explicit confirmation for price-lock changes.
- Inputs: catalog sync, import or bind, policy replacement, route rule change, price quote fetch, quote apply, ledger timeline publish, and ledger lock or unlock.
- Outputs: an audit fact with actor, action, target, and outcome; applying a quote to a locked ledger or changing a ledger's lock MUST require separate confirmation that is visible in the audit.
- covers: `../../prd.md#fr-22-模型管理与用量归因`

### REQ-MUM-012

- The system MUST expose the second-phase management surfaces with observable state, not only write endpoints.
- Inputs: catalog sync results, catalog bindings, upstream policies, route rules and previews, price ledgers and quote runs.
- Outputs: the System → 模型 list renders acceptance as a switch, shows binding counts and deletion gated by binding references; the same page's route section shows the global route list with a drag handle and preview results; its price section shows the bound ledger summary (ledger name, current price, lock state) per [`../price-ledger-binding/SPEC.md`](../price-ledger-binding/SPEC.md); the internal price-run API distinguishes `stale_price_quote`, `quote_review_required`, `price_ledger_locked`, and `quote_not_applicable` with distinct next actions; Upstreams shows the latest sync state, stale items, a binding list grouped by upstream model (each group naming the upstream model once, with one system-model row carrying its own selector, switch, and delete control), that upstream's own route rules in a drag-reorderable list, and the effective policy; no weight control appears on that surface; the System → 访问密钥 model picker marks models whose own name is redirected by an enabled route rule with the resolved target.
- covers: `../../prd.md#fr-22-模型管理与用量归因`

- Supersession: 用户可见的价格更新入口由 [`../price-snapshots/SPEC.md`](../price-snapshots/SPEC.md) 的远程快照手动批准流程定义；本节的 current/proposed/base/rejection 事实保留为内部 API 契约，不再要求独立用户可见审核面。

### REQ-MUM-013

- The system MUST expose the controlled price-source catalog within the System → 模型 price-source card, whose per-row sync switch installs rows as global models without making turning it off destructive.
- Inputs: a controlled source ID, an optional name query, a vendor filter, and per-row switch actions, including a dragged run of them.
- Outputs: rows carrying the source model ID, vendor, release and deprecation dates, the ten prices, the target global model ID, whether that model exists, and whether the row is marked synced; rows are returned in the embedded dataset order, and filtering preserves that order. Turning a switch on persists the sync mark and ensures the global model exists: it creates a disabled model with its initial `source=price_source` revision in one transaction, or reports `created` or `exists`; an existing model is never overwritten. Route patterns no longer reserve names, so no install is rejected for a name a rule matches; `conflict` remains only for a `source_model_id` absent from the embedded dataset, and that row is skipped without touching the rest of the batch. Turning it off clears only the mark: nothing is deleted, repriced, or disabled. A displayed switch is on exactly when the mark is set and the target global model exists. One dragged run submits one batch request and reports one outcome per row. Catalog refresh and filtering never change a model's price, acceptance, or the mark.
- covers: `../../prd.md#fr-24-价格源模型目录`

### REQ-MUM-014

- The system MUST keep model acceptance and global model deletion independent from catalog sync marks.
- Inputs: an acceptance change, a deletion request, and catalog rows whose target global model ID matches.
- Outputs: acceptance is the model's own `enabled` value, changed on the System → 模型 list surface and never written by the catalog; deleting an unreferenced model removes the model row and releases its binding while the ledger, revisions, timelines and binding history remain; every sync mark is left stored as-is, so the matching catalog row renders off because the model is absent. A later catalog refresh does not recreate a model from a mark; turning the switch on again is the only path that restores it. Deleting a model that upstream bindings still reference fails without changing the model or any catalog row, and the failure names the blocking upstream models.
- covers: `../../prd.md#fr-17-模型导入与绑定管理`

### REQ-MUM-015

- The Upstreams form MUST make a model-list fetch observable and actionable, with the returned IDs selectable in a multi-select dropdown rather than rendered as a separate result list.
- Inputs: the current `base_url`, `auth_style`, typed or saved credential, and the `POST /api/upstreams/models/fetch` response.
- Outputs: on success, the returned IDs become options of the `上游模型 ID` multi-select dropdown and the title shows three status segments: bound, missing-from-upstream (upstream models present in local bindings but absent from the fetched list), and upstream total; each segment renders icon + label + value when space allows, collapsing to icon + value in a narrow container. Already-bound upstream model IDs are excluded from the options and counted once in the bound count regardless of how many system models they serve; after a fetch, the options MUST be exactly the unbound IDs from that fetched response and MUST NOT include unrelated system-model presets, so available options plus the bound count equal the upstream total. Fetched options carry no redundant provenance note; real constraints (disabled, already used) get a warning-colored note, and a same-name system model that saving would create gets a distinct informational note. The trigger renders the staged selection as removable chips; hovering a chip reveals its remove icon. The popover places an auto-focused search field at its top and keeps focus there across consecutive choices. The Add button adds the staged selection (or all fetched-unbound IDs when nothing is selected) and displays `添加全部`, `添加 N 个` for 1–9 selections, or `添加多个` for more than nine, with width reserved for `添加 9 个`; manual typed IDs still create an upstream-model group with one binding row. A zero-length result renders the shared `Alert` component's warning variant (`未获取到模型`), the pre-fetch idle state keeps a concise inline prompt, and an empty binding list renders the shared compact `EmptyState` with its large illustration and a next-step sentence. A failure renders a block-level alert below the selector row with the server message; success and loading use a global toast, and the fetch button is icon+text and enters a disabled loading state while fetching. Changing the base URL or credential invalidates the result; a refetch in flight or a failed refetch keeps the last successful list instead of falling back to system presets. A failed save MUST preserve the server `code`/`message`/`details`/`request_id`; it MUST NOT be replaced by a client-invented message. Because missing system models are created before the upstream write, a rejected upstream write MUST name the disabled models it already created and refresh the model list, so a retry only creates the remainder and never collides on an existing model. An empty `base_url` renders a visible error alert and focuses the field instead of a silent no-op.
- covers: `../../prd.md#fr-7-上游管理-api`

### REQ-MUM-016

- The system MUST allow one upstream model to serve multiple system models within the same upstream while keeping each system model unique per upstream.
- Inputs: an upstream's full binding set, including rows that repeat `upstream_model_id` with different `model_id` values.
- Outputs: every row is an independent binding with its own enable switch; the upstream receives the row's `upstream_model_id` verbatim; permissions, billing, usage attribution, and affinity remain keyed by the resolved system model. A save that repeats a system model within the upstream fails with `422` and creates no binding; a repeated upstream model ID is accepted.
- Catalog: one catalog item MAY be linked to multiple bindings; catalog reads expose the bound system-model IDs as `bound_model_ids`. Importing it for another system model adds that binding; importing it for a system model already bound to a different catalog item still fails with `409`.
- Editor: the binding list groups rows by upstream model. Each group names the upstream model once and exposes one selector, enable switch, and delete control per system-model binding; adding another system model appends a row inside the group and MUST NOT create a second group with the same upstream model; an appended row is prefilled with the same-name system model only when that system model is not already bound in this upstream, and is otherwise left empty with the selector focused. The model-list multi-select continues to exclude upstream models already present as groups. A group disappears when its last binding is deleted. Binding-level states render on the affected row; the group header carries only upstream-level state.
- Compatibility: a snapshot that repeats `(upstream_id, upstream_model_id)` across bindings requires the optional core capability `upstream_multi_binding`; the publisher MUST NOT send it to a core that does not declare the capability, and the management write or catalog import MUST fail with `409` while any serving core lacks it. Core validation MUST accept repeated upstream model IDs and continue to reject repeated system models.
- Rate limit: 429 cooldown is keyed by `(upstream_id, upstream_model_id)`, so system models sharing an upstream model share the cooldown.
- covers: `../../prd.md#fr-17-模型导入与绑定管理`

## Verification

### VER-MUM-001

- Method: catalog synchronization contract tests covering successful upsert, failed-run lookup, stale marking, unique explicit bindings, batch fan-out with one busy and one idle upstream, full-collection save racing with an import, active-run rejection, and expired-run fencing.
- covers: `REQ-MUM-001`, `REQ-MUM-002`, `REQ-MUM-003`
- Pass condition: an upstream-row lock admits one active run. A concurrent sync is rejected; lease expiry fences the old worker so a late result cannot change the catalog or stale state. Failed runs preserve the last successful catalog and routable state. A successful sync adds catalog rows while `/v1/models`, candidates, route rules, and policies are byte-identical before and after. Imported new system models and bindings start disabled, and the binding carries the raw catalog ID as its upstream model; binding an existing binding leaves its upstream model ID and enablement unchanged. A batch sync returns `skipped` for the busy upstream and `started` for the idle one.

### VER-MUM-002

- Method: routing decision tests covering upstream-scope override and global fallback, in-scope order precedence over pattern breadth, duplicate and overlapping patterns decided by order, restricted Glob rejection, atomic reorder rollback, downstream permissions, policy precedence, candidate filtering, and effective upstream model IDs.
- covers: `REQ-MUM-004`, `REQ-MUM-005`, `REQ-MUM-006`
- Pass condition: every accepted request has one resolved system model and only eligible candidates; unhandled or disallowed requests fail before an upstream call. An upstream-scoped rule beats the global rule for the same name, unmatched names still resolve through the global scope, the earlier rule in a scope wins even when a later one matches more narrowly, duplicate patterns save without conflict, and an invalid Glob pattern is rejected with a field path. Between two matching upstream scopes the lower `upstream_id` wins; a scoped hit whose upstream serves no binding fails with `503` instead of using the global rule. Preview matches the data plane, including the system-model-ID fallback that reports no matched rule. A reorder still succeeds after a non-tail delete left a gap, and an update that changes `upstream_id` is rejected.

### VER-MUM-003

- Method: price synchronization and usage-ingestion tests covering scope precedence, ledger-level locks, explicit-mapping quotes, missing quotes, partial and repeated apply, atomic apply, and price revision plus ledger timeline version attribution. Name matching and `normalized` are retired by [`../price-ledger-binding/SPEC.md`](../price-ledger-binding/SPEC.md).
- covers: `REQ-MUM-007`, `REQ-MUM-008`, `REQ-MUM-009`
- Pass condition: explicitly mapped quotes are batch-applicable. `OpenAI/GPT_4o` no longer matches `gpt-4o` by name; name matching and `normalized` are retired, and quotes exist only for scopes with an explicit source mapping. Conflicting quotes cannot apply before per-quote review; quotes cannot apply if their target scope revision or timeline version changed since generation (including a scope that gained its first published version, a timeline-version-only change without a current-revision change, and a gap baseline whose current segment has gained a price); a quote generated during a gap still applies when the current segment remains a gap; and a locked ledger requires separate confirmation. Two applies of one run append their revision IDs instead of overwriting the earlier batch. Any non-null current-price compatibility pointer must reference a revision of the same ledger with `billing_revision_scope = 'global'`. Each successful phase-two event retains requested model, resolved global model, upstream model, upstream ID, and the price revision used at ingestion; only a null `resolved_model` uses `requested_model`; a non-null `resolved_model` is never replaced except through the audited model attribution correction path, which may rewrite `resolved_model`, `cost_usd`, and `price_revision_id` while preserving the original values in the correction batch; and a missing segment yields a null cost with a warning without dropping the event. Missing quotes preserve configured prices; quote application itself does not rewrite existing event costs, while the enqueued recalculation follows the price-timeline spec.

### VER-MUM-004

- Method: protocol compatibility fixtures with and without the second-phase core capabilities, plus negative fixtures for a non-empty route or policy array with the feature absent or false, duplicate policy `upstream_id`, dangling references, an illegal Glob pattern, and an unknown field in a route or policy object.
- covers: `REQ-MUM-010`
- Pass condition: a core that cannot enforce the requested route or policy semantics is not admitted to receive traffic, and both publisher and core reject every negative fixture with `422` and `error.details[].path`.

### VER-MUM-005

- Method: audit-fact and confirmation tests over catalog sync, import or bind, policy replacement, route rule change, quote fetch, quote apply, ledger timeline publish, and ledger lock or unlock.
- covers: `REQ-MUM-011`
- Pass condition: every mutation writes one audit fact with actor, action, target, and outcome; applying a quote to a locked ledger or changing a ledger's lock without the separate confirmation is rejected and leaves prices unchanged; the accepted path records the confirmation.

### VER-MUM-006

- Method: Web component tests plus visual evidence for the System → 模型 list, route and price surfaces plus Upstreams.
- covers: `REQ-MUM-012`, `REQ-MUM-016`
- Pass condition: every binding group renders its upstream model once and each row renders its system model; a half-filled item blocks saving, an item whose system model is missing renders unavailable, and saving creates that missing disabled preset; duplicate patterns render an advisory instead of blocking the save; a reorder submits the scope's complete id list in one request; a preview reports a system-model fallback as resolved with no matched rule and only renders 404 for a name that resolves to nothing; an upstream without a policy renders `allow` with empty lists; a catalog view renders the latest run state and stale markers; the price-snapshot drawer renders current and proposed values; the internal price-run API records the base revision and returns each rejection code with its mapped next action; a locked ledger requires the confirmation step before the mutation is sent. No surface names a model mapping or shows weight or priority.

- Supersession: 用户可见的价格更新确认面由 [`../price-snapshots/SPEC.md`](../price-snapshots/SPEC.md) 的确认抽屉接管；本节的 price-run 事实与拒绝码验证保留为内部 API 契约。

### VER-MUM-007

- Method: store integration tests over the embedded snapshot, HTTP contract tests for the catalog list, install and unsync endpoints, and Web component tests for filtering, single and dragged switch runs.
- covers: `REQ-MUM-013`
- Pass condition: the catalog reports vendors and dates; a name query and a vendor filter narrow the rows and preserve the embedded dataset order; switching two rows on creates two disabled models each with an initial revision and one response; switching an existing row on reports `exists` without touching its price or acceptance; switching a row off keeps the model, its price revision and `enabled` unchanged and only clears the mark; a displayed switch is off when the mark is set but the model is absent; a name already held by an existing model reports `exists` and creates nothing.

### VER-MUM-008

- Method: store and HTTP tests over acceptance and deletion, plus Web tests for both switches.
- covers: `REQ-MUM-014`
- Pass condition: toggling acceptance changes only `Model.enabled` and leaves catalog marks and displayed switches unchanged; deleting an unreferenced model makes the catalog row render off without writing the mark; a catalog refresh does not recreate the deleted model; deleting a model that upstream bindings reference returns the conflict naming the blocking upstream models and changes neither the model nor the catalog row.

### VER-MUM-009

- Method: Web component tests over the upstream editor plus the `upstreams-new`/`upstreams-edit` demo scenes and their `model-fetch`/`list-empty`/`fetch-empty`/`fetch-error` presets.
- covers: `REQ-MUM-015`, `REQ-MUM-016`
- Pass condition: after a successful fetch of two names, the status segments read `已绑定 0` / `上游缺少 0` / `上游总数 2`, and the picker exposes exactly the two fetched IDs with no system-only presets, both names are selectable in the multi-select popover, which starts with a focused search field; and no separate returned-model list exists; selecting one changes the Add button to `添加 1 个`, selecting both changes it to `添加 2 个`, and more than nine selections show `添加多个` with reserved width; adding creates one upstream-model group with one binding row per selected ID and updates the bound segment; a local upstream model absent from the fetched list increments `上游缺少` once regardless of its binding count; an already-bound ID is excluded; the idle result area renders the concise `还没有获取模型列表` prompt; an empty bound list renders the shared compact `EmptyState` with `empty-art` and `还没有绑定上游模型`; a zero-length response renders the shared warning `Alert` with title `未获取到模型` and the `上游返回了 0 个模型` explanation; a 502 renders a block-level alert below the selector row; success and loading show a global toast, and the fetch button shows a disabled loading state; changing the base URL hides the previous result; clicking fetch with an empty base URL renders a field error. The demo scene is route-addressable at `/upstreams/new`; its `model-fetch` preset opens the prefilled create page with the seeded chip and dropdown, and the mock route records no simulated mutation. The `fetch-empty` preset seeds the empty `未获取到模型` state, while the `list-empty` preset seeds the idle `还没有获取模型列表` state; switching between them immediately rewrites the page's fetch area without changing the edit scene's saved upstreams.

### VER-MUM-010

- Method: Web component tests over the upstream editor with duplicate bindings, a `422` naming `models[i].*`, a failed system-model creation, and a rejected upstream write after creation.
- covers: `REQ-MUM-003`、`REQ-MUM-015`、`REQ-MUM-016`
- Pass condition: two rows bound to the same system model render `绑定冲突` with `系统模型重复` on both rows, without naming the shared model, mark both selectors `aria-invalid`, and a save issues no request and shows `绑定冲突`; an option already used by another row names its holder; a `422` with `models[1].model_id` renders on row 2 and the block-level list still shows `models[1].model_id` and the request ID; a failed system-model creation shows the server message instead of a client-invented one and states that the upstream was not saved; a rejected upstream write after creating a model names that model under `上游未保存`, refreshes the model list, and a second save creates nothing new; two rows sharing an upstream model ID render as one group without a conflict, while a duplicate system model across two groups still marks both rows and blocks the save.

### VER-MUM-011

- Method: migration and store integration tests over repeated upstream model IDs, HTTP contract tests for the upstream save and catalog import, and core snapshot fixtures with and without `upstream_multi_binding`.
- covers: `REQ-MUM-016`
- Pass condition: the database accepts `(upstream, gpt-4o, model-a)` and `(upstream, gpt-4o, model-b)` and rejects a second binding for `model-a` in the same upstream; `PUT /api/upstreams/{id}` accepts both rows, and a repeated system model returns `422` without writing; importing one catalog item for a second system model creates two bindings, while importing it for a system model already bound to a different catalog item still returns `409`; a save or catalog import that would create a repeated upstream model returns `409` while any serving core lacks `upstream_multi_binding`, and succeeds once every serving core declares it; a snapshot repeating `(upstream_id, upstream_model_id)` is accepted by a core declaring `upstream_multi_binding` and refused for one that does not; the down migration fails with a clear error while repeated upstream model bindings exist.

### VER-MUM-012

- Method: Web component tests over the upstream editor plus core rate-limit tests.
- covers: `REQ-MUM-016`
- Pass condition: the binding list renders one group for an upstream model with two system-model rows; appending a third row keeps one group, and deleting the last row removes the group; the fetch picker excludes an upstream model already present as a group; a duplicate system model across two groups marks both rows `绑定冲突` and blocks the save, while two rows sharing an upstream model ID do not conflict; a 429 recorded for one system model cools another system model that shares the same upstream model.

## Related ADRs

- [ADR 0014：目录、路由、策略与价格作用域分离](../../adr/0014-model-upstream-management-boundaries.md)
- [ADR 0015：目录同步标记与模型接受、删除分离](../../adr/0015-catalog-sync-mark-vs-model-acceptance.md)
- [ADR 0017：上游模型绑定取代名称覆盖名](../../adr/0017-upstream-model-bindings.md)
- [ADR 0018：路由按作用域覆盖，顺序即语义](../../adr/0018-scoped-route-order.md)
- [ADR 0035：模型归属更正原地改写事件并保留单表审计](../../adr/0035-audited-model-attribution-correction.md)
- [ADR 0038：模型归属更正使用异步费用重算](../../adr/0038-async-correction-recalculation.md)
- [ADR 0050：一个上游模型可服务多个系统模型](../../adr/0050-upstream-model-serves-multiple-system-models.md)

## Visual Evidence

![创建上游独立页面：连接与路由、模型绑定、请求设置分区在宽屏双列排列，底部保存操作固定](./assets/upstream-model-fetch.png)

![获取模型空结果：独立创建页面中的模型绑定区域显示未获取到模型提示](./assets/upstream-model-fetch-empty.png)

![列表空结果：独立创建页面中的模型绑定区域显示还没有绑定上游模型](./assets/upstream-model-list-empty.png)

![获取模型失败：下拉选择器行下方显示块级 alert，包含“获取模型列表失败”和服务器错误摘要](./assets/upstream-model-fetch-error.png)

![多选 chip 与计数按钮：选择两个后选择器本体显示可移除 chip，右侧按钮显示“添加 2 个”](./assets/upstream-model-multiselect.png)

![三段状态 chip：宽度足够时显示图标+文字+值](./assets/upstream-model-binding-summary.png)

![上游总数 2 时，下拉只有本次返回的两个候选，不混入系统模型预设](./assets/upstream-model-options-match-total.png)

![系统模型选项按语义着色：“将新建”为蓝色提示，“已被其他项使用”“已停用”为警告色](./assets/upstream-model-system-options.png)

![窄容器下三段状态 chip 仅保留图标+值](./assets/upstream-model-binding-summary-narrow.png)

![多选弹层：搜索框固定在顶部并自动聚焦，选项支持连续多选](./assets/upstream-model-multiselect-open.png)

![绑定冲突：两行复用同一个系统模型，两行都标红并可跳到对方；保存前即被阻止](./assets/upstream-model-binding-conflict.png)

![被占用的系统模型在选项里指名占用者](./assets/upstream-model-binding-conflict-option.png)

![系统 → 模型 · 清单：主导航不再有 Models/Prices，系统子导航新增模型及清单/路由/价格锚点](./assets/system-models-list.png)

![系统 → 模型 · 路由：锚点定位到全局模型路由卡片；上游作用域仍在上游设置分区维护](./assets/system-models-routes.png)

![系统 → 模型 · 价格：同一页面的价格区，含价格同步开关、价格源、价格档案与报价入口](./assets/system-models-prices.png)

![一个上游模型服务多个系统模型：atlas-1 组内首行保留上游模型列，追加行只保留系统模型选择、开关和删除；首行上游模型列右侧的加号按钮悬浮显示「添加系统模型到 <上游模型 ID>」](./assets/upstream-multi-binding.png)

![访问密钥模型多选：被名称路由重定向的模型在选项旁标注解析目标](./assets/access-key-model-route-hint.png)

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
- `../../prd.md`
- `../../api.md`
- `../../architecture.md`
- `../../protocol.md`
- `../../../GLOSSARY.md`
