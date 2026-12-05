# 归档、退役与保留实现

> 当前有效规范以 `./SPEC.md` 为准；这里记录实现覆盖、rollout 事实与剩余缺口。

## Status

PR1 价格历史 guard、PR2 upstream 归档与回收站、PR3 models/keys 归档、PR4 egress/subscriptions 退役与 routes 归档、PR5 bindings/admin 生命周期与显式保留期已实现；PR6 把保留期清理接入内置 scheduled task，默认部署不再需要外部 cron。archive-and-retention 主题完成。PR5/PR6 不新增 HTTP 端点，OpenAPI 保持 4.0.0。

## Planned Slices

1. 价格历史 guard：已完成。`00033_price_history_guard.sql` 将历史 FK 改为 `restrict`、安装 DELETE trigger、以 `NOT VALID` 建立 `usage_events.price_revision_id` FK；迁移测试覆盖约束动作与触发器。
2. Upstream 归档：已完成。`00034_upstream_archive.sql`、archive/restore/purge store、live 过滤、回收站 API 与计数投影、`/upstreams/trash` UI、OpenAPI 4.0.0。
3. Models 与 downstream keys 归档：已完成。`00035_model_key_archive.sql`、archive/restore/purge、archived model revive + 新 timeline version、snapshot/auth/usage/recalc/affinity 过滤、OpenAPI。
4. Egress 与 subscriptions 退役、routes 归档：已完成。`00036_egress_route_lifecycle.sql` 新增 `retired_at/by/reason` 与 `archived_at/by/reason`，以 partial unique 替换 route position 唯一索引；store/HTTP 实现 retire/purge、archive/restore/purge、端口释放、`node_key` 保留、refresh 跳过、原位置恢复冲突与 live 过滤；Web 改用退役/归档措辞，OpenAPI 4.0.0。
5. Bindings、admin 与保留期：已完成。`00037_binding_admin_lifecycle.sql` 为 `upstream_models` 与 `admin_users` 增加 nullable archive 列和 partial index，不放松 PK/unique；upstream 编辑器以 tombstone/revive 替换删除，catalog import 会 revive 归档 binding；admin 通过 `api auth admin archive|restore|purge <username> --confirm <username> [--reason TEXT]` 操作，archive 递增 `session_version`、撤销 system keys、失效未完成 auth flows、保留 OIDC，purge 清理 `auth_settings.updated_by` 与自有子表。
6. 保留期内置调度：已完成。`00038_retention_scheduled_task.sql` 以 `on conflict (key) do nothing` seed 全局 `retention.prune` task；`server/internal/retention` 在 scheduler tick 中 claim due task，按 1000 行 × 最多 10 批清理 gateway usage 与 audit，写入既有 lease、run history 与 `retention.prune` 审计；`/system/tasks` 可见并可编辑 cron，手动运行复用同一 lease。`api retention prune` 保留为手动/break-glass 入口。

## Current Gaps

- `usage_events.price_revision_id` 仍是 `NOT VALID`，需要在维护窗口执行 `VALIDATE CONSTRAINT`。

## Retention

- 内置 task：key/kind `retention.prune`、`subject_id=null`、`interval_seconds=600`、默认 cron `*/10 * * * *`、enabled、`next_run_at=now()`。迁移使用 `on conflict (key) do nothing`，运营者编辑的 cron/enabled 不会被覆盖。
- Scheduler：`cmd/api` 与 proxysub scheduler 并行启动两个 loop，共享 `schedulerCtx`；`retention.Service.RunScheduler` 默认 30s tick，`ClaimDueScheduledTask(kind, 10m)` 循环 claim 并执行。两个 goroutine 在 shutdown 时一起等待，不串行化。
- Run：先 `StartScheduledTaskRun`；每批续租后调用 `PruneUsage(now, 1000)` 与 `PruneAudit(now, 1000)`，两者均为 0 或达到 10 批停止；summary 为 `usage_events`、`audit_events`、`batches`。scheduled 成功用 cron 计算下一次，失败按 proxysub 的 backoff 语义重试；manual 保留 `next_run_at` 并 `preserveEdited=true`。
- 审计：action `retention.prune`、target type `scheduled_task`、target id `retention.prune`；scheduled actor 为 `scheduler`，manual 使用调用者 audit。
- 手动/break-glass：`api retention prune [--batch N] [--max-batches N]` 只打开数据库，按有界批量调用 `PruneUsage` 与 `PruneAudit`，循环到两者均返回 0 或达到 `--max-batches`，并输出计数；它不是默认部署的调度契约。
- `PruneUsage` 只删除 `source='gateway'` 的 usage；`PruneAudit` 只删除 audit。`core_instances` `state='pruned'` 行、`usage_import_batches`、`price_sync_runs` 永久保留，不提供自动删除。
- 已归档/已退役实体不会自动 purge；价格历史永久保留。

## Evidence

已执行：

- `cd server && go test ./migrations`：通过。
- `cd server && TEST_DATABASE_URL=... go test ./migrations -run TestPriceHistoryGuard -v`：真实 PostgreSQL 通过。
- `cd server && TEST_DATABASE_URL=... go test -p 1 ./...`：真实 PostgreSQL 全量通过，22 个包 ok。
- PR2：PostgreSQL 19 上 `go test -p 1 ./...` 全量通过；Web `bun run typecheck`、`bun run test`、`bun run lint` 通过（lint 仅既有警告）。
- PR3：PostgreSQL 19 上全量通过；archived model 的 snapshot/live/affinity/recalc 回归已覆盖。
- PR4：PostgreSQL 19 上以 `TEST_DATABASE_URL=...&options=-c%20token_ne.test_allow_price_history_delete%3Don` 执行 `go test -p 1 ./...` 全量通过；`gofmt`、`go vet ./...` 通过；Web `bun run typecheck`、`bun run test`、`bun run lint` 通过（lint 仅既有警告）。
- PR5：PostgreSQL 19.0（`postgres:19.0-alpine`）干净数据库上以相同 `TEST_DATABASE_URL=...&options=-c%20token_ne.test_allow_price_history_delete%3Don` 执行 `go test -p 1 -count=1 ./...` 全量通过，22 个有测试的包 ok；`gofmt -l .` 为空、`go vet ./...` 通过；`go test ./migrations -run TestBindingAdminLifecycleMigration -v` 通过，覆盖 00037 Up/Down/Up、nullable 列、partial index 与既有 PK/unique 保留。
- PR5 集成覆盖：binding tombstone/revive（含改名）、catalog import revive、archived binding 从 capabilities/catalog/live candidates/route preview/core snapshot 排除；admin archive/restore/purge、last-admin guard、system key 撤销、OIDC 保留、auth flow 失效、`auth_settings.updated_by` 清空、CLI `--confirm` 解析。
- PR6：PostgreSQL 19.0（`postgres:19.0-alpine`）干净数据库上以相同 `TEST_DATABASE_URL=...&options=-c%20token_ne.test_allow_price_history_delete%3Don` 执行 `go test -p 1 -count=1 ./...` 全量通过，23 个有测试的包 ok（新增 `internal/retention`）；`gofmt -l .` 为空、`go vet ./...` 通过。
- PR6 迁移与服务覆盖：`go test ./migrations -run TestRetentionScheduledTaskMigration -v` 通过，覆盖 00038 Up/Down/Up、key/kind、nullable subject、600 秒、默认 cron、enabled、`next_run_at`、operator edit 保留与 run cascade；`go test ./internal/retention -v` 覆盖 scheduled 成功计数、manual 保留 `next_run_at`、busy lease `ErrRunning`、部分失败与 start failure；`go test ./internal/httpapi -run TestRetention -v` 覆盖 plan catalogue、manual run 与 409。
- PR6 Web：`bun run typecheck`、`bun run test`（46 个文件、335 个测试）、`bun run lint`（7 warnings / 3 infos，无错误）通过。
- `cd server && go vet ./...`：通过。
