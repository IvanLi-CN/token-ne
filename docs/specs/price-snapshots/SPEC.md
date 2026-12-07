# 远程价格快照与手动价格更新

> 本文件是主题需求契约。当前实现事实、覆盖与 rollout 见 `IMPLEMENTATION.md`；生命周期、替换与兼容性见 `HISTORY.md`。

## Context and Scope

- Context: 内置价目表是随服务版本发布的只读数据集，无法在运行时反映远程价格变化。所有者需要一个独立的远程价格快照来快速设置模型价格，但不能让抓取自动改变计费价格，也不能把内置价目表改成外部构建。
- In scope: 固定远程源的价格快照抓取；快照版本比较与最近 3 个不同版本的保留；由 `prices.auto_refresh` 控制的定时抓取；价格模块内的站内提醒；只针对开启同步、有显式映射且存在价格变化的全局作用域台账的手动批准与应用；审计与失败保留。
- Out of scope: 从外部数据源构建内置价目表；管理员填写任意 URL；自动应用价格；上游覆盖价格；计费、路由、模型目录或其他模块读取远程快照；历史费用重算语义变更；按次与 1 小时缓存写入等 models.dev 未提供的维度。
- Supersession: 本 spec 仅对价格更新补充 `../model-upstream-management/SPEC.md` 的“运行时不联网”边界；内置价目表仍按发布期构建，目录浏览、安装与同步标记继续适用 `REQ-MUM-013`。 全局模型价格的写入目标是模型绑定价格台账的全局作用域，价格档案键与报价目标由 [`../price-ledger-binding/SPEC.md`](../price-ledger-binding/SPEC.md) 取代。

## Terms and Interfaces

- **Built-in price list** (内置价目表): 随服务版本内嵌的只读价格源快照，用于目录浏览和安装模型；不从远程价格快照构建。
- **Remote price snapshot** (远程价格快照): 运行时从固定远程源抓取、最多保留 3 个不同版本的只读价格快照；只用于快速设置模型价格。
- **Local snapshot** (本地快照): 最近一次成功保存的远程价格快照，是版本比较的基线；不是内置价目表。
- **Catalog sync mark** (目录同步标记): 目录行上“希望该来源模型保持为全局模型”的持久事实；价格更新候选匹配使用其来源行身份 `(source_id, source_model_id)`。
- **Auto price refresh** (自动更新价格源): `prices.auto_refresh` 功能；激活定时抓取与站内提醒，不自动修改模型价格。
- **Price update reminder** (价格更新提醒): 最新**Remote price snapshot**存在未应用且未忽略的**Price update candidate**、且 `prices.auto_refresh` 开启时，在价格模块内显示的站内提醒；手动刷新不新增被动提醒，但不会抹掉已有提醒。
- **Price update candidate** (价格更新候选): 开启**Catalog sync mark**、绑定的全局模型存在且未归档、**Price ledger**（作用域）未锁定、非上游覆盖、有显式价格源映射且当前全局作用域价格与远程快照不同的台账作用域；共享台账只出现一次并带绑定模型数；快照价格缺失或歧义时不构成候选。
- **Price update approval** (价格更新批准): 用户从确认界面选择**Price update candidate**并确认写入该台账作用域时间轴的动作。
- Interfaces: `POST /api/price-snapshots/refresh`、`GET /api/price-snapshots`、`GET /api/price-snapshots/{snapshot_id}/updates`、`POST /api/price-snapshots/{snapshot_id}/apply`、`POST /api/price-snapshots/{snapshot_id}/dismiss`、`GET /api/features`、`PUT /api/features/{key}`，以及计划任务 key `prices.snapshot.refresh`。

## Requirements

### REQ-PSN-001 — 固定远程源抓取

- The system MUST fetch the remote snapshot only from the fixed allowlisted `https://models.dev/api.json`; it MUST NOT accept an administrator-supplied URL.
- The fetch MUST run server-side with an explicit timeout, response size limit, HTTPS-only transport, and no request or response body logging.
- The system MUST validate and normalize the payload into the existing billing shape before storing it. Only token dimensions are in scope; per-call and 1-hour cache-write values MUST remain unknown.
- An invalid response, HTTP failure, timeout, or oversized body MUST keep the last valid snapshot, record the failure, and MUST NOT create a snapshot version or reminder.
- Inputs: fixed remote endpoint and the current time.
- Outputs: a validated normalized snapshot or a recorded failure with the last valid snapshot preserved.

### REQ-PSN-002 — 版本比较与 3 版保留

- The system MUST compute a normalized content hash for every successful fetch and compare it with the latest **Local snapshot**.
- A new snapshot version MUST be stored only when the hash differs from the latest local snapshot; an identical fetch MUST only update the last-checked time.
- The system MUST retain at most the 3 most recent distinct snapshot versions and MUST delete older versions. Deletion MUST NOT affect applied price revisions or historical costs.
- The **Built-in price list** MUST NOT be compared, rewritten, or used as the version baseline.
- Every stored version and retention deletion MUST write an audit fact.
- Inputs: validated normalized snapshot and the retained local snapshots.
- Outputs: a new version, an unchanged result, or a recorded failure; at most 3 retained distinct versions.

### REQ-PSN-003 — 定时抓取与功能门禁

- The system MUST register the scheduled task `prices.snapshot.refresh` in the existing scheduled-task subsystem, with run history and an editable cron schedule; the default MUST be daily at 03:00 in the business timezone.
- The task MUST run only while both `prices.sync` and `prices.auto_refresh` are enabled. Enabling `prices.auto_refresh` MUST create or enable the task; disabling it MUST pause the task. Enabling MUST NOT trigger an immediate run.
- A manual `更新数据源` request MUST remain available while `prices.sync` is enabled, regardless of `prices.auto_refresh`.
- The task MUST only fetch and store snapshots; it MUST NOT apply model prices.
- A failed run MUST record the failure in the task history, keep the last valid snapshot, and MUST NOT produce a reminder.
- Inputs: feature states, scheduled cron, manual refresh request.
- Outputs: task state, run history, stored snapshot, or recorded failure.

### REQ-PSN-004 — 站内提醒

- A **Price update reminder** MUST be created when a scheduled refresh, while `prices.auto_refresh` is enabled, stores a version differing from the previous local snapshot and at least one **Price update candidate** exists.
- The reminder MUST be in-app only, inside the price module; it MUST NOT send email, webhook, or external notifications.
- A manual refresh MUST open the confirmation surface directly and MUST NOT create a passive reminder.
- A manual refresh with no snapshot change MUST report `已是最新` without creating a version or opening an empty confirmation surface.
- The reminder MUST persist until the user applies at least one selected price update or explicitly dismisses the snapshot. Dismissal MUST mark the snapshot reviewed without deleting it or changing prices.
- When the snapshot differs only in non-candidate scopes, the system MUST NOT create a reminder; the version may still be stored.
- Inputs: new snapshot, previous local snapshot, current candidate set, user action.
- Outputs: a visible reminder, a reviewed snapshot, or no reminder.

### REQ-PSN-005 — 确认界面与候选范围

- The confirmation surface MUST list only **Price update candidates**: mapped ledger scopes whose **Catalog sync mark** is set, whose bound global model exists and is not archived (a ledger bound only to archived models is not a candidate), whose ledger is not locked, which are not upstream override scopes, and whose current global-scope price differs from the remote snapshot. A shared ledger MUST appear once, with its bound-model count, not once per model.
- It MUST exclude upstream price overrides, locked ledgers, scopes with no price change, and scopes whose snapshot price is missing or ambiguous. Locked ledgers MAY be summarized as a non-selectable count.
- The candidate list MUST show the current price and the proposed price, with a per-row selection column defaulting to selected.
- The user MUST be able to deselect rows; unselected scopes MUST keep their current prices.
- The system MUST NOT use fuzzy or name matching; a candidate MUST be the ledger scope whose explicit `(source_id, source_model_id)` mapping equals the **Catalog sync mark**'s source row. Scopes without an explicit mapping are not candidates.
- Inputs: remote snapshot, Catalog sync marks, price ledger source mappings, current scope prices.
- Outputs: a default-all-selected candidate set of mapped ledger scopes and the user's final selection.

### REQ-PSN-006 — 手动批准与价格写入

- Applying price updates MUST require an explicit user approval from the confirmation surface; no automatic path may apply prices.
- The apply MUST reuse the existing price revision and price timeline path: it MUST insert a new revision at the application instant, preserve future and historical segments, and MUST NOT rewrite historical costs.
- The apply MUST be atomic for the selected set, and MUST read each selected ledger's lock and archive state inside the approval transaction after locking the target ledger and timeline rows. If any selected ledger is locked, the whole batch MUST be rejected with `409 price_ledger_locked` unless the user explicitly confirms the unlock; if any selected ledger is archived, the whole batch MUST be rejected with `422 quote_not_applicable`. If any selected scope's current revision, timeline version, or explicit source mapping differs from the approval baseline, the whole batch MUST be rejected with `409 stale_price_quote` and the user MUST refresh the snapshot and candidates.
- Applying an equal price MUST be a no-op for that scope.
- Every apply and dismissal MUST write an audit fact; an effective apply MUST follow the existing recalculation behavior.
- Inputs: snapshot ID, selected ledger scope IDs, approval baseline (revision, timeline version, mapping identity), each selected ledger's locked/archived state read inside the transaction, and the explicit `confirm_locked` unlock confirmation carried by the request when a selected ledger became locked after listing (the drawer MUST offer that confirmation for the post-listing race).
- Outputs: applied revisions and segments; or `409 stale_price_quote` on a stale baseline, `422 quote_not_applicable` on an archived ledger, and `409 price_ledger_locked` on a locked ledger without explicit `confirm_locked`; unselected scopes unchanged and the models bound to them keep their current prices.

### REQ-PSN-007 — 隔离边界

- The remote snapshot MUST be used only for the price update candidate and approval flow. Billing, routing, model discovery, model acceptance, and every other module MUST NOT read it.
- Only applied price revisions MAY affect billing. The snapshot itself MUST NOT be a billing input.
- The built-in price list MUST remain release-bound and MUST NOT be built from the remote snapshot.
- The remote snapshot MUST NOT create or modify model bindings, routes, policies, acceptance, or upstream overrides.
- Inputs: remote snapshot and applied revisions.
- Outputs: isolated snapshot facts and existing price behavior.

### REQ-PSN-008 — 价格模块界面

- The System → 模型 price-source card MUST render the manual `更新数据源` action and the stable `prices.auto_refresh` local control in its heading.
- When `prices.sync` is disabled, the card MUST keep the controls reachable but MUST replace the catalog and price-update content with the disabled explanation; manual and scheduled updates MUST be unavailable.
- When `prices.auto_refresh` is disabled, manual update MUST remain available, the scheduled task MUST be paused, and no reminder MAY appear.
- A reminder MUST render as an in-app banner or badge inside the price-source card and MUST open the confirmation drawer.
- The confirmation surface MUST be a drawer with a table of candidates, current and proposed prices, a per-row selection column, and an apply action. Unchanged and failed results MUST have explicit empty or error states.
- The existing `获取报价` user-facing entry MUST be replaced by the `更新数据源` and manual approval flow; the built-in catalog remains for browsing and installing models.
- Inputs: feature states, snapshot state, candidate set, user actions.
- Outputs: a stable price-source card, reminder, confirmation drawer, and apply result.

## Verification

### VER-PSN-001

- Method: HTTP and store tests for fetch, normalization, version comparison, retention, and failure handling.
- covers: `REQ-PSN-001`, `REQ-PSN-002`
- Pass condition: only the fixed endpoint is fetched; invalid, oversized, or failed responses keep the last valid snapshot and create no version; identical content updates only the checked time; a changed snapshot creates one version; the fourth distinct version deletes the oldest; the built-in price list is never read or written by this flow.

### VER-PSN-002

- Method: Scheduler and feature-state tests across `prices.sync` and `prices.auto_refresh` combinations.
- covers: `REQ-PSN-003`
- Pass condition: the task runs only when both features are enabled; enabling auto-refresh creates or enables the task without an immediate run; disabling pauses it; manual refresh works with auto-refresh off; failures appear in run history without a reminder.

### VER-PSN-003

- Method: Web and store tests for reminder creation, persistence, dismissal, and manual refresh.
- covers: `REQ-PSN-004`
- Pass condition: a changed snapshot with at least one candidate creates one reminder; a changed snapshot with no candidate creates none; manual refresh opens the confirmation surface without a passive reminder; apply or dismissal clears the reminder; dismissal keeps the snapshot and prices.

### VER-PSN-004

- Method: Web and HTTP tests for candidate filtering, default selection, deselection, apply, and stale baselines.
- covers: `REQ-PSN-005`, `REQ-PSN-006`
- Pass condition: only synced, mapped ledger scopes whose bound global model is installed and not archived and whose price changed are listed; a shared ledger appears once with its bound-model count; locked, missing, ambiguous, unchanged, and upstream-override scopes are excluded; all candidates are selected by default; deselected scopes and their bound models keep current prices; an apply creates revisions and segments at the application instant; a stale baseline, including a changed source mapping, rejects the whole batch with `409 stale_price_quote`; a ledger locked after listing rejects the batch with `409 price_ledger_locked` unless `confirm_locked` is sent, and a ledger archived after listing rejects it with `422 quote_not_applicable`; no automatic apply path exists.

### VER-PSN-005

- Method: Isolation and regression tests.
- covers: `REQ-PSN-007`, `REQ-PSN-008`
- Pass condition: billing, routing, model discovery, acceptance, and other modules do not read the remote snapshot; the built-in price list and its release workflow are unchanged; the price-source card keeps its controls in both feature states; the confirmation drawer is operable by keyboard and at narrow width.

## Related ADRs

- [ADR 0037：运行时远程价格快照与手动批准](../../adr/0037-runtime-price-snapshots.md)

## Visual Evidence

- None

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
- `../../adr/0037-runtime-price-snapshots.md`
- `../feature-switches/SPEC.md`
- `../model-upstream-management/SPEC.md`
- `../price-timeline/SPEC.md`
- `../../prd.md#fr-21-第三方价格获取与快捷同步`
- `../../prd.md#fr-32-远程价格快照与手动价格更新`
- `../../../GLOSSARY.md`
