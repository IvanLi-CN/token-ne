# 模型归属更正实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 未开始；需求契约已落。
- Lifecycle: active
- Catalog note: 历史用量记录的系统模型归属更正、单表 JSONB 审计与整批撤销。

## Implementation Coverage

- Requirement coverage: `REQ-MAC-001` 到 `REQ-MAC-010` 尚未实现。
- Planned surfaces:
  - Migration: add `usage_model_attribution_corrections` with a JSONB `items` column and no `usage_events` foreign key.
  - Store: apply, preview, list, detail, and undo in a dedicated store module; reuse the event-time price selection used by ingest and recalculation.
  - HTTP API: apply, preview, list, detail, and undo endpoints under `/api/usage/model-attribution-corrections`.
  - Web: request-list row selection and cross-page selected set; correction dialog with preview; correction history and undo surface; request detail displays current `resolved_model` and `requested_model`.
  - Statistics: `/api/usage/breakdown?group_by=model` groups by `coalesce(resolved_model, requested_model)`; imported rows keep their requested name instead of collapsing into `unknown`.
  - Audit: one summary `audit_events` fact per apply and undo; the correction batch row remains the durable audit.
- Verification: no implementation tests have been run.

## Change Surface

| Surface | Change |
|---|---|
| `usage_events` | Rewrite `resolved_model`, `cost_usd`, and `price_revision_id` for selected gateway events; no new column |
| New table | `usage_model_attribution_corrections` with one JSONB `items` array per batch |
| API | Apply, preview, list, detail, and undo endpoints |
| Web | Request-list selection, correction dialog, correction history, undo |
| Statistics | `group_by=model` uses `coalesce(resolved_model, requested_model)`; imported rows keep their requested name |
| Audit | One summary `audit_events` fact per apply and undo |
| Core / internal API | Unchanged |

## Remaining Gaps

- The feature is not implemented.
- Per-event reverse lookup from a usage event to correction batches is intentionally deferred; add a GIN index or a derived items table only if it becomes a real requirement.
- Filter-based “correct all matching rows” is out of scope for this phase; it needs an asynchronous job and a separate preview contract.
- Undo of an undo and redo are out of scope.

## Related Changes

- `docs/specs/README.md`: added the topic index row.
- `docs/README.md`: added the spec and ADR index entries.
- `GLOSSARY.md`: added **Model attribution** and **Model attribution correction**.
- `docs/specs/model-upstream-management/SPEC.md`: `REQ-MUM-009` now points to this spec for the audited correction path.
- `docs/specs/price-timeline/SPEC.md`: the billing-model term notes that historical attribution may be corrected.
- `docs/specs/usage-analytics/SPEC.md`: `REQ-STAT-013` now requires model ranking to group by `resolved_model`.

## References

- `./SPEC.md`
- `./HISTORY.md`
- `../../adr/0035-audited-model-attribution-correction.md`
