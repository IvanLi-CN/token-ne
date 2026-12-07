# 归档、退役与保留

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: 控制面的可管理实体长期用 `DELETE` 直接移除行，误删后配置、绑定和审计上下文不可恢复；代理实体又持有凭据、端口和订阅身份，不能靠“重建”保证归因。价格修订和时间轴是重算与计费的不可变事实，却仍以 `on delete cascade` 暴露误删风险。
- In scope: `upstreams`、`models`、`downstream_api_keys`、`model_route_rules`、`upstream_models`、`admin_users`、`price_ledgers` 的归档与恢复；`egress_proxies`、`proxy_subscriptions` 的退役；所有实体的永久删除边界；上游回收站 API 与 UI；live 读取过滤；价格历史不可删；删除审计；运维保留期。
- Out of scope: 自动过期 purge、批量恢复/purge、代理实体的 restore、价格历史 purge、把 `Disable` 当删除、改变路由/计费/亲和的业务规则、跨实体级联 purge。

## Terms and Interfaces

- **Archive**（归档）：可恢复移除；保留实体、配置和引用，live 读取忽略它。可归档实体为 `upstreams`、`models`、`downstream_api_keys`、`model_route_rules`、`upstream_models`、`admin_users`、`price_ledgers`。`price_ledgers` 的归档 MUST NOT 提供 purge/硬删路径；归档台账 MUST 排除在模型绑定、报价与编辑选择之外，但仍 MUST 可被事件时点解析与全量重算读取。
- **Retire**（退役）：不可恢复移除；保留实体和历史归因，live 读取忽略它，只能 **Purge**。可退役实体为 `egress_proxies`、`proxy_subscriptions`。
- **Purge**（永久删除）：物理删除已归档/已退役实体；检查外部引用，删除实体自有子表；不可恢复。
- **Restore**（恢复）：只清除 **Archive** 状态；不适用于 **Retire**。
- **Recycle bin**（回收站）：已 **Archive** 实体的集合视图；第一版只覆盖 `upstreams`。
- **Disable**（停用）：`enabled=false`，停止实体参与 live 行为；不是 **Archive** 或 **Retire**。
- **Immutable price history**（不可变价格历史）：`price_revisions`、`price_timelines`、`price_timeline_versions`、`price_timeline_segments` 的只追加、不可删除集合。
- Supersession: 这些价格表的档案键由 `../price-ledger-binding/SPEC.md` 从 `model_id` 改为 `ledger_id`；`model_prices` 降级为兼容缓存并在迁移后移除，只追加、不可删除的语义不变。
- Columns: 可归档实体统一 `archived_at timestamptz`、`archived_by text`、`archive_reason text`；可退役实体统一 `retired_at timestamptz`、`retired_by text`、`retire_reason text`。原因字段可选，不参与唯一性、引用或恢复判断。
- Interfaces: 对提供独立 HTTP 资源的实体，`DELETE /api/{entity}/{id}` 表示 Archive 或 Retire，`POST /api/{entity}/{id}/archive`、`/restore`、`/purge` 提供显式动作和 reason body（`price_ledgers` 除外，它 MUST NOT 提供 purge 路径，`POST /api/price-ledgers/{id}/purge` MUST 返回 `404`/`405`）；`upstream_models` 通过 upstream 编辑接口归档/revive，`admin_users` 通过 `api auth admin archive|restore|purge <username> --confirm <username> [--reason TEXT]` CLI。`GET /api/upstreams?state=active|archived|all`；`GET /api/upstreams/{id}?include_archived=true`；`/upstreams/trash` 页面。


## Requirements

### REQ-ARC-001 Archive semantics

- Archive MUST 写入 `archived_at/by/reason`，MUST NOT 改变 `enabled`，MUST NOT 删除可恢复的持久子表；唯一例外是使未完成 auth flows 失效（允许删除未消费的 flow 行）。
- Archive MUST 允许存在 live 依赖；live 查询 MUST 过滤归档实体，依赖它的路径 MUST fail closed，MUST NOT 直连、静默回退或改用其他实体。
- 对同一实体重复 Archive MUST 幂等；对活跃实体 Restore MUST 返回 `409`；对不存在实体返回 `404`。
- Restore MUST 只清除 `archived_at/by/reason`；MUST 保留 `enabled` 与子表；单独归档的子项 MUST 保持归档。
- Archive/Restore MUST 记录审计 actor、reason 和 before snapshot；凭据、密文和请求正文 MUST NOT 进入审计 payload。
- Inputs: 归档/恢复请求、实体当前状态、引用状态。
- Outputs: 归档或恢复后的实体、审计事实、可解释的 `409`。

### REQ-ARC-002 Retire semantics

- Retire MUST 写入 `retired_at/by/reason`，MUST NOT 改变 `enabled`，MUST NOT 提供 Restore。
- Retire MUST 允许存在上游绑定；被退役代理/订阅绑定的 upstream MUST 继续 fail closed，MUST NOT 回退直连。
- Retire MUST 从 Xray 期望状态移除出站；`egress_proxies.inbound_port` MUST 释放，`node_key` MUST 保留占用。
- Retire subscription MUST 同时 Retire 其全部 `egress_proxies`；MUST NOT 级联删除行。
- Subscription refresh MUST 跳过 retired subscription；MUST NOT 复活 retired 节点。手工重新导入同一 `node_key` MUST 返回 `409` 并提示先 purge。
- 单条退役 active subscription 节点 MUST 返回 `409 egress_profile_managed`；退役 subscription 是唯一批量退役路径。
- Retire 与 Purge MUST 记录审计 actor、reason 和 before snapshot；凭据和密文 MUST NOT 进入审计 payload。
- Inputs: 退役/永久删除请求、代理与订阅状态、上游绑定。
- Outputs: 退役后的行、Xray 期望状态、审计事实、可解释的 `409`。

### REQ-ARC-003 Purge semantics

- Purge MUST 只允许手动触发；MUST NOT 自动过期。
- Purge MUST 只作用于已 Archive 或已 Retire 的实体；对活跃实体 MUST 返回 `409`。
- Purge MUST 检查外部引用并返回 `409`，`details` MUST 列出每个 blocker；MUST NOT 静默级联外部引用。
- Purge MUST 删除实体自有子表：key → affinity epochs/fallbacks/bindings；subscription → 其 egress nodes；upstream → bindings/catalog/policies/sync runs 和 automatic affinity；model → affinity bindings；admin → system keys/OIDC identities/auth flows。admin purge 前 MUST 把 `auth_settings.updated_by` 置空或阻止。model purge MUST 保留并释放 `model_price_ledger_bindings` 的生效区间（写 `released_at`，不删除行），供事件时点台账解析与审计使用。`price_ledgers` MUST NOT 提供 purge 路径。
- Model Archive MUST 保留当前绑定与 `models.price_ledger_id`（归档不是删除，不写 `released_at`）；只有 model Purge 释放绑定。Model Restore 时若绑定台账已归档，MUST 新建并绑定一个未归档台账（带未定价空洞）并写审计，MUST NOT 绑定到归档台账。`price_ledgers` 的归档以“无未归档绑定模型”为条件，归档模型保留的绑定不阻塞；归档台账 MUST NOT 作为新绑定目标。
- `price_revisions`、`price_timelines`、`price_timeline_versions`、`price_timeline_segments`、`model_price_ledger_bindings`、`usage_events`、`audit_events`、`price_source_sync_marks` MUST NOT 随实体 Purge。
- Inputs: 永久删除请求、实体状态、外部引用。
- Outputs: 删除结果、自有子表计数、审计事实、blocker 列表。

### REQ-ARC-004 Upstream recycle bin

- `GET /api/upstreams` MUST 支持 `state=active|archived|all`，默认 `active`；`state=all` MUST 仅管理员。
- `GET /api/upstreams/{id}` MUST 默认对归档行返回 `404`；`include_archived=true` MUST 返回归档详情。
- 回收站列表 MUST 返回 `archived_at`、`archived_by`、`archive_reason`、绑定数、路由数、价格覆盖数、出站代理和外部引用计数。
- `POST /api/upstreams/{id}/restore` MUST 恢复原行；名称或 HUB key 冲突 MUST 返回 `409`，不得自动改名。
- `POST /api/upstreams/{id}/purge` MUST 在 route、price、manual affinity、egress binding 等外部引用存在时返回 `409`。
- 归档 MUST 保留 `upstream_models`、`upstream_model_catalog`、`upstream_model_sync_runs`、`upstream_model_policies` 和 automatic affinity；恢复 MUST 原样返回。
- 目录同步 MUST 跳过归档 upstream；恢复后 MUST 不自动同步，由管理员显式触发。
- 归档 upstream 仍持有 `egress_proxy_id`；该 egress 的 Purge MUST 因绑定返回 `409`，UI MUST 显示归档引用。
- UI MUST 提供 `/upstreams/trash`，列表列包含名称、来源、归档时间、归档人、子表计数和引用计数；操作只有 Restore 与 Purge；Purge MUST 输入 upstream 名称确认；第一版 MUST NOT 提供批量操作。
- Inputs: 归档/恢复/永久删除请求、upstream 子表与引用、UI 操作。
- Outputs: 回收站视图、恢复后的 upstream、blocker 列表、审计事实。

### REQ-ARC-005 Other archivable entities

- `models`: Archive MUST 保留 `price_revisions`、`price_timelines`、`usage_events` 和 affinity bindings；同 `model_id` 重建 MUST revive 原行，MUST NOT 创建重复行；重建按 `../price-ledger-binding/SPEC.md` 的 `REQ-PLB-001` 执行：按 `model_price_ledger_bindings` 中 `effective_at` 最大行重新绑定保留的未归档台账，MUST NOT 重建首段（仅在创建时刻无区段覆盖时保持空洞），台账已归档时新建未归档台账并写审计。
- `downstream_api_keys`: Archive MUST 保留 affinity；`key_sha256` MUST 保持占用；core snapshot、认证和列表 MUST 排除归档 key；Restore MUST NOT 恢复已删除的 affinity 行，归档期间保留的 affinity 行原样恢复。
- `model_route_rules`: Archive MUST 使用 partial unique `(scope, position) where archived_at is null`；Restore MUST 回到原 position，位置被占用 MUST 返回 `409`，不得自动追加；target model/upstream 必须活跃，否则 `409`。
- `upstream_models`: 只做内部归档/revive-by-PK，不提供独立回收站；Restore MUST 要求 upstream 与 model 都活跃，否则 `409`；replace-set MUST tombstone 移除项并在重新添加时 revive。
- `admin_users`: Archive MUST 递增 `session_version`、撤销该 admin 的 system keys、保留 OIDC identities、使未完成 auth flows 失效；MUST 禁止归档最后一个活跃 admin；Restore MUST 不恢复已撤销的 system keys。第一版 MUST 通过 `api auth admin archive|restore|purge <username> --confirm <username> [--reason TEXT]` CLI 操作，`--confirm` MUST 与 `<username>` 完全一致并在任何数据库变更前校验；MUST NOT 新增 `/api/admin-users` CRUD 或 Web 管理页；actor 固定为 `cli`，审计 action 为 `admin.archive|admin.restore|admin.purge`。

- Inputs: 归档/恢复请求、实体关系、认证状态。
- Outputs: 归档/恢复后的实体、快照/认证排除、可解释的 `409`。

### REQ-ARC-006 Live read filtering

- 所有 live 读取路径 MUST 过滤 `archived_at`/`retired_at`，至少覆盖 core snapshot、路由解析、usage ingest、catalog 存在性检查、重算模型列表、egress 列表与端口分配、proxy subscription refresh、台账绑定选择、报价生成与价格更新候选；归档台账 MUST 仍可被事件时点解析与全量重算读取。
- 归档/退役实体 MUST NOT 出现在 `/v1/models`、候选、认证、Xray 期望状态或管理列表的默认结果中。
- 历史展示 MAY 保留归档/退役实体的原名；usage 列表/详情 MUST 暴露 `upstream_archived`、`downstream_key_archived` 布尔值，前端用 muted badge 标记。
- Inputs: 实体状态、查询路径。
- Outputs: live 结果排除、历史结果可读、可解释的 fail-closed。

### REQ-ARC-007 Immutable price history

- `price_revisions`、`price_timelines`、`price_timeline_versions`、`price_timeline_segments` MUST 只追加，MUST NOT 提供删除路径。
- `model_price_ledger_bindings` MUST 按半开区间 `[effective_at, released_at)` 保留，MUST NOT 删除行；唯一允许的变更是把 `released_at` 置为关闭时刻（改绑与 model purge 走同一路径；Model Archive MUST NOT 写 `released_at`）。
- 数据库 MUST 把 `price_timeline_segments.price_revision_id`、`pricing_recalc_segments.price_revision_id`、`price_timeline_versions.timeline_id`、`price_timeline_segments (timeline_id, version)` 的 `on delete cascade` 改为 `restrict`，并安装 DELETE guard trigger。
- `model_prices` 是兼容缓存且迁移后移除；删除缓存行 MUST NOT 修改台账作用域时间轴。上游覆盖的增删改由台账作用域时间轴负责，并保留历史 revision/segment。
- `usage_events.price_revision_id` MUST 以 `NOT VALID` 建立 FK，并在维护窗口 `VALIDATE`；验证前 MUST 监控悬空值。
- 完整重算与摄入 MUST 继续从 timeline + revisions 读价；MUST NOT 依赖 `model_prices`。
- Inputs: 价格编辑、覆盖删除、重算、摄入。
- Outputs: 不可变历史、可解释的数据库拒绝、正确的重算/摄入。

### REQ-ARC-008 API contract

- `DELETE /api/{entity}/{id}` 对提供独立 HTTP 资源的可归档实体 MUST 表示 Archive，对代理实体 MUST 表示 Retire；响应 `204`。
- `POST /api/{entity}/{id}/archive`、`/restore` 对提供独立 HTTP 资源的可归档实体 MUST 接收 `{reason?}`；`/purge` 仅对有 purge 路径的实体存在并同样 MUST 接收 `{reason?}`；对这些实体，`POST /archive` 与 `DELETE` 等价，`DELETE` 不携带 reason；代理实体的 `DELETE` 表示 Retire，不存在 `POST /archive`。
- Archive MUST 幂等；Restore 活跃实体 `409`；Purge 未归档/未退役实体 `409`；Purge 有外部引用 `409`；不存在实体 `404`。
- HTTP Archive/Restore/Purge MUST 仅允许管理员会话；MUST NOT 扩大 System API Key scope。`admin_users` 的归档/恢复/purge MUST 只通过受控 CLI，不暴露 HTTP 端点；CLI 不受 HTTP 会话约束，但 MUST 要求显式确认并写审计。
- OpenAPI MUST 从 `3.0.0` 升到 `4.0.0`，并明确 `DELETE` 的可恢复/退役语义。
- Inputs: HTTP 请求、管理员会话、实体状态。
- Outputs: `204`/`409`/`404`、错误 `details`、OpenAPI 契约。

### REQ-ARC-009 Audit

- Archive/Restore/Retire/Purge MUST 写审计，包含 actor、action、target、reason 和 before snapshot。
- 审计 payload MUST 只含稳定元数据；MUST NOT 含 API key、代理凭据、密文、请求正文或完整 URL。
- 审计 MUST 能在实体 Purge 后继续回答“谁在何时归档/退役/永久删除了什么”。
- Inputs: 动作请求、实体快照。
- Outputs: 可追溯审计事实。

### REQ-ARC-010 Operational retention

- `PruneUsage` 与 `PruneAudit` MUST 由内置 durable scheduled task `retention.prune` 调度；MUST NOT 依赖隐式启动清理，MUST NOT 要求外部 cron 才能满足默认部署。
- 迁移 MUST seed 单个全局 task：key/kind 为 `retention.prune`、`subject_id=null`、`interval_seconds=600`、`cron_expression=*/10 * * * *`、enabled、`next_run_at=now()`；重复执行迁移 MUST NOT 覆盖运营者编辑的 cron 或 enabled。
- Task MUST 出现在 `/system/tasks`，MUST 使用既有 lease、run history 与 cron 编辑；手动触发 MUST 与 scheduled run 共享同一 lease，冲突返回 `409`。
- `api retention prune [--batch N] [--max-batches N]` MAY 保留为手动/break-glass 入口：只打开数据库，按有界批量调用 `PruneUsage` 与 `PruneAudit`，循环到两者均返回 0 或达到 `--max-batches`，并输出计数；它 MUST NOT 是默认部署的调度契约。
- `core_instances` 的 `state='pruned'` 行、`usage_import_batches`、`price_sync_runs` MUST 永久保留，MUST NOT 添加自动删除；MUST NOT 与实体 Archive/Retire 混用自动清理。
- 已归档/已退役实体 MUST NOT 自动 Purge；只有管理员显式操作。
- 价格历史 MUST 永久保留；usage/audit 保留期独立于实体生命周期。
- Inputs: 内置 scheduled task、保留期配置、手动触发。
- Outputs: 有界增长、可解释的保留策略。

### REQ-ARC-011 Migration and compatibility

- 新增列 MUST 为 nullable，MUST NOT 回填历史行；`archived_at`/`retired_at` 为 null 表示 live。
- `model_route_rules` MUST 使用 partial unique；`upstreams.name`、`upstreams_hub_key_id_idx`、`downstream_api_keys.key_sha256`、`proxy_subscriptions.name/url_fingerprint`、`admin_users.username`、`egress_proxies.name/node_key` MUST 在归档/退役期间保持唯一。
- 迁移 MUST 按 PR 拆分：价格 guard、upstream 回收站、models/keys、egress/subscriptions/routes、bindings/admin、retention scheduled task。
- 每个 PR MUST 自带 migration test 和 store integration test；涉及 HTTP API 的 PR MUST 自带 API contract test；涉及 UI 的 PR MUST 自带 UI test；MUST NOT 在 goose 事务内使用 `CREATE INDEX CONCURRENTLY`。
- Inputs: 迁移、测试、OpenAPI。
- Outputs: 可回滚的 schema、可验证的行为。

## Acceptance

- 归档 upstream 后：默认列表 404/隐藏，路由与 core snapshot 不含它，子表保留，restore 原样返回，purge 在 route/price/manual affinity/egress binding 存在时 409。
- 退役 egress/subscription 后：普通列表与 Xray 期望状态不含它，无 restore 端点，node_key 仍占用，port 已释放，绑定 upstream fail closed，purge 在外部引用存在时 409。
- 归档 model/key 后：core snapshot、认证、路由和默认列表排除；价格历史/usage 仍可读；restore 恢复原行。
- 归档 route 后：partial unique 允许新规则使用原 position；restore 冲突 409；target 归档时 restore 409。
- 归档 upstream_models 后：replace-set 不产生重复行；restore 要求两端活跃。
- 归档 admin 后：会话失效、system keys 撤销、OIDC identities 保留、最后一个 admin 不可归档；restore 不恢复 keys；CLI 的 archive/restore/purge 均有审计与确认。
- 价格 guard：DELETE revision/timeline/version/segment 被拒绝；DELETE model_prices 成功；重算与摄入仍正确。
- 台账生命周期：归档台账被排除在绑定选择、报价生成与价格更新候选之外，但仍可被事件时点解析与全量重算读取；model archive 保留绑定且 `released_at` 为 `null`；model purge 释放绑定；model restore 在绑定台账已归档时新建台账（带空洞）并写审计；`POST /api/price-ledgers/{id}/purge` 返回 `404`/`405`。
- 迁移测试：nullable 列、partial unique、FK restrict、DELETE trigger、usage FK `NOT VALID` 均通过。
- OpenAPI 4.0.0 契约测试覆盖 Archive/Retire/Restore/Purge 的 `204`/`409`/`404`。

## Related ADRs

- [ADR 0039：归档、回收站与不可变价格历史](../../adr/0039-archive-recycle-bin-and-immutable-price-history.md)
