# 实时管理界面 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 2026-12-21：规范扩展：统一实时统计窗口（`5m/1h/24h/48h/1w/All`；实时工作区全局默认 `24h`，会话详情默认 `All`，上游卡片/详情默认 `24h`）、会话/上游/模型 gateway 小时汇总与 duration/TTFT/TTFB 直方图、卡片调用记录合并全部在途且只按调用开始时间倒序（无在途优先、在途不占终态上限）、实时记录终态原地更新与等待终态/状态未知、亲和快照发布窗口 2s 与 core 空闲上报 0.5s。模型/错误/热图/记录/当前态保持 5m 或实时。取舍见 [ADR 0056](../../adr/0056-session-upstream-model-usage-rollups.md) 与 [ADR 0057](../../adr/0057-live-statistics-window-selector.md)。
- 2026-12-09：实时记录从“只展示终态”扩展为“默认展示在途请求 + 最近 5 分钟终态记录”；新增 `terminal_only=1` 仅终态开关、按收到请求时间倒序合并与按 `request_id` 去重、在途抽屉、暂停冻结行集合但更新已有行；暂停期间切换仅终态/状态筛选会隐藏在途行且不把筛选不可见误标为状态未知，在途抽屉使用 hub `unknown` 与终态耗时，筛选隐藏后重新出现不计新增；由 Web 组合 `live.active` 与 `live.records`，wire 契约不变。取舍见 [ADR 0047](../../adr/0047-live-records-merge-active-client-side.md)。
- 2026-12-01：新增主题，`Lifecycle=active`。
- 2026-12-08：终态 topic 合并窗口从 5s 收紧到 2s，实时概览的 KPI、记录与工作集可见延迟随之下降；在途 KPI 与实例在途计数纳入活跃快照溢出，未知记录不再计入实例在途。
- 2026-12-06：亲和可见性扩展纳入本主题：5 分钟工作集亲和快照、每模型 chip、会话/上游详情页、URL 深链与长列表虚拟化；上游卡片点击从就地筛选记录改为进入详情页。
- 2026-12-07：详情页落地：`/live/conversations/:downstream_key_id/:prompt_cache_key` 与 `/live/upstreams/:id`（`?section=conversations|models|records`）可深链、可刷新；scoped 调用记录用 `GET /api/affinity-bindings/.../requests`（复合 keyset 游标 + `00046` 索引）与 `live.records` 实时尾部；上游详情由 `live.upstream-detail` 提供对话/模型分页与 3×4 批量指标；文档级 `no-referrer`。
- 2026-12-07：评审回合落地：实时页筛选/排序入 URL、实时记录表与模型性能表窗口化、上游卡片网格窗口化（会话列表补行语义）、两 topic 的 `captured_at` 对账、卡片导航不再用 `role=link` 包裹按钮、上游亲和 tooltip 改为可聚焦控件、上游详情返回上游网格、上游详情长文本单元格单行截断、任意归一化 `prompt_cache_key` 形态可深链（路径段双层编码，路由解一层、页面解一层；`.` 与 `..` 除外），以及上游详情的过滤/层级用例重写。仍未实现：路由决策/出站代理/实例列表窗口化、响应头级 `Referrer-Policy`、记录详情抽屉 URL 化、`affinity_previous_upstream_id` 列。
- 2026-12-06：亲和可见性落地：`live.conversations[].affinity[]` 与 `live.upstreams.{affinity_conversations,affinity_models}` 由每 tick 的 5 分钟工作集快照生成并共享 `captured_at`；会话卡片改为每模型亲和 chip + 每模型一行 tooltip，移除主信息行的下游 Key/模型列表与逐卡亲和请求；上游卡片显示亲和对话数/模型。
- 2026-12-06：范围协调：PRD FR-28 原先“不提供会话历史页”改为“不提供可搜索的会话历史页或无锚点的跨会话列表”，并显式允许单一会话/单一上游的 scoped 调用记录（含更早记录）、会话/上游详情页，以及上游详情内锚定该上游的 5 分钟工作集对话/模型列表；上游详情的今日指标属于独立历史聚合，不进入 5 分钟亲和快照。5 分钟工作集口径不变。
- 该主题把 PRD“后续演进”中的 SSE 实时管理界面提前为当前范围；正文留证仍在后续演进，不属于本主题。
- 旧 core 不影响本主题上线：实时能力通过 `/internal/v1/meta` 协商，未声明的实例只失去在途快照。

## Replacements / Background

- owner 明确要求参考 codex-vibe-monitor 的 Dashboard 与 Live 完整实现实时界面，并必须使用 SSE 保证时效。
- 现有总览与统计以 60 秒轮询读取终态聚合；用量事件只在请求终态产生，核心只暴露 `inflight` 计数，因此逐条在途与工作集没有数据来源。
- 2026-12-07：实时记录筛选的模型、解析后模型、上游与下游 Key 由自由文本改为可搜索下拉（模型按模型 ID，上游按名称或记录 ID，Key 按名称、记录 ID 或 key 值；上游与 Key 提交所选记录 ID）；共享的 `SearchSelect` 增加不展示的关键词通道，使 ID 可搜而不弄脏输入框，列表都带空值项，单项筛选可以单独清掉。同时把筛选行六个字段统一为同宽同高：控制台桌面端默认尺寸的表单控件与按钮外高一律 40px，原先 `.input`、`.multi-select-trigger` 等写死的 44px 已清退，44px 只保留在窄屏媒体查询与只渲染于窄屏的控件里；分段控件为容器 40px、项 32px。
- 设计结论：新增 `/live` 页面；单一 SSE 通道；core 有界活跃快照 + 控制面 500ms 差量聚合；可选 `prompt_cache_key` 元数据；不采集正文。
- 传输与数据面取舍见 [ADR 0022](../../adr/0022-live-sse-with-core-active-snapshot.md)；会话元数据边界见 [ADR 0023](../../adr/0023-live-conversation-metadata-only.md)。

## Related Changes

- 2026-12-11：一级导航与页面归属迁移到 [`../navigation-ia/SPEC.md`](../navigation-ia/SPEC.md)；`/live` 单页与 `view` 查询参数不再有效，实时通道、面板与时效契约继续由本 spec 承载。
- 2026-12-19：上游详情由 `/live/upstreams/:id?section=` 迁到 `/upstreams/:id/:tab`（对话/模型/记录/路由/设置），设置分区承载完整编辑器；旧路径重定向到对应分区，见 [ADR 0054](../../adr/0054-upstream-detail-tabs-and-settings.md)。

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
- 2026-12-12：「仅终态」开关与 `terminal_only` 查询参数移除；仅终态视图只由状态筛选隐式进入，暂停与筛选语义不变。
