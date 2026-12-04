# 归档、退役与保留实现

> 当前有效规范以 `./SPEC.md` 为准；这里记录实现覆盖、rollout 事实与剩余缺口。

## Status

PR1 价格历史 guard、PR2 upstream 归档与回收站、PR3 models/keys 归档、PR4 egress/subscriptions 退役与 routes 归档已实现；bindings/admin 与保留期尚未开始。

## Planned Slices

1. 价格历史 guard：已完成。`00033_price_history_guard.sql` 将历史 FK 改为 `restrict`、安装 DELETE trigger、以 `NOT VALID` 建立 `usage_events.price_revision_id` FK；迁移测试覆盖约束动作与触发器。
2. Upstream 归档：已完成。`00034_upstream_archive.sql`、archive/restore/purge store、live 过滤、回收站 API 与计数投影、`/upstreams/trash` UI、OpenAPI 4.0.0。
3. Models 与 downstream keys 归档：已完成。`00035_model_key_archive.sql`、archive/restore/purge、archived model revive + 新 timeline version、snapshot/auth/usage/recalc/affinity 过滤、OpenAPI。
4. Egress 与 subscriptions 退役、routes 归档：已完成。`00036_egress_route_lifecycle.sql` 新增 `retired_at/by/reason` 与 `archived_at/by/reason`，以 partial unique 替换 route position 唯一索引；store/HTTP 实现 retire/purge、archive/restore/purge、端口释放、`node_key` 保留、refresh 跳过、原位置恢复冲突与 live 过滤；Web 改用退役/归档措辞，OpenAPI 4.0.0。
5. `upstream_models`、`admin_users` 归档；运维保留期与文档收口。

## Current Gaps

- `upstream_models`、`admin_users` 归档与保留期尚未实现。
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
- PR4：PostgreSQL 19 上以 `TEST_DATABASE_URL=...&options=-c%20token_ne.test_allow_price_history_delete%3Don` 执行 `go test -p 1 ./...` 全量通过；`gofmt`、`go vet ./...` 通过；Web `bun run typecheck`、`bun run test`、`bun run lint` 通过（lint 仅既有警告）。
- `cd server && go vet ./...`：通过。
