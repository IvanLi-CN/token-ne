# 归档、退役与保留主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。

## 2026-12-05 PR5：bindings/admin 生命周期与显式保留期

- `upstream_models` 改为 tombstone/revive：编辑器移除 binding 时写 `archived_at/by/reason`，保留 `(upstream_id, upstream_model_id)` PK 与 `(upstream_id, model_id)` 唯一占用；重新添加同一 `model_id` 会 revive 原行，即使 `upstream_model_id` 改变。catalog import 同样 revive 归档 binding，不再把归档行当作 live 冲突。
- `admin_users` 通过受控 CLI 归档：`api auth admin archive|restore|purge <username> --confirm <username> [--reason TEXT]`。archive 递增 `session_version`、撤销该 admin 的 system keys、删除未完成 auth flows、保留 OIDC identities；最后一个活跃 admin 不可归档；restore 不恢复已撤销 key；purge 清空 `auth_settings.updated_by` 并删除自有子表，审计保留。
- `api retention prune [--batch N] [--max-batches N]` 成为唯一运维删除入口，只按有界批量执行 `PruneUsage`/`PruneAudit`；调度由外部 cron 负责，API 不在启动或后台隐式删除。`core_instances` `state='pruned'`、`usage_import_batches`、`price_sync_runs` 声明为永久保留。
- 迁移 `00037_binding_admin_lifecycle.sql` 只增加 nullable 列与 partial index，不放松既有唯一约束；PR5 不新增 HTTP 端点，OpenAPI 保持 4.0.0。

## 2026-12-04 需求锁定

- 删除审计确认：`models`、`upstreams`、`downstream_api_keys`、`egress_proxies`、`proxy_subscriptions`、`model_route_rules`、`upstream_models` 都是物理删除；`price_revisions`/`price_timelines` 无生产删除路径但缺少数据库保护。
- 采用 **Archive**（可恢复）、**Retire**（不可恢复）、**Purge**（物理删除）三层语义；`Disable` 仍只表示 `enabled=false`。
- 回收站第一版只覆盖 `upstreams`；代理实体退役后不提供 restore，恢复路径是新建并重新绑定。
- 价格历史改为不可删；`model_prices` 保留为当前覆盖缓存，可硬删。
- OpenAPI 计划从 `3.0.0` 升到 `4.0.0`，因为 `DELETE` 行为变化属于不兼容契约变更。
