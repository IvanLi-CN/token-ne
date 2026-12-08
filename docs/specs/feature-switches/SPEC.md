# 功能配置中心、功能生命周期与生图门禁

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: token-ne needs product features whose values are visible and editable in one central surface, including temporary experimental capabilities that must be removed after validation, without making feature availability depend on an invisible deployment setting.
- In scope: the system feature configuration center, a code-defined feature registry with dot-separated keys and two lifecycles (`standard` and `experimental`), typed controls (`toggle`, `select`, `number`), the persisted value and its audit, the `prices.sync` feature, the `prices.auto_refresh` feature, the experimental `images.generate` feature, the `routing.route_trace` feature, the stable local controls in the System → 模型 price section, removal of the development-stage contract switch, and migration of existing price-sync and image gates.
- Out of scope: gray releases, percentage rollout, per-key or per-tenant feature cohorts, hidden deployment overrides, performance governance, global control of data-plane settings, authentication settings, arbitrary feature creation from the UI, general feature dependency graphs beyond the explicit `prices.auto_refresh` → `prices.sync` dependency, and feature-driven visibility of navigation entries, routes, or settings surfaces.

## Terms and Interfaces

- **Feature** (功能): a product capability with a code implementation, a stable key, and a lifecycle (`standard` or `experimental`). A feature is not a development phase, deployment stage, API compatibility mode, or traffic-rollout percentage.
- **Feature lifecycle** (功能生命周期): `standard` for a long-lived product capability; `experimental` for a temporary capability that must declare an owner, exit criteria, and removal deadline and must be promoted or deleted after validation.
- **Feature key**: a lowercase dot-separated name in `module.capability` form, for example `prices.sync`. Segments are stable namespaces, not route paths; a key MUST NOT use underscores or hyphens as separators.
- **Feature control** (功能控件): the persisted typed value of one feature. Its type is `toggle`, `select`, or `number`, and the server validates it against the code-registered schema.
- **Feature switch** (功能开关): a `toggle`-typed feature control. It does not control whether the feature's navigation entry, route, settings card, or control exists.
- **Feature configuration center** (功能配置中心): the System → 功能 surface that lists every registered feature and its effective state.
- **Local control** (本地控件): a control rendered in the module that owns a feature. It reads and writes the same value as the center; it is not a second-level gate.
- **Effective state** (有效状态): the stored value, or the feature's default when no value has been stored, together with its source (`database` or `default`).
- **Price sync** (价格同步): the controlled price-source catalog plus remote price-snapshot update, in-app reminder, and manual approval workflow. It is toggled by `prices.sync`; scheduled fetch and reminders are controlled by `prices.auto_refresh`.
- **Auto price refresh** (自动更新价格源): the scheduled remote price-snapshot fetch and in-app reminder capability. It is toggled by the `prices.auto_refresh` feature, depends on `prices.sync`, and never applies model prices.
- **Development-stage switch** (开发阶段开关): a switch that changes API contracts or Web surfaces according to a release phase. This topic forbids it.
- Interfaces: `GET /api/features`, `PUT /api/features/{key}`, the System → 功能 page, and the stable 价格同步 and 自动更新价格源 local controls in the System → 模型 price-source card.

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
- A feature record MUST carry a stable key, display label, description, lifecycle, control schema, default value, and optional local-surface declaration. An experimental record MUST also carry an owner, exit criteria, and removal deadline. The key MUST follow the dot-separated feature-key convention.
- The database MUST store only the feature value, revision, update time, and actor; it MUST NOT store feature metadata.
- `prices.sync` MUST remain a registered standard feature, labeled 价格同步, defaulting to disabled, with a local control in the System → 模型 price section.
- `prices.auto_refresh` MUST be a registered standard feature, labeled 自动更新价格源, defaulting to disabled, with a local control in the System → 模型 price-source card. It MUST depend on `prices.sync` and MUST NOT activate its scheduled task or reminder while `prices.sync` is disabled.
- `images.generate` MUST be registered as an experimental feature, defaulting to disabled, with no local control.
- `routing.route_trace` MUST be a registered standard feature, labeled 路由轨迹, defaulting to enabled, with no local control; it gates attempt, route, and rejection recording plus the trace read surfaces defined by [`../route-trace/SPEC.md`](../route-trace/SPEC.md).
- Inputs: compiled feature registry and persisted state.
- Outputs: every listed feature has a code implementation; no administrator can create a feature that has no behavior.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-003 — 功能状态 API

- The system MUST provide `GET /api/features` returning every registered feature with its key, label, description, lifecycle, control schema, current value, default value, effective state, source, revision, optional experimental metadata, and local surface.
- The system MUST provide `PUT /api/features/{key}` accepting `value` and `expected_revision`; a `toggle` control MUST also accept the legacy `enabled` field.
- The PUT MUST reject an unknown key, a value that does not match the registered control schema, a missing revision, or a stale revision without changing state. A stale revision returns `409 conflict`; an unknown key returns `404 feature_unknown`.
- Each successful change MUST increment the feature revision and write an audit fact containing the actor, old value, new value, and outcome.
- Inputs: feature key, requested state, and expected revision.
- Outputs: the updated feature record, or a structured error; the center and every local switch observe the same revision and value.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-004 — 稳定的设置入口

- While a feature is registered, its control MUST NOT change the existence of navigation entries, routes, settings cards, or the control itself. Deleting a completed experimental feature removes the feature and its control together.
- The System → 功能 page MUST remain reachable regardless of every feature's state.
- The System → 模型 price-source card and its 价格同步 and 自动更新价格源 controls MUST remain reachable regardless of feature state; a disabled control MUST explain why it is inactive.
- A disabled feature MAY hide or replace the feature's own content, but MUST leave a stable entry that explains the disabled state and offers the control.
- Inputs: any feature state.
- Outputs: users can always find and change the control from both the center and the declared local surface.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-005 — 功能中心界面

- The System → 功能 page MUST list every registered feature with its label, description, lifecycle, control, effective state, source, and revision.
- The page MUST group standard features and experimental features into separate sections; an experimental section MUST show its owner, exit criteria, and removal deadline.
- Changing a control MUST require confirmation that names the observable effects of the change. The confirmation MUST NOT require a password.
- The page MUST show an error with retry when feature state cannot be loaded; it MUST NOT render a fabricated state.
- Inputs: feature records and user actions.
- Outputs: a central control for each feature; successful writes refresh the list and every mounted local control.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-006 — 价格同步本地开关

- The System → 模型 price-source card MUST render a stable 价格同步 local control whose switch reads and writes the same state as the center.
- When enabled, the price-source card MUST expose the controlled price-source catalog and the remote price-snapshot update, reminder, and manual approval workflow defined by [`../price-snapshots/SPEC.md`](../price-snapshots/SPEC.md).
- When disabled, the price-source card MUST replace those controls with an explanation of the disabled state and MUST keep the switch available in the card heading.
- The local switch MUST NOT introduce a second-level state; enabling in one surface MUST be visible in the other without a reload-triggered divergence.
- Inputs: `prices.sync` effective state and user actions.
- Outputs: a stable local entry and a single shared state.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-007 — 价格同步关闭时的服务端行为

- While `prices.sync` is disabled, every price-source catalog, quote-run, quote-application, and price-snapshot endpoint MUST return `403 feature_disabled` with `feature=prices.sync`.
- While `prices.sync` is disabled, `prices.auto_refresh` MUST be ineffective: its scheduled task MUST be paused and no reminder MAY be produced. Re-enabling `prices.sync` MUST restore the stored auto-refresh value without running a missed fetch immediately.
- Manual global and upstream price-profile reads and writes MUST remain available.
- Closing the feature MUST preserve catalog sync marks, quote runs, applied revisions, and price history. Re-enabling MUST restore access to the preserved data.
- Closing the feature MUST NOT alter core configuration, routing, model bindings, or usage attribution.
- Inputs: HTTP requests under `/api/price-sources`, `/api/price-sync-runs`, `/api/price-snapshots`, and the price-sync portions of upstream/model management.
- Outputs: structured refusal while disabled; complete data after re-enable; unaffected manual price management.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-008 — 既有价格同步数据的迁移

- On first upgrade, the system MUST initialize `prices.sync` to enabled when the deployment already has a catalog sync mark or a price-sync run; otherwise it MUST initialize it to disabled.
- A new deployment with no stored feature state MUST report `prices.sync=false` and source `default`.
- The migration MUST be atomic with the first feature-state read or schema migration, and MUST NOT overwrite an explicitly stored value.
- Inputs: existing catalog sync marks, price-sync runs, and stored feature state.
- Outputs: current price-sync users keep the feature after upgrading; fresh deployments start disabled.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-009 — 流式 usage 注入不属于功能中心

- The system MUST NOT register stream usage injection as a feature or expose a global control for it in the feature center.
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

### REQ-FEAT-011 — 实验性功能生命周期

- Every experimental feature MUST declare an owner, exit criteria, and removal deadline in code.
- The feature center MUST show the experimental marker, owner, exit criteria, and removal deadline; an experimental feature MUST take effect for all callers without percentage or per-caller variation.
- When validation succeeds, the feature MUST either become standard or be deleted; when validation fails, it MUST be deleted. Deletion MUST remove the registry entry, UI, and stored value, after which the key returns `404 feature_unknown`.
- CI or an equivalent repository check MUST fail when an experimental feature is still registered after its removal deadline.
- Inputs: compiled feature registry, stored state, and current time.
- Outputs: a visible experimental lifecycle with a mandatory exit; no expired experimental feature remains registered.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-012 — 禁止灰度与隐藏权威

- The system MUST NOT expose percentage rollout, per-key cohorts, or any control that makes a product feature available to some callers and unavailable to others.
- The database and the feature center MUST be the only authority for a feature value. An environment variable MAY seed a value only when no stored value exists; afterwards it MUST be ignored with a startup warning.
- No deployment setting, core weight, or operational switch may change a registered feature value outside the feature center.
- Inputs: feature registry, stored state, environment, and HTTP requests.
- Outputs: one global value per feature; no hidden override and no gray state.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-013 — 类型化控件

- A feature's registered control MUST be one of `toggle`, `select`, or `number`; `select` MUST declare its allowed options, and `number` MUST declare its minimum and maximum when bounded.
- The server MUST validate every write against the registered control schema and MUST reject a missing, malformed, or out-of-range value without changing state.
- The feature center MUST render the control according to its type; a `select` or `number` control MUST NOT be presented as a boolean switch.
- Inputs: control schema, requested value, and expected revision.
- Outputs: a stored value that matches the schema, and a UI control that matches the type.
- covers: `../../prd.md#fr-27-系统功能配置中心`

### REQ-FEAT-014 — 生图门禁迁移

- `images.generate` MUST be an experimental feature whose `toggle` control defaults to disabled and applies to every downstream key equally.
- While disabled, the control plane MUST publish `features.images=false` without changing any core's weight, MUST omit enabled image models from snapshots for cores that do not declare `images`, `/v1/models` MUST omit image models, and both image endpoints MUST return `403 feature_disabled` with `feature=images.generate` before parsing the request body and without contacting an upstream.
- While enabled, image requests MUST follow the existing image contract; the control plane MUST publish `features.images=true` for cores that declare `images` and have a compatible configuration schema, and MUST keep cores that do not declare `images` at weight zero when the deployment has at least one enabled image model.
- After the feature is stable, the system MUST delete the feature and its stored value so image generation is no longer gated by a feature value.
- After deletion, the control plane MUST treat image generation as unconditional for declaring, schema-compatible cores, MUST stop reading a feature value for the image gate, and MUST keep cores that do not declare `images` at weight zero when the deployment has at least one enabled image model. A chat-only deployment MUST NOT change its core weights.
- `IMAGE_GENERATION_ENABLED` MUST seed `images.generate` only when no stored value exists; afterwards it MUST be ignored with a startup warning. Deployment templates and documentation MUST remove the variable once the feature is deleted.
- Inputs: feature value, core capability declaration, image requests, and the legacy environment variable.
- Outputs: one visible, global image gate; no hidden environment override after migration.
- covers: `../../prd.md#fr-23-配置发布与兼容性`, `../../prd.md#fr-29-生图能力`

### REQ-FEAT-015 — 自动更新价格源本地开关

- The System → 模型 price-source card MUST render a stable 自动更新价格源 local control whose switch reads and writes the same state as the center.
- When enabled and `prices.sync` is enabled, the control MUST activate the remote price-snapshot scheduled task and the in-app price update reminder defined by [`../price-snapshots/SPEC.md`](../price-snapshots/SPEC.md); it MUST NOT auto-apply model prices.
- When disabled, the scheduled task MUST pause and reminders MUST stop; the manual 更新数据源 action MUST remain available while `prices.sync` is enabled.
- The control MUST NOT introduce a second-level state; enabling or disabling in one surface MUST be visible in the other without a reload-triggered divergence.
- Inputs: `prices.auto_refresh` effective state, `prices.sync` effective state, user actions.
- Outputs: a stable local entry, one shared state, and a task/reminder state that matches both features.
- covers: `../../prd.md#fr-32-远程价格快照与手动价格更新`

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
- Pass condition: the System → 功能 entry, the System → 模型 page, the 价格同步 control, and its switch remain present in both enabled and disabled states; changing either switch updates the other; disabling replaces only the feature content inside the price-source card.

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

### VER-FEAT-008

- Method: HTTP and Web tests for typed controls.
- covers: `REQ-FEAT-013`
- Pass condition: toggle, select, and number values round-trip through `GET` and `PUT`; invalid type, option, and range values return an error without changing state; the center renders each control by type.

### VER-FEAT-009

- Method: Registry, migration, and CI inspection.
- covers: `REQ-FEAT-011`, `REQ-FEAT-012`
- Pass condition: every experimental feature has owner, exit criteria, and removal deadline; an expired registration fails the repository check; deleted keys return `404`; no percentage or per-key feature control exists; environment values only seed an absent state.

### VER-FEAT-010

- Method: Configuration, gateway, and model-list tests with `images.generate` disabled and enabled.
- covers: `REQ-FEAT-014`
- Pass condition: default is disabled and MUST NOT change any core's weight; disabled image endpoints return `403 feature_disabled` without an upstream call; `/v1/models` omits image models while disabled, including from non-declaring core snapshots; enabling publishes `features.images=true` for a declaring, schema-compatible core and exposes image models, while a core without the `images` capability stays at weight zero when an enabled image model exists; deleting the feature makes image generation ungated for declaring, schema-compatible cores while a non-declaring core stays at weight zero in an image-capable deployment, and a chat-only deployment keeps its weights; a stored value is not changed by the legacy environment variable, which only warns; whi…

### VER-FEAT-011

- Method: Web and scheduler tests across `prices.sync` and `prices.auto_refresh` states.
- covers: `REQ-FEAT-015`
- Pass condition: auto-refresh is ineffective while `prices.sync` is off; enabling it activates the scheduled task and reminder; disabling pauses the task and stops reminders; manual update remains available with auto-refresh off; toggling does not run the task immediately; no price is applied without manual approval.

## Related ADRs

- [`../../adr/0021-feature-switches-are-product-capabilities.md`](../../adr/0021-feature-switches-are-product-capabilities.md)
- [`../../adr/0033-feature-lifecycle-and-typed-controls.md`](../../adr/0033-feature-lifecycle-and-typed-controls.md)
- [`../../adr/0037-runtime-price-snapshots.md`](../../adr/0037-runtime-price-snapshots.md)

## Visual Evidence

- `./assets/feature-center.png`: 系统 → 功能，`prices.sync` 开启。
- `./assets/feature-center-off.png`: 系统 → 功能，关闭后入口与开关仍存在。
- 价格源卡片的远程快照更新、自动更新价格源开关、站内提醒与确认抽屉截图待重新生成；现有 `prices-sync*.png` 为旧界面基线，不作为本主题当前证据。

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
