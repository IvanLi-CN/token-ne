# Core 用量链路 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实。

## Current Status

- Implementation: 未开始
- Lifecycle: active
- Catalog note: None

## Implementation Coverage

- Requirement coverage: 无；`REQ-UPL-001` 至 `REQ-UPL-007` 均待实现。
- Verification commands: 待实现后填写（core: `cargo test`；控制面: `go test ./server/internal/cores/...`；Web: 运行态组件测试）。
- Rollout facts: 2026-12-02 故障已通过重启 core 恢复记录；丢失窗口未回补。

## Coverage / rollout summary

- 当前尚未记录额外 rollout 事实。

## Remaining Gaps

- `REQ-UPL-001`、`REQ-UPL-002`、`REQ-UPL-005`：core 启动挂载时机、限额收敛与结构性失败语义。
- `REQ-UPL-003`：追加失败的丢弃计数与日志。
- `REQ-UPL-004`：配置拉取全分支缓存回退与告警。
- `REQ-UPL-006`：`spool.attached` 合同、指标、控制面透传与 `/live` 运行态。
- `REQ-UPL-007`：reconcile 的实例行提交顺序。
- 实现时同步更新：`docs/spool.md`（挂载不变式、观测字段）、`docs/protocol.md`（status/heartbeat 字段）。
- 另行登记、不在本主题范围：观察者在请求终态同步 `fsync` 写 spool，与 ADR 0003 的异步队列描述不一致。

## Related Changes

- None

## References

- `./SPEC.md`
- `./HISTORY.md`
