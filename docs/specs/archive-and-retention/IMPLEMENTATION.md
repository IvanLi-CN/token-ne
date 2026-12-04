# 归档、退役与保留实现

> 当前有效规范以 `./SPEC.md` 为准；这里记录实现覆盖、rollout 事实与剩余缺口。

## Status

未开始。需求契约已落，尚未修改 schema、store、API、Web 或测试。

## Planned Slices

1. 价格历史 guard：`00032` cascade 改 restrict、DELETE trigger、`usage_events.price_revision_id` FK `NOT VALID`、重算/摄入回归测试。
2. Upstream 归档：`archived_at/by/reason`、live 过滤、回收站 API、`/upstreams/trash` UI、OpenAPI 4.0.0。
3. Models 与 downstream keys 归档：revive-by-PK、snapshot/auth 过滤、affinity 保留、restore/purge。
4. Egress 与 subscriptions 退役：`retired_at/by/reason`、端口释放、node_key 保留、refresh 跳过、无 restore。
5. Route、upstream_models、admin_users 归档；运维保留期与文档收口。

## Current Gaps

- 所有 live 读取路径尚未过滤 `archived_at`/`retired_at`。
- `price_timeline_*` 仍使用 `on delete cascade`；DELETE guard 未实现。
- `PruneUsage`/`PruneAudit` 在本仓库没有调用点。
- `core_instances` pruned 行、`usage_import_batches`、`price_sync_runs` 的保留期未定义实现。
- OpenAPI 仍为 `3.0.0`，尚无 archive/retire/restore/purge 端点。

## Evidence

尚无实现证据。迁移与集成测试落盘后在此记录命令、结果和覆盖范围。
