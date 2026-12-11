# 模型与上游管理实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实，避免这些细节散落到 PR / Git 历史里。

## Current Status

- Implementation: 全局模型、上游模型绑定、全局计费、目录同步、显式导入/绑定、承接策略、名称路由、价格修订、报价审核与三张管理界面均已实现。管理 API 始终使用当前契约。
- Multi-binding: `REQ-MUM-016` 已实现：同一上游内一条系统模型至多一条绑定，一条上游模型可以服务多个系统模型；重复上游模型的快照要求核心能力 `upstream_multi_binding`。
- Binding shape: 绑定是 `(upstream_id, upstream_model_id, model_id, enabled)`，主键为 `(upstream_id, model_id)`；`upstream_model_id` 原样发往上游，`upstream_model_name`/`priority`/`weight` 已从表、配置快照与核心契约中移除（`server/migrations/00014_upstream_model_bindings.sql`）；路由规则的 `priority` 也已换成作用域内 `position`（`server/migrations/00015_scoped_route_positions.sql`）。上游界面按上游模型分组，组内为每条系统模型绑定提供独立选择、开关和删除，保存时才创建尚不存在的系统模型。
- Lifecycle: active
- Feature switch: `prices.sync` 由 `GET /api/features` 管理，默认关闭，控制价格源目录与报价流程；项目不再有开发阶段开关。
- Catalog note: `PUT /api/upstreams/{upstream_id}` 始终强制 `capabilities_revision`，上游响应始终带 `capabilities_revision`，模型响应始终带 `billing_state`。

## Implementation Coverage

| Requirement | Implementation | Tests |
| --- | --- | --- |
| `REQ-MUM-001` | `server/internal/store/catalog.go`（`CompleteCatalogSync`、`UpstreamCatalog`）、`server/internal/httpapi/catalog.go`（`syncUpstreamCatalog`、`fetchUpstreamModels`）、`server/migrations/00006_phase_two_model_upstream.sql` | `TestCatalogSyncSnapshotIntegration`、`TestUpstreamCatalogHTTP` |
| `REQ-MUM-002` | `server/internal/store/catalog.go`（`StartCatalogSync`、`StartCatalogSyncBatch`、`FailCatalogSync`、租约与 stale 标记）、`server/internal/httpapi/catalog.go`（`syncAllUpstreamCatalogs`、`upstreamCatalogRun`） | `TestCatalogSyncLeaseIntegration`、`TestCatalogSyncBatchAndRowLockIntegration`、`TestCatalogSyncSnapshotIntegration`、`TestUpstreamCatalogHTTP` |
| `REQ-MUM-003` | `server/internal/store/catalog.go`（`ImportCatalogModel`、`SaveUpstreamPhaseTwo`）、`server/internal/httpapi/catalog.go`（`importUpstreamModel`）、`server/internal/httpapi/upstreams.go`（严格 revision 分支） | `TestCatalogImportIntegration`、`TestCatalogImportBindingRulesIntegration`、`TestCatalogImportIgnoresRoutePatternIntegration`、`TestSaveUpstreamPhaseTwoIntegration`、`TestUpstreamRevisionHTTP`、`TestUpstreamAlwaysReturnsCapabilitiesRevisionHTTP` |
| 绑定模型 | `server/internal/store/{resources,catalog}.go`、`server/internal/httpapi/{validation,router,upstreams}.go`、`core/src/{config.rs,proxy/routing.rs}`、`web/src/features/upstreams/binding-editor.tsx`（`bindingConflicts`、行级 `绑定冲突` 与 `aria-invalid`） | `TestValidateUpstream`、core `tests/{foundation,contract_snapshot}.rs`、`web/src/features/models/management.test.tsx` |
| `REQ-MUM-004` | `server/internal/store/policies.go`、`server/internal/modelglob/modelglob.go`、`core/src/glob.rs`、`core/src/proxy/routing.rs`（`policy_allows`） | `TestUpstreamPoliciesIntegration`、`TestUpstreamModelPolicyContracts`、`TestValidate`、`TestMatch`、`TestMatchDoubleStarEquivalent`、core `tests/routing.rs` 的 `policy_deny_wins_and_filters_only_existing_capabilities` |
| `REQ-MUM-005` | `server/internal/store/routes.go`（`SaveRoute`、`PreviewRoute`、`validateRouteState`）、`server/internal/httpapi/routes.go`、`core/src/proxy/routing.rs`（`resolve`） | `TestRouteRulesIntegration`、`TestModelRouteContracts`、`TestModelRoutePreviewContract`、core `tests/routing.rs` 的 `resolve_follows_scope_then_position_then_model_id`、`config_rejects_phase_two_semantic_errors_with_paths`、core `tests/scoped_routes.rs` |
| `REQ-MUM-006` | `core/src/proxy/routing.rs`（`candidates`、`visible_models`）、`server/internal/cores/snapshot.go` | core `tests/routing.rs` 的 `policy_deny_wins_and_filters_only_existing_capabilities`、`server/internal/cores` 的 `TestSnapshotRoutingContentAndAdmission`、`TestSnapshotRoutingIntegration`、`tests/e2e/closure.sh` 的真实请求闭环 |
| `REQ-MUM-007` | `server/internal/store/prices.go`、`server/internal/store/postgres.go`（`scanModel`）、`server/internal/httpapi/models.go`、`server/internal/httpapi/prices.go`、`server/migrations/00006_phase_two_model_upstream.sql`、`server/migrations/00007_tighten_billing_revision.sql` | `TestGlobalPriceRevisionsIntegration`、`TestUpstreamPricesAndUsageAttributionIntegration`、`TestModelBillingStateAlwaysPresent`、`TestPriceEndpointContracts`、`TestPhaseTwoBackfill`、`TestTightenBillingRevisionBackfill` |
| `REQ-MUM-008` | `server/internal/pricesource`（含内嵌 `datasets/builtin.json`）、`server/internal/store/price_quotes.go`、`server/internal/httpapi/price_sync.go` | `TestPriceQuoteWorkflowIntegration`、`TestPriceSyncEndpoints`、`TestPriceSyncEndpointErrors`、`TestNormalizeFollowsSpecExactly`、`TestNormalizedMatchIsEqualityOnly`、`TestQuoteGenerationStatuses`、`TestBuiltinDatasetLoads`、`web/src/features/prices/prices.test.tsx` |
| `REQ-MUM-009` | `server/internal/store/usage_ingest.go`、`server/internal/usage/event.go`、`server/internal/store/usage_query.go`、`core/src/proxy/usage.rs`、`core/src/proxy/commit.rs` | `TestUsageIngestContract`、`TestUpstreamPricesAndUsageAttributionIntegration`、core `tests/usage.rs` 的 `preserves_event_fidelity_and_bounds_safe_error_fields`、`tests/e2e/closure.sh` 的归因断言 |
| `REQ-MUM-010` | `server/internal/cores/protocol.go`（能力常量与 `SnapshotFeatures`）、`server/internal/cores/snapshot.go`（`admitSnapshot`）、`server/internal/cores/snapshot_validation.go`、`core/src/config.rs`、`core/src/server.rs`（`PUT /internal/v1/config`） | `TestSnapshotFeatureRequirements`、`TestNonPhaseTwoCoreStaysOutOfTraffic`、`TestPhaseTwoSnapshotContractFixture`、`TestPhaseTwoNegativeFixturesRejected`、`TestPhaseTwoNegativeFixturesReturn422`、`TestConfigSchemaRestrictsGlobRoutes`、core `tests/contract_snapshot.rs` 的两个用例 |
| `REQ-MUM-011` | `server/internal/store/postgres.go`（`mutate`/`writeAudit`）、`server/internal/httpapi/{catalog,routes,policies,prices,price_sync,models,upstreams}.go`（`auditFor`）、`server/internal/store/price_quotes.go`（应用事务内审计） | `TestMutationAuditAtomic`、`TestRouteRulesIntegration`、`TestUpstreamPoliciesIntegration`、`TestPriceQuoteWorkflowIntegration`、`TestPriceSyncEndpoints`、`tests/e2e/closure.sh` 的审计断言 |
| `REQ-MUM-013` | `server/internal/store/price_catalog.go`（`PriceSourceCatalog`、`InstallPriceSourceModels`、`ClearPriceSourceSyncMarks`）、`server/migrations/00010_price_source_sync_marks.sql`、`server/internal/httpapi/price_catalog.go`（`list`、`install`、`unsync`）、`web/src/features/price-sync/catalog.tsx` | `TestPriceSourceCatalogAndInstallIntegration`、`TestPriceSyncEndpoints` |
| `REQ-MUM-014` | `server/internal/store/price_catalog.go`（同步标记与模型存在性分离）、`web/src/features/models/page.tsx`（接受开关）、`web/src/features/price-sync/catalog.tsx`（显示 = `synced && installed`） | `TestPriceSourceCatalogAndInstallIntegration`、`web/src/features/models/management.test.tsx` |
| `REQ-MUM-015` | `web/src/features/upstreams/page.tsx`（`ModelFetchState`、表单 ref、输入失效）、`web/src/features/upstreams/binding-editor.tsx`（多选下拉、三段状态 chip（已绑定/上游缺少/上游总数，容器查询切换图标+文字+值或图标+值）、计数 Add 按钮、加载/块级错误、compact `EmptyState` 大图占位、单行 `.binding-row` 布局）、`web/src/components/primitives.tsx`（`EmptyState` compact 变体）、`web/src/components/multi-select.tsx`（Radix Popover、chip 选中项、顶部自动聚焦搜索）、`web/src/features/upstreams/page.tsx`（全局 toast、提交前冲突拦截、`models[i].*` 行级错误、失败时不覆盖服务端错误、补建模型的缓存刷新） | `web/src/features/models/management.test.tsx`、`web/src/demo/mock/transport.test.ts`（`upstreams-new` 场景的 model-fetch / fetch-empty / fetch-error 预设；`list-empty` 与 `fetch-empty` 分开断言）；`web/src/features/models/management.test.tsx` 还覆盖 `initialFetchState` 预览和 idle 空态 |
| `REQ-MUM-016` | `server/migrations/00053_upstream_model_multi_binding.sql`（主键 `(upstream_id, model_id)`、上游模型索引、目录项索引）、`server/internal/httpapi/{validation,catalog,upstreams}.go`（在 store 事务内判定最终形状、409 映射）、`server/internal/store/{catalog,binding_lifecycle,resources,types}.go`（重复集合检查与导入检查）、`server/internal/cores/{protocol,snapshot_validation}.go`、`core/src/{config/validate,telemetry,ratelimit,server}.rs`、`web/src/features/upstreams/binding-editor.tsx`（按上游模型分组、组内追加/删除、`bound_model_ids`） | `TestUpstreamModelMultiBindingMigration`、`TestUpstreamBindingTombstoneAndReviveIntegration`、`TestCatalogImportRevivesArchivedBindingIntegration`、`TestCatalogImportBindingRulesIntegration`、`TestSnapshotFeatureRequirements`、`TestUpstreamCatalogImportHTTP`、`TestUpstreamMultiBindingRequiresServingCore`、`TestUpstreamMultiBindingImportRequiresServingCore`、`TestUpstreamMultiBindingImportPreservedTombstoneName`、`core/tests/foundation.rs`（`upstream_bindings_allow_repeated_upstream_models`、`upstream_bindings_reject_repeated_system_models`）、`core/tests/routing.rs`（`telemetry_declares_phase_two_features`）、`core/tests/forwarding/pipeline.rs`（`cooldown_is_shared_by_system_models_that_use_one_upstream_model`）、`web/src/features/models/management-upstreams.test.tsx`（分组与跨组冲突）、`web/src/features/upstreams/catalog.test.tsx` |
| `REQ-MUM-012` | `web/src/features/models/{page,management,routes}.tsx`、`web/src/features/upstreams/{page,binding-editor,catalog,policy}.tsx`、`web/src/features/prices/*`、`web/src/app/phase.tsx` | `web/src/features/models/management.test.tsx`、`web/src/features/models/routes.test.tsx`、`web/src/features/upstreams/catalog.test.tsx`、`web/src/features/prices/prices.test.tsx`、`web/src/app/prices-nav.test.tsx`、`tests/e2e/visual-evidence.sh` |

- Verification commands:
  - `cd server && TEST_DATABASE_URL='postgres://tokenne:tokenne@127.0.0.1:5432/tokenne?sslmode=disable' go test ./...`
  - `cd server && go vet ./...`
  - `cd core && cargo fmt --check && cargo clippy -- -D warnings && cargo test`
  - `cd web && bun install --frozen-lockfile && bun run typecheck && bun run lint && bun run test && bun run build`
  - `TEST_DATABASE_URL='postgres://tokenne:tokenne@127.0.0.1:5432/tokenne?sslmode=disable' bash tests/e2e/closure.sh`
  - `bun --no-install <skills>/bin/spec_contract_check.ts --path docs/specs/model-upstream-management/SPEC.md`
- Test database: 未设置 `TEST_DATABASE_URL` 时真库用例自动 `t.Skip`，Go 测试仍会通过，因此这些命令必须显式带上该变量才算覆盖迁移、目录、路由、策略与价格事实。
- Harness: `tests/e2e/closure.sh` 在真实 PostgreSQL 上重置 schema，拉起控制面、core 与 mock upstream，走完登录、目录同步、导入/绑定、策略、路由预览、价格修订、报价应用、一次真实对话与 `/api/requests` 归因，并校验二期审计事实。`tests/e2e/visual-evidence.sh` 用构建产物与真实控制面数据截取系统 → 模型（清单、路由、价格）与 Upstreams 的二期状态。

## Coverage / rollout summary

- 配置快照只携带全局模型、上游、显式能力、路由规则和承接策略；目录、同步记录、报价批次和价格修订留在控制面，不进入 core 请求热路径。
- 用量事件记录请求模型、解析后的全局模型、实际发送的上游模型名、上游 ID 和摄入时选定的价格修订；正文仍不持久化。
- 报价批次对同一批次可多次应用，修订 ID 追加而不覆盖先前结果；批次状态在首次成功后为 `applied`，仍可继续应用剩余报价。

## Remaining Gaps

- 多绑定布局的视觉证据已落盘到 `docs/specs/model-upstream-management/assets/upstream-multi-binding.png`：图中 `atlas-1` 组含两条系统模型行，tooltip 为「添加系统模型到 <上游模型 ID>」；`tests/e2e/visual-evidence.sh` 仍可作为脚本化补充。
- 没有活体加权切流断言：本机无 Docker/Caddy，`tests/e2e/closure.sh` 用 SQL 预置 core 实例记录（控制面目前只有 Docker 部署路径），因此“旧 core 权重保持 0、兼容 core 应用同一 revision 后接流量”由单元测试与快照准入测试覆盖，未由真实 Caddy 权重观测证明。
- 真库测试与 closure 在 `postgres:19.0-alpine`（与 `ops/compose.yaml` 同一镜像）上执行；CI 的 server 与 closure job 使用该镜像。升级保真已按版本验证：用 `origin/main` 的旧版 store 写入起始数据、应用本分支迁移，逐 `(上游, 系统模型)` 比对发往上游的模型名与是否接流量，结果一致；schema 1 与 schema 2 快照分别由旧版与当前 core 的 `Config::parse` 接受。
- 仓库内已提交本次多绑定布局的 demo 截图；其余视觉证据仍由 `tests/e2e/visual-evidence.sh` 生成到外部目录，Web 组件测试是可重复证据。

## Related Changes

- [PR #28](https://github.com/IvanLi-CN/token-ne/pull/28) 引入第二期边界文档、冻结的契约测试与契约 fixture。
- [PR #33](https://github.com/IvanLi-CN/token-ne/pull/33) 把二期 schema 迁移 `00006` 合入 `main`。
- 本轮实现的 PR 编号由 Git 提交记录补全；实现提交覆盖迁移收紧、受限 Glob、core 路由与策略、目录同步、价格修订与报价、Web 面板与闭环 harness。

## References

- `./SPEC.md`
- `./HISTORY.md`
- `../../prd.md`
- `../../architecture.md`
- `../../protocol.md`
