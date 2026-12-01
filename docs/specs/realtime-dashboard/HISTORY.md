# 实时管理界面 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 2026-12-01：新增主题，`Lifecycle=active`。
- 该主题把 PRD“后续演进”中的 SSE 实时管理界面提前为当前范围；正文留证仍在后续演进，不属于本主题。
- 旧 core 不影响本主题上线：实时能力通过 `/internal/v1/meta` 协商，未声明的实例只失去在途快照。

## Replacements / Background

- owner 明确要求参考 codex-vibe-monitor 的 Dashboard 与 Live 完整实现实时界面，并必须使用 SSE 保证时效。
- 现有总览与统计以 60 秒轮询读取终态聚合；用量事件只在请求终态产生，核心只暴露 `inflight` 计数，因此逐条在途与工作集没有数据来源。
- 设计结论：新增 `/live` 页面；单一 SSE 通道；core 有界活跃快照 + 控制面 500ms 差量聚合；可选 `prompt_cache_key` 元数据；不采集正文。
- 传输与数据面取舍见 [ADR 0022](../../adr/0022-live-sse-with-core-active-snapshot.md)；会话元数据边界见 [ADR 0023](../../adr/0023-live-conversation-metadata-only.md)。

## Related Changes

- None. Record PR, commit, review, and compatibility references here; do not add task history to `SPEC.md`.

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
