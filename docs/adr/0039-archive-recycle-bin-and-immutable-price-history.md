# ADR 0039: 归档、回收站与不可变价格历史

Status: Accepted.

## Context

删除审计发现，控制面的可管理实体大多直接 `DELETE` 行：`models`、`upstreams`、`downstream_api_keys`、`egress_proxies`、`proxy_subscriptions`、`model_route_rules`、`upstream_models` 都是行消失；只有 `system_api_keys.revoked_at` 和 `core_instances.pruned_at` 是已有的非删除状态。与此同时，`price_revisions`、`price_timelines`、`price_timeline_versions` 和 `price_timeline_segments` 没有任何生产删除路径，却仍以 `on delete cascade` 暴露误删风险；`docs/api.md` 与 ADR 0015 对“删除是否丢弃价格修订”的口径也不一致。

我们需要一套可恢复的移除语义、一个只覆盖上游的回收站、明确的永久删除边界，以及不可删除的价格历史。否则每次误删都会丢配置，价格重算和摄入又会因为 revision 被删而静默丢区段。

## Decision

- 领域词固定为 **Archive**（归档，可恢复移除）、**Recycle bin**（回收站，归档实体的集合视图）、**Restore**（恢复）、**Retire**（退役，不可恢复移除）、**Purge**（永久删除）、**Disable**（停用，`enabled=false`）和 **Immutable price history**（不可变价格历史）。软删除只作为实现机制，不作为领域词。
- 可归档实体为 `upstreams`、`models`、`downstream_api_keys`、`model_route_rules`、`upstream_models`、`admin_users`，统一使用 `archived_at`、`archived_by`、`archive_reason`。可退役实体为 `egress_proxies`、`proxy_subscriptions`，统一使用 `retired_at`、`retired_by`、`retire_reason`；它们不可恢复，只能 **Purge**。`archive_reason`/`retire_reason` 可选，UI 提供预设，审计必须记录 actor。`enabled` 与归档/退役是两件事，不改变 `enabled`。
- 归档总是允许存在 live 依赖；live 查询过滤归档/退役实体，依赖它的路径 fail closed，不直连、不静默回退。只有 **Purge** 检查引用并返回 409。上游归档保留其 bindings、catalog、policies、sync runs 和 automatic affinity；恢复时原样回来。代理退役同样 fail closed，但不可恢复。
- 恢复只清 `archived_at/by/reason`，保留 `enabled` 和子表；单独归档的子项保持归档；名称/HUB key/URL 冲突返回 409；admin 恢复不恢复已撤销的 System API Key。Route 恢复到原 `position`，位置被占用则 409，不自动追加。Retire 没有 restore。
- 唯一性：`upstreams.name`、`upstreams_hub_key_id_idx`、`downstream_api_keys.key_sha256`、`proxy_subscriptions.name/url_fingerprint`、`admin_users.username` 在归档/退役期间保留；`egress_proxies.inbound_port` 退役即释放；`egress_proxies.node_key` 保留占用；`model_route_rules(scope,position)` 使用 partial unique；`models` 与 `upstream_models` 使用 revive-by-PK，不建重复行。
- 第一版回收站 UI 只覆盖 `upstreams`；除 `upstream_models`（通过 upstream 编辑接口）与 `admin_users`（CLI）外，其他可归档实体只提供 API restore，不建独立回收站页面；退役代理没有回收站和 restore；`admin_users` 只通过 `api auth admin archive|restore|purge <username>` CLI 操作，不新增管理 API/UI。`GET /api/upstreams?state=active|archived|all` 默认 `active`，`state=all` 仅管理员；`GET /api/upstreams/{id}` 默认对归档行 404，`include_archived=true` 返回归档详情。
- `DELETE` 对提供独立 HTTP 资源的可归档实体表示 Archive，对 `egress_proxies`/`proxy_subscriptions` 表示 Retire；新增 `POST /archive`、`POST /restore`、`POST /purge`（提供独立 HTTP 资源的可归档实体）以及 `POST /purge`（退役代理）。archive 幂等；restore 活跃实体 409；purge 未归档/未退役实体 409；purge 有外部引用 409。HTTP archive/restore/purge 全部保持管理员会话；admin CLI 单独受控，不新增 System API Key scope。
- Purge 只删除实体自有子表：key → affinity；subscription → 其 egress nodes；upstream → bindings/catalog/policies/sync runs 和 automatic affinity；model → affinity bindings；admin → system keys/OIDC identities/auth flows；admin purge 前 MUST 把 `auth_settings.updated_by` 置空或阻止。外部引用（route、price、manual affinity、egress binding）必须先清理。价格历史、`usage_events`、`audit_events` 和 `price_source_sync_marks` 永不随实体 purge。
- `price_revisions`、`price_timelines`、`price_timeline_versions`、`price_timeline_segments` 只追加、不可删除；把 `00032` 的 cascade 改为 restrict，并加 DELETE guard trigger。`model_prices` 仍是当前覆盖缓存，保留硬删。`usage_events.price_revision_id` 的 FK 以 `NOT VALID` 建立、择机 `VALIDATE`。
- OpenAPI 从 `3.0.0` 升到 `4.0.0`；archive/restore/retire/purge 都写 before snapshot 审计，凭据和密文不得进入审计 payload。`PruneUsage`/`PruneAudit` 调度、`core_instances` pruned 行保留期、`usage_import_batches`/`price_sync_runs` 保留期作为同一 SPEC 的运维保留章节单独实现，不阻塞本 ADR 的归档改造。

## Considered Options

- **继续硬删除，只补审计**：实现最小，但误删不可恢复，回收站需求无法满足。拒绝。
- **统一 `deleted_at` 软删除**：常见做法，但“删除后还能恢复”与领域词冲突，且 `archived` 已在文档生命周期和 HUB Key 中使用。选择 `archived_at` 并明确 Archive/Purge 两层语义。
- **归档时级联归档所有子表**：恢复要递归重建，容易漏；上游归档保留子表、live 过滤更简单。拒绝。
- **归档时禁止 live 依赖**：每个实体一套 409 规则，回收站无法处理仍有引用的上游；统一为“归档允许，live fail closed，purge 检查”。拒绝。
- **允许删除价格 revision/timeline**：会破坏完整重算、摄入和历史计费归因；改为不可删。拒绝。
- **自动过期 purge**：会把回收站变成定时数据丢失；第一版只手动 purge。拒绝。
- **代理实体也使用 Archive 并支持恢复**：与产品决定冲突；退役是单向操作，恢复路径是新建代理/订阅并重新绑定。拒绝。
- **代理实体直接硬删除**：会丢失历史归因与 `node_key` 占用语义；Retire 保留行，Purge 才删除。拒绝。

## Consequences

正面：

- 误删的上游及其完整配置可从回收站恢复；其他可归档实体也保留审计与恢复能力。
- 代理退役是单向的：误退役只能新建代理/订阅并重新绑定；`node_key` 保留到 purge，防止静默重建。
- live 路径与历史路径分离：归档/退役实体不再参与路由、认证或快照，但历史用量仍可读。
- 价格重算和摄入继续依赖不可变 revision/timeline；误删会被数据库拒绝。
- 唯一性和恢复语义可预测：名称、HUB key、URL、key hash 保留；端口释放；route position 冲突显式 409。

负面：

- 所有 live 读取路径都必须显式过滤 `archived_at`/`retired_at`；`snapshot_build.go`、路由解析、usage ingest、catalog、recalc 和 egress 分配是高风险点。
- 归档/退役行长期占用名称/HUB key/URL/key hash/`node_key`；purge 才能释放。运营需要接受“可归档实体先恢复或永久删除，退役代理只能永久删除，才能复用名称”。
- 回收站第一版只覆盖上游；其他可归档实体按 API、upstream 编辑接口或 admin CLI 恢复；退役代理没有 restore。这是有意的范围收敛。
- `usage_events.price_revision_id` 的 FK 验证需要维护窗口；`price_timeline_*` 的 cascade 改 restrict 会改变测试清理顺序。
- OpenAPI 4.0.0 是行为破坏：`DELETE` 不再保证行消失，客户端必须读取归档/退役语义。

## References

- `../specs/model-upstream-management/SPEC.md`
- `../specs/price-timeline/SPEC.md`
- `../specs/egress-proxy/SPEC.md`
- `../specs/proxy-subscription/SPEC.md`
- `../specs/conversation-affinity/SPEC.md`
- `../specs/usage-analytics/SPEC.md`
- `../api.md`
- `../adr/0015-catalog-sync-mark-vs-model-acceptance.md`
