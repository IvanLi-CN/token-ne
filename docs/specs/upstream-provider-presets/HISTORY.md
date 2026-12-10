# 上游厂商预设 — 生命周期与背景

- 2026-12-09：建立主题 Spec。背景：上游接入需要管理员手工记住各厂商的 Base URL、端点路径、会话头与参数差异；参考 sub2api 的 Platform + Account Mode + API Protocol、CLIProxyAPI 的 `openai-compatibility` Provider Group、AxonHub 的 Channel Type + per-provider transformer。
- 决策：预设是控制面数据，core 只执行通用兼容覆盖；不写 per-provider transformer；不要求下游客户端新增 header、UA、session ID 或参数。
- 范围：A 预设填充、B 请求头/请求体默认值、C 声明式重写一次交付；C 仍受 core capability 门禁，旧 core 不接收不支持字段。
- 后续：实现完成后在本文件记录 rollout、兼容性与替换关系，不复制 ADR 的完整取舍理由。

- 2026-12-09：完成控制面、core 与 Web 实现；迁移 `00052_upstream_provider_presets.sql`；新增五项 core capability 与按 core 声明的快照过滤。
- 2026-12-10：目录新增 Command Code Provider API（`commandcode`），目录版本升到 2。
