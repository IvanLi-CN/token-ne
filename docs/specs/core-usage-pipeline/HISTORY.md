# Core 用量链路 主题历史

> 记录主题局部生命周期、兼容性与必要背景；ADR 取舍保留在 `docs/adr/`。

## Lifecycle / Compatibility

- 2026-12-02 新增本主题 Spec，覆盖 core 记账链路的启动不变式与配置获取健壮性。
- 与 ADR 0003（配置快照与用量边界）、ADR 0008（私有 spool 所有权）、ADR 0013（运行时管理 core 生命周期）兼容；本主题细化三者的启动与观测约束，不替换其决定。

## Replacements / Background

- 背景故障：2026-12-02 core `1.4.0` 部署时启动配置拉取未成功，spool 与观察者未挂载；运行中通过推送到达的配置不补挂。15:54–19:15（+08）约 1 万次请求未入库，且无告警。已通过重启 core 恢复记录；运维记录见 `192.168.31.11:/home/ivan/srv/maintenance/20261202-token-ne-usage-spool-restart.md`。
- 触发条件与部署/重启时序相关；具体失败类别因原实现丢弃错误结果而无法回溯，该诊断缺口由 `REQ-UPL-004` 关闭。

## Related Changes

- None. Record PR, commit, review, and compatibility references here.

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
