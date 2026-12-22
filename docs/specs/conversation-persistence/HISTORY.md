# 持久化会话 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 新增主题，Lifecycle=active；只取代 `realtime-dashboard` 与 `navigation-ia` 中列出的工作集/历史页限制，不取代 `conversation-affinity` 的任何条款。
- 被取代的条款：`realtime-dashboard` REQ-LIVE-006 仅「MUST NOT 提供可搜索的独立会话历史页或无锚点的跨会话列表」的绝对限制（工作集键与归一化仍保留）、REQ-LIVE-010 仅「会话 MUST 只来自 Working set」的绝对范围（「离开窗口后 MUST 从实时视图移除」仍保留）、REQ-LIVE-021 仅「本主题 MUST NOT 新增自己的持久化字段」对会话实体的限制（工作集内存与不写 spool 仍保留）、REQ-LIVE-027 仅「详情页只覆盖工作集」的限制（实时详情与 URL 原始键保护仍保留）及其 Out of scope 的会话历史页条目；`navigation-ia` REQ-NAV-002 仅「本主题新增页面 MUST NOT 要求新增 SSE topic」的绝对限制（`live.sessions` 由本主题拥有）、REQ-NAV-004 仅「会话仍只来自在途与最近 5 分钟完成事件」的绝对范围、REQ-NAV-011 仅「会话 MUST 保持 5 分钟工作集语义」的绝对范围及其 Out of scope 的会话历史检索条目。
- 保留不变：工作集实时视图（`live.conversations`、`live.active`、`live.records`）、亲和绑定与选路（`conversation-affinity`）、会话详情 URL 原始键保护。
- 兼容性：未安装插件时不产生新必需配置、附加网络请求或行为变化，只出现 `source=gateway` 的持久会话；显式 `prompt_cache_key` 客户端若使 `session_key ≠ X-Session-Id`，则插件元数据无法关联，只显示「无 OMP 元数据」。

## Replacements / Background

- 背景见 ADR 0032（OMP `X-Session-Id` 回退）与 ADR 0055（会话改为持久化实体，OMP 元数据由可选插件补入）。
- 起因：工作集视图无法回答窗口外的会话历史问题，且 OMP 客户端侧信息（标题、目录、模型、状态）在网关不可见，只能由客户端侧插件补入。
- 设计边界：网关仍是记账权威，插件只上报元数据；正文与内容归档仍是非目标。

## Related Changes

- None. Record PR, commit, review, and compatibility references here; do not add task history to `SPEC.md`.

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
