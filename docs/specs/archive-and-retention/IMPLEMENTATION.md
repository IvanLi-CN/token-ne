# 归档、退役与保留实现

> 当前有效规范以 `./SPEC.md` 为准；这里记录实现覆盖、rollout 事实与剩余缺口。

## Status

PR1 价格历史 guard、PR2 upstream 归档与回收站、PR3 models/keys 归档已实现；egress/routes、bindings/admin 与保留期尚未开始。

## Planned Slices

1. 价格历史 guard：已完成。`00033_price_history_guard.sql` 将历史 FK 改为 `restrict`、安装 DELETE trigger、以 `NOT VALID` 建立 `usage_events.price_revision_id` FK；迁移测试覆盖约束动作与触发器。
2. Upstream 归档：已完成。`00034_upstream_archive.sql`、archive/restore/purge store、live 过滤、回收站 API 与计数投影、`/upstreams/trash` UI、OpenAPI 4.0.0。
3. Models 与 downstream keys 归档：已完成。`00035_model_key_archive.sql`、archive/restore/purge、archived model revive + 新 timeline version、snapshot/auth/usage/recalc/affinity 过滤、OpenAPI。
4. Egress 与 subscriptions 退役：`retired_at/by/reason`、端口释放、node_key 保留、refresh 跳过、无 restore。
5. Route、upstream_models、admin_users 归档；运维保留期与文档收口。

## Current Gaps

- Egress/subscriptions/routes、bindings/admin 的 live 过滤尚未实现。
- `usage_events.price_revision_id` 仍是 `NOT VALID`，需要在维护窗口执行 `VALIDATE CONSTRAINT`。
- `PruneUsage`/`PruneAudit` 在本仓库没有调用点。
- `core_instances` pruned 行、`usage_import_batches`、`price_sync_runs` 的保留期未定义实现。

## Evidence

已执行：

- `cd server && go test ./migrations`：通过。
- `cd server && TEST_DATABASE_URL=... go test ./migrations -run TestPriceHistoryGuard -v`：真实 PostgreSQL 通过。
- `cd server && TEST_DATABASE_URL=... go test -p 1 ./...`：真实 PostgreSQL 全量通过，22 个包 ok。
- PR2：PostgreSQL 19 上 `go test -p 1 ./...` 全量通过；Web `bun run typecheck`、`bun run test`、`bun run lint` 通过（lint 仅既有警告）。
- PR3：PostgreSQL 19 上全量通过；archived model 的 snapshot/live/affinity/recalc 回归已覆盖。
- `cd server && go vet ./...`：通过。
