# Core 用量链路 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实。

## Current Status

- Implementation: 已实现；数据库集成测试待有 TEST_DATABASE_URL 的环境实跑，尚未部署到 101
- Lifecycle: active
- Catalog note: None

## Implementation Coverage

- `REQ-UPL-001`、`REQ-UPL-005`：`core/src/main.rs` 在绑定数据面监听前 `Spool::open_default` 并挂载观察者；`core/src/usage_client.rs` 的 supervisor 等待首份配置后收敛限额；`CoreState::apply` 不再影响挂载状态。
- `REQ-UPL-002`：spool 打开失败经 `?` 使进程非零退出，监听端口尚未绑定。
- `REQ-UPL-003`：`core/src/spool/mod.rs` 新增 `record_drop`，观察者追加失败计入 `dropped_total` 并 WARN。
- `REQ-UPL-004`：`core/src/telemetry.rs` 的 `acquire_initial_config` 与周期拉取对所有失败记录类别并回退缓存；冷启动无缓存不 ready。
- `REQ-UPL-006`：core status/heartbeat 增加 `spool.attached`，`/metrics` 增加 `token_ne_core_spool_attached`；控制面 `Spool.Attached`、`live.system.spool.attached`、`instances[].spool_attached` 与 `/live` 运行态徽章已接通。
- `REQ-UPL-007`：`Runtime.reconcile` 收集待启动容器，事务提交后再 `Start`；元数据探测容器保持权重 0。

## Verification

- `cargo test --manifest-path core/Cargo.toml`：全部通过（含 `startup_pull_failures_fall_back_to_the_cache`、`observer_records_usage_before_any_config_is_applied`、`spool_append_failure_counts_a_dropped_event`）。
- `go build ./...`、`go test ./internal/cores/... ./internal/live/... ./internal/store/...`、`go vet`：通过。
- `bun run typecheck`、`bun run test`（`features/live/page.test.tsx`、`demo/mock/transport.test.ts`）：通过。
- `TestReconcileCommitsTheInstanceRowBeforeStart`：需要 `TEST_DATABASE_URL`，本地未实跑。

## Coverage / rollout summary

- 当前尚未记录额外 rollout 事实。

## Remaining Gaps

- 数据库集成测试 `TestReconcileCommitsTheInstanceRowBeforeStart` 需要在带 PostgreSQL 的环境实跑。
- 尚未部署到 101；部署后按 `spool.attached` 与摄入计数做一次验收。
- obs 栈告警规则（`token_ne_core_spool_attached == 0`）不在本仓库，部署时另行加入。
- 2026-12-02 丢失窗口未回补。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
