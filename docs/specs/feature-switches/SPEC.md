# 功能配置中心与价格同步开关

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: token-ne needs product features that an administrator can enable or disable at runtime, with one state visible both in a central feature surface and in the module that owns the feature.
- In scope: the system feature configuration center, a code-defined feature registry with dot-separated keys, the persisted feature state and its audit, the `prices.sync` feature, the stable local switch in the System → 模型 price section, removal of the development-stage contract switch, and migration of existing price-sync data.
- Out of scope: global control of data-plane switches, authentication settings, arbitrary feature creation from the UI, feature dependency graphs, per-tenant flags, and feature-driven visibility of navigation entries, routes, or settings surfaces.

## Terms and Interfaces

- **Feature** (功能): a product capability with a code implementation and a stable key. A feature is not a development phase, deployment stage, or API compatibility mode.
- **Feature key**: a lowercase dot-separated name in `module.capability` form, for example `prices.sync`. Segments are stable namespaces, not route paths; a key MUST NOT use underscores or hyphens as separators.
- **Feature switch** (功能开关): a persisted boolean that enables or disables one feature. It does not control whether the feature's navigation entry, route, settings card, or switch exists.
- **Feature configuration center** (功能配置中心): the System → 功能 surface that lists every registered feature and its effective state.
- **Local switch** (本地开关): a control rendered in the module that owns a feature. It reads and writes the same state as the center; it is not a second-level gate.
- **Effective state** (有效状态): the stored value, or the feature's default when no value has been stored, together with its source (`database` or `default`).
- **Price sync** (价格同步): the controlled price-source catalog plus quote generation, diff review, and application workflow. It is toggled by the `prices.sync` feature.
- **Development-stage switch** (开发阶段开关): a switch that changes API contracts or Web surfaces according to a release phase. This topic forbids it.
- Interfaces: `GET /api/features`, `PUT /api/features/{key}`, the System → 功能 page, and the stable 价格同步 card in the System → 模型 price section.

## Requirements

### REQ-FEAT-001 — 禁止开发阶段开关

- The system MUST NOT expose a switch whose meaning is a development phase, deployment stage, or release migration mode.
- The system MUST remove `SECOND_PHASE_MODEL_MANAGEMENT` from runtime configuration and MUST ignore a still-present environment variable with a startup warning.
- The system MUST always emit the current management API contract: model responses include `billing_state`, upstream responses include `capabilities_revision`, and upstream updates require a valid `capabilities_revision`.
- Inputs: runtime configuration, environment, and management API requests.
- Outputs: no phase switch exists; API shape and validation do not depend on deployment configuration; a missing `capabilities_revision` is rejected with `422`.
- Compatibility: removing the switch is a breaking contract change. It MUST be recorded in the release notes and MUST follow the project's versioning rule for a breaking change.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-002 — 功能注册表

- The system MUST define feature metadata in code, not in the database or an administrator-editable registry.
- A feature record MUST carry a stable key, display label, description, default state, and optional local-surface declaration. The key MUST follow the dot-separated feature-key convention.
- The database MUST store only feature state, revision, update time, and actor; it MUST NOT store feature metadata.
- The first registered feature MUST be `prices.sync`, labeled 价格同步, defaulting to disabled, with a local surface in the System → 模型 price section.
- Inputs: compiled feature registry and persisted state.
- Outputs: every listed feature has a code implementation; no administrator can create a feature that has no behavior.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-003 — 功能状态 API

- The system MUST provide `GET /api/features` returning every registered feature with its key, label, description, effective state, source, revision, default, and local surface.
- The system MUST provide `PUT /api/features/{key}` accepting `enabled` and `expected_revision`.
- The PUT MUST reject an unknown key, an invalid boolean, a missing revision, or a stale revision without changing state. A stale revision returns `409 conflict`; an unknown key returns `404 feature_unknown`.
- Each successful change MUST increment the feature revision and write an audit fact containing the actor, old value, new value, and outcome.
- Inputs: feature key, requested state, and expected revision.
- Outputs: the updated feature record, or a structured error; the center and every local switch observe the same revision and value.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-004 — 稳定的设置入口

- A feature switch MUST NOT change the existence of navigation entries, routes, settings cards, or the switch control itself.
- The System → 功能 page MUST remain reachable regardless of every feature's state.
- The System → 模型 price section and its 价格同步 card MUST remain reachable regardless of `prices.sync`.
- A disabled feature MAY hide or replace the feature's own content, but MUST leave a stable entry that explains the disabled state and offers the switch.
- Inputs: any feature state.
- Outputs: users can always find and change the switch from both the center and the declared local surface.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-005 — 功能中心界面

- The System → 功能 page MUST list every registered feature with its label, description, effective state, source, and revision.
- Changing a switch MUST require confirmation that names the observable effects of the change. The confirmation MUST NOT require a password.
- The page MUST show an error with retry when feature state cannot be loaded; it MUST NOT render a fabricated state.
- Inputs: feature records and user actions.
- Outputs: a central switch for each feature; successful writes refresh the list and every mounted local switch.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-006 — 价格同步本地开关

- The System → 模型 price section MUST render a stable 价格同步 card whose switch reads and writes the same state as the center.
- When enabled, the card MUST expose the controlled price-source catalog and the quote generation, diff review, and application workflow.
- When disabled, the card MUST replace those controls with an explanation of the disabled state and MUST keep the switch available.
- The local switch MUST NOT introduce a second-level state; enabling in one surface MUST be visible in the other without a reload-triggered divergence.
- Inputs: `prices.sync` effective state and user actions.
- Outputs: a stable local entry and a single shared state.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-007 — 价格同步关闭时的服务端行为

- While `prices.sync` is disabled, every price-source catalog, quote-run, and quote-application endpoint MUST return `403 feature_disabled` with `feature=prices.sync`.
- Manual global and upstream price-profile reads and writes MUST remain available.
- Closing the feature MUST preserve price-source sync marks, quote runs, applied revisions, and price history. Re-enabling MUST restore access to the preserved data.
- Closing the feature MUST NOT alter core configuration, routing, model bindings, or usage attribution.
- Inputs: HTTP requests under `/api/price-sources`, `/api/price-sync-runs`, and the price-sync portions of upstream/model management.
- Outputs: structured refusal while disabled; complete data after re-enable; unaffected manual price management.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-008 — 既有价格同步数据的迁移

- On first upgrade, the system MUST initialize `prices.sync` to enabled when the deployment already has a price-source sync mark or a price-sync run; otherwise it MUST initialize it to disabled.
- A new deployment with no stored feature state MUST report `prices.sync=false` and source `default`.
- The migration MUST be atomic with the first feature-state read or schema migration, and MUST NOT overwrite an explicitly stored value.
- Inputs: existing price-source marks, price-sync runs, and stored feature state.
- Outputs: current price-sync users keep the feature after upgrading; fresh deployments start disabled.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-009 — 流式 usage 注入不属于功能中心

- The system MUST NOT register stream usage injection as a feature or expose a global switch for it in the feature center.
- The existing Cores-local switch and its deployment default MUST remain the only controls for stream usage injection.
- Inputs: feature registry and Cores data-plane settings.
- Outputs: no feature-center entry for stream usage injection; core request handling is unchanged by feature-center operations.
- covers: `../../prd.md#fr-12-管理-web`

### REQ-FEAT-010 — 版本接口不再承载功能状态

- `GET /api/version` MUST return build version metadata only and MUST NOT expose a features object.
- Feature state MUST be read from the authenticated feature API.
- Inputs: version request.
- Outputs: version metadata without product feature flags; the Web derives feature state only from `/api/features`.
- covers: `../../prd.md#fr-27-系统功能配置中心`

## Verification

### VER-FEAT-001

- Method: Static inspection and API contract tests.
- covers: `REQ-FEAT-001`
- Pass condition: no `SECOND_PHASE_MODEL_MANAGEMENT` remains in runtime configuration or Web gating; model and upstream responses always include the current contract fields; an update without `capabilities_revision` returns `422` under every deployment configuration.

### VER-FEAT-002

- Method: Store and HTTP integration tests for the feature API.
- covers: `REQ-FEAT-002`, `REQ-FEAT-003`
- Pass condition: `GET /api/features` lists only code-registered features; a stale revision returns `409` without changing state; an unknown key returns `404`; every successful write increments the revision and writes one audit fact.

### VER-FEAT-003

- Method: Web tests for the center and the price-section card.
- covers: `REQ-FEAT-004`, `REQ-FEAT-005`, `REQ-FEAT-006`
- Pass condition: the System → 功能 entry, the System → 模型 page, the 价格同步 card, and its switch remain present in both enabled and disabled states; changing either switch updates the other; disabling replaces only the feature content.

### VER-FEAT-004

- Method: HTTP tests with `prices.sync` disabled and enabled.
- covers: `REQ-FEAT-007`
- Pass condition: price-source catalog, quote-run, and apply requests return `403 feature_disabled` while disabled; manual price-profile requests still succeed; prior sync marks, runs, and revisions are readable after re-enabling.

### VER-FEAT-005

- Method: Migration test on a database with and without existing price-sync data.
- covers: `REQ-FEAT-008`
- Pass condition: a database with a sync mark or quote run reports `prices.sync=true` after upgrade; a fresh database reports `false` with source `default`; an explicitly stored value is not overwritten.

### VER-FEAT-006

- Method: Registry and Web inspection.
- covers: `REQ-FEAT-009`, `REQ-FEAT-010`
- Pass condition: no stream-usage feature appears in the center; `GET /api/version` has no features object; the Cores-local stream-usage switch still works.

### VER-FEAT-007

- Method: OpenAPI/schema check and release-note inspection.
- covers: `REQ-FEAT-001`
- Pass condition: the versioning rule for the breaking API change is applied and documented; OpenAPI reflects the unconditional contract fields and the new feature endpoints.

## Related ADRs

- [`../../adr/0019-feature-switches-are-product-capabilities.md`](../../adr/0019-feature-switches-are-product-capabilities.md)

## Visual Evidence

- `./assets/feature-center.png`: 系统 → 功能，`prices.sync` 开启。
- `./assets/feature-center-off.png`: 系统 → 功能，关闭后入口与开关仍存在。
- `./assets/prices-sync.png`: 系统 → 模型的价格区稳定“价格同步”卡片，开启时显示价格源与报价区域。
- `./assets/prices-sync-off.png`: 系统 → 模型的价格区关闭后保留同一入口，手工价格档案仍可用。

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
