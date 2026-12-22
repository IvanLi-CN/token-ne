# 实时管理界面 实现状态

> 当前有效规范仍以 `./SPEC.md` 为准；共享接口以 `./contracts/live-events.md` 为准。这里记录实现覆盖、验证命令与 rollout 事实。

## Current Status

- Implementation: 实时页、亲和可见性、会话/上游详情页与 scoped 记录均已实现；2026-12-21 规范扩展（窗口选择器、会话/上游/模型 rollup、卡片调用记录、实时记录原地更新与等待终态）已实现，见 Implemented Spec Changes；剩余项见 Remaining Gaps
- Lifecycle: active
- Catalog note: `/live`、单一认证 SSE、core 活跃快照、500ms 轮询、250ms/1s/2s 合并窗口、`prompt_cache_key` 元数据与 demo 场景均已落地；REQ-LIVE-013 已返回亲和字段，亲和候选排序与当前绑定重算仍待实现；5 分钟工作集亲和快照、每模型 chip/popover、上游亲和计数、会话/上游可深链详情页、scoped 调用记录与 `live.upstream-detail` 已落地；响应头级 `Referrer-Policy` 与原始 key 的日志/审计脱敏仍待补。 评审回合已补齐：实时页筛选/排序进 URL、实时记录表与模型性能表窗口化、上游卡片网格窗口化（会话列表加行语义）、两 topic 的 `captured_at` 对账、卡片不再用 `role=link` 包裹按钮、上游亲和 popover 可由键盘激活打开、上游详情返回上游网格、上游详情长文本单元格单行截断、任意 `prompt_cache_key` 形态可深链；仍未实现：路由决策/出站代理/实例列表的窗口化、响应头级 `Referrer-Policy`、记录详情抽屉的 URL 化。

## Implementation Coverage

下表记录当前实现覆盖；2026-12-21 规范扩展已落地，见 Implemented Spec Changes。

| 需求 | 状态 | 实现与证据 |
| --- | --- | --- |
| REQ-LIVE-001 | 导航由 navigation-ia 取代 | 原 `/live` 单页与五个二级视图已由 [`../navigation-ia/SPEC.md`](../navigation-ia/SPEC.md) 取代；实时通道、面板、时效与降级行为仍按本 spec 实现；共享 layout 与跨一级导航连接已由 navigation-ia 的 `LiveWorkspace` 落地。 |
| REQ-LIVE-002 | 已实现 | `server/internal/live/hub.go` 单一 SSE、`parseStream` topic/resume、15s 心跳、topic 级 `unavailable`；服务端帧顺序与客户端解析均有测试。 |
| REQ-LIVE-003 | 已实现 | 每 topic 60s/512 帧/1MB replay 环、游标回放与缺口回 snapshot；2s→30s 退避、10 分钟停止、10s stale、2 分钟 offline、缓存快照由 `engine.test.ts` 覆盖。 |
| REQ-LIVE-004 | 部分实现 | `core/src/live.rs` 200 条有界快照、溢出计数、guard 终态移除；控制面按 `request_id` 去重并在 5s 宽限后移除未知记录。在途记录的首次尝试亲和字段（`affinity_source`、`affinity_upstream_id`、`affinity_previous_upstream_id`）尚未落地。 |
| REQ-LIVE-005 | 已实现 | `server/internal/live/live_test.go` 覆盖 core `started_at` → 控制面快照 p95 ≤1s 与终态事件 5s 边界；`web/src/features/live/freshness.test.ts` 覆盖帧应用到渲染状态的 1s/5s 边界。真实网络 p95 需要部署中的 PostgreSQL、core 与浏览器，仓库内以确定性 harness 代替。 |
| REQ-LIVE-006 | 已实现 | `prompt_cache_key` 空串归一化、256 字符截断、迁移 `00020`、会话键 `(downstream_key_id, prompt_cache_key)`；显式键缺失时回退 OMP 的 `x-session-id`；两者均缺失的请求不进入会话列表，只在在途/记录视图中出现。 |
| REQ-LIVE-007 | 已实现 | KPI 比较覆盖请求数、成功/失败数、成功率、Token、费用、TPM、每分钟花费、平均 TTFT、P50/P95 TTFT、P50/P95 延迟、平均尝试、缓存读/写；在途/排队/并行会话没有持久化历史基线，明确返回 `null` 而不是伪造 0%。 |
| REQ-LIVE-008 | 已实现 | 活动图五类指标、网络速率与累计字节、在途时间线、24h×10m 与 7d×1h 热图；图表均有文字摘要或数据表。 |
| REQ-LIVE-009 | 已实现 | 20/50/100 档、暂停/继续与新增计数、六类筛选、迷你趋势；上游与下游 Key 为可搜索下拉（`search-select` 合并名称、备注与关键词：记录 ID 走 `keywords`，key 前缀走 `note`），提交所选记录 ID，`page.test.tsx` 断言 topic 参数；抽屉读取 `/api/requests/{id}` 补齐 token、字节、错误字段，不显示正文。 |
| REQ-LIVE-010 | 已实现 | 会话卡片已用窗口化虚拟列表与头部插入滚动补偿，支持四种排序、20 条分页至 100 上限与空态说明；主信息行只渲染每模型亲和 chip（上游名、模型名升序、`sr-only` 描述带模型名且无原生 `title`，`null`→未知、`[]`→无亲和信息、无绑定→待分配、无名称→不可用），元数据区悬浮/点击/键盘激活显示每模型一行 popover（模型、有效目标、切换 `old → new` 或 `绑定失效 → new`）；整卡点击/回车进详情页，缺失键时不生成链接并禁用入口，chip 行与更多按钮阻止冒泡；“更多”提供亲和（导航）与复制会话键（带文字确认）。逐卡亲和请求已移除，改读 `live.conversations[].affinity`。 |
| REQ-LIVE-011 | 已实现 | 按 `resolved_model` 聚合成功且 token 可用的请求；简单/详细模式、排序、墙钟并集说明。 |
| REQ-LIVE-012 | 已实现 | Top8+其他、service/client/abort/all 范围、可操作失败率、尝试与状态码改写计数；客户端断开不计为服务错误。 |
| REQ-LIVE-013 | 部分实现 | `live.routing` 返回候选上游（`available|disabled|proxy_unavailable`，当前按上游 ID 与上游模型 ID 稳定升序）、实际选中上游、尝试、重试原因、改写、出站方式与亲和字段（`affinity_source`、`affinity_epoch`、`affinity_generation`、`affinity_upstream_id`），并按模型/上游聚合 `lanes`；Web 渲染候选列表和模型/上游泳道时间线。亲和候选排序与当前绑定重算待实现；候选状态由当前配置与代理运行态推导。 |
| REQ-LIVE-014 | 已实现 | 控制面内存保留最近一次 `/api/egress-proxies/{id}/test` 结果；退化或未就绪出站代理返回 `affected_upstreams`，Web 列出受影响上游并显示最近测试。进程重启后测试结果回到未知，不做持久化。 |
| REQ-LIVE-015 | 已实现 | 新鲜度条含最后事件、摄入延迟、spool、实例心跳/revision/在途、SSE 状态、跳过帧、活跃溢出，并链接 Cores 与请求页；缺失显示未知。 |
| REQ-LIVE-016 | 已实现 | 每区域独立 loading/empty/error/retry；topic 不可用只影响该区域；401 显示会话失效并停止自动重连。 |
| REQ-LIVE-017 | 已实现 | 合并窗口为 active 250ms、timeseries 1s、终态总量 2s；轮询仍为 500ms，刷新独立于轮询；单帧 256KB、16 topic、32 连接、丢弃计数与列表硬上限均实现。`refreshInterval` 有契约测试。 |
| REQ-LIVE-018 | 已实现 | 键盘可达、可见焦点、`aria-live` 播报、图表文字替代、`prefers-reduced-motion` 处理；状态同时使用文字与形状。 |
| REQ-LIVE-019 | 已实现 | `/api/events` 复用管理员会话中间件并拒绝跨源；401 停止重连；事件与 demo 数据不含正文、请求头或凭据。 |
| REQ-LIVE-020 | 已实现 | demo `/live` 场景与八个预设；mock 在首次渲染前安装、未知 topic fail-closed；`live.test.ts` 覆盖场景、快照、不可用与空序列；视觉证据覆盖默认活跃页、路由候选/泳道与代理退化预设。 |
| REQ-LIVE-021 | 已实现 | 实时状态只在控制面内存；本主题不新增自己的持久化字段（既有 `usage_events.prompt_cache_key` 除外），无实时表；重启从 core 快照与已落库终态重建。亲和字段已接入读模型，REQ-LIVE-013 的排序与当前绑定重算为部分实现。 |
| REQ-LIVE-022 | 已实现 | 多实例按 `request_id` 去重、保留 `instance_id`；不可达实例显示 unknown 与心跳年龄且不计活跃；在途/排队/并行会话分别计数。在途包含活跃快照溢出，未知记录不计入实例在途。 |
| REQ-LIVE-023 | 已实现 | core `/internal/v1/meta` 声明 `live_snapshot`；控制面仅向声明能力的实例请求 `/internal/v1/live`，旧 core 继续服务与上报。 |
| REQ-LIVE-024 | 已实现 | SSE、快照、详情抽屉、`usage_events`、spool 与请求详情均只含元数据；测试断言无正文。 |
| REQ-LIVE-025 | 已实现 | 上游实时视图只展示启用状态、出站代理运行态、所选窗口累计用量（请求/成功/失败、成本/失败成本、Token 与缓存命中率）、固定 5m TTFT/TTFB、右上角在途总数/tpm/$/分与调用记录（全部在途行 + 所选窗口最近 4 条终态）；活跃快照溢出时载荷携带 `inflight_overflow`，卡片将在途计数以 `+` 标记为部分下界，不静默少算；`usage` 为 `null`、`recent` 缺失为空/被帧预算丢弃时显示“未知/不可用”而不是零；绑定模型数、最近 5m/1h、最后错误、最近测试与亲和摘要（对话数、模型列表、每模型有效目标）仍按契约下发但由上游详情页承载，不在实时卡片显示；快照不可用时亲和字段为 `null`，点击卡片打开 `/upstreams/:id/conversations` 并携带运行态来源 state。 |
| REQ-LIVE-026 | 部分实现 | live hub 每 tick 生成一份 5 分钟工作集亲和快照（`payloads_affinity.go`），按 `(conversation, model)` 解析精确桶→fallback→待分配，并按最近终态尝试的 `affinity_source`、`affinity_upstream_id` 与实际上游 `upstream_id` 推导切换：`temporary_failover` 的 `from` 是绑定目标、`to` 是实际上游，回到绑定即结束；`fault_failover` 的 `from` 为 `affinity_previous_upstream_id`，该列尚未捕获，因此当前为 `null`，前端按“绑定失效 → new”呈现。`live.conversations[].affinity[]`、`live.upstreams.{affinity_conversations,affinity_models,affinity_targets}` 与共享 `captured_at` 已下发，构建失败时这些字段为 `null`（前端显示未知，不显示 0），前端不逐卡请求亲和接口。 Web 侧已按同一 tick 对账：`live.conversations` 与 `live.upstreams` 的 `captured_at` 不一致或任一侧缺失时，上游卡片的亲和计数与 popover 显示未知，不混用两次 tick 的数字。 |
| REQ-LIVE-027 | 部分实现 | `/live/conversations/:downstream_key_id/:prompt_cache_key` 可深链：工作集状态、窗口统计（离开工作集仍展示所选窗口统计）、亲和面板（有效目标与切换、纪元、fallback、模型级绑定、待分配）与直接可用的绑定/清除/reset（功能关闭时只读）。scoped 记录首屏 50、游标更早、`occurred_at DESC, event_id DESC`，历史经 `GET /api/affinity-bindings/{key}/{prompt}/requests`（复合 keyset 游标 + `00046` 索引），实时尾部订阅 `live.records`（`filters.downstream_key`）本地匹配、按 `request_id` 去重、100 条上限并标注“可能不完整”。文档级 `no-referrer` 已加；响应头形式的 `Referrer-Policy`、访问日志与审计对原始 key 的脱敏仍待办（属服务端，见 Remaining Gaps）。 归一化键的任意形态都可寻址：键被编码两次、路由再解一层，含字面 `%2F` 的键不再丢失链接；工作集快照 `has_more` 且会话缺席时头部显示未知，不再断言“已离开工作集”。 |
| REQ-LIVE-028 | 已实现 | `/upstreams/:id/:tab`（对话/模型/记录/路由/设置）可深链、刷新恢复；裸 `/upstreams/:id` 重定向到 `conversations`，旧 `/live/upstreams/:id?section=` 与 `/upstreams/:id/edit` 分别重定向到对应分区与设置分区；对话/模型成员由所选窗口内有落地调用的会话/模型并合并工作集内仍绑定该上游的会话组成，行内与指标只计 `usage_events.upstream_id = :id`（切走的调用不计，无调用显示 0/—）；`live.upstream-detail` 按 section 独立游标（20/50/100）批量返回每页行的 `m5` 与所选窗口六项指标，所选窗口由用量 rollup 直方图计算，超帧预算从末尾丢弃并计 `truncated`；记录区复用实时记录行与详情抽屉（实时尾部 + 上游筛选历史）；设置分区承载完整编辑器并保存后停留当前分区；三张列表均为窗口化；未知或已归档 id 经上游目录判定为显式不可用。 |
| REQ-LIVE-029 | 部分实现 | 会话详情为路径深链，上游详情及其五个分区由路径唯一指定，刷新、前进/后退与直接粘贴均可恢复；无效或未知 id/tab 显示明确不可用态；卡片与上游卡片点击、“更多 → 亲和”均导航到可寻址页面（原会话亲和抽屉已删除）。实时页的实时记录详情抽屉仍为组件内弹窗，未纳入 URL。 实时页的筛选、会话排序与 KPI/活动/热图/错误/路由窗口已由 URL 承载（默认值不写回），刷新与前后退恢复同一界面；仅实时记录详情抽屉仍为组件内弹窗。 |
| REQ-LIVE-030 | 部分实现 | 会话列表已用 `useWindowVirtualizer` 实现窗口化；实时记录表随页面自然撑高，并用 `DataTable` 的 `windowVirtualization` 按页面窗口挂载行（整表高度=总行高，无内部纵向滚动容器，纵向插入溢出以 `overflow-y: clip` 裁切，行数受 20/50/100 与在途 100 条上限约束）；模型性能表与上游卡片网格已窗口化（上游网格按宿主宽度计算 1/2 列，保留 `aria-setsize`/`aria-posinset`，仅挂载可见行）；路由决策、出站代理与实例列表仍全量渲染。上游详情的对话/模型/记录三张列表与 scoped 记录已窗口化。 |
| REQ-LIVE-031 | 已实现 | Web 组合 `live.active` + `live.records`：按收到请求时间倒序合并（在途 `started_at`、终态 `occurred_at - duration_ms`）、时间列显示收到时间、阶段与实时耗时、`terminal_only=1` 仅终态、状态筛选强制仅终态、20/50/100 只限终态与在途 100 条上限、暂停冻结行集合但更新已有行、暂停期间仅终态/状态筛选隐藏在途行、未过滤身份集计数、在途抽屉的 hub `unknown` 与终态耗时、终态交接焦点回退；`records-stream.test.ts`、`panels-records.test.tsx`、`page.test.tsx` 覆盖合并/去重/排序/暂停/筛选/URL/抽屉；视觉证据见 `docs/specs/realtime-dashboard/assets/live-records-{inflight-dark,inflight-light,slow-dark}.png`。 |
| REQ-LIVE-032 | 已实现 | `records-insertion.ts` 以 300ms 间隔逐条放行新终态行，积压超过 10 条或最旧待放行行等待 1s 时一次性补齐；在途转终态按 `request_id` 原地更新同一行（保持行 key 与位置，不播放入场动效），终态到达后不因 received time 毫秒差跳位；无匹配在途行的终态行仍以 `terminal:<event_id>` 进入。`panels-records.tsx` 用 WAAPI FLIP 播放入场与下移，页面滚动补偿、筛选/条数/仅终态切换、暂停恢复、重连快照与 `prefers-reduced-motion` 下瞬时采纳。`DataTable` 的 `stableColumns` 测量表头与可见行内容宽度，变宽立即生效、变窄延迟 1.5s 并以 180ms 过渡完成；状态/来源/TTFT/Token/费用列有宽度下限，总和超出容器时整表横向滚动且不再使用 sticky 操作列，避免压缩或覆盖内容。`engine.ts` 改为墙钟对齐的 500ms 渲染节拍，SSE 帧只更新 payload、不推进 `now`。`records-insertion.test.ts`、`records-stream.test.ts`、`engine.test.ts`、`panels-records.test.tsx` 覆盖；demo `fast`/`slow` preset 与在途生命周期见 `web/src/demo/mock/live.ts`。 |
| REQ-LIVE-033 | 已实现 | 会话/上游卡片合并全部在途行与所选窗口终态行；详情 scoped 尾部合并全部在途行与固定实时尾部（`live.records`）及游标历史；均只按调用开始时间倒序，无在途优先/预留槽；在途不占终态上限；`unknown` 前 1s 显示等待终态并保留最后阶段。`useUnknownSince`、`mergeCallRows`、`mergeStreamRows` 与相关测试覆盖。 |
| REQ-LIVE-034 | 已实现 | 窗口选择器支持 `5m/1h/24h/48h/1w/All`；实时工作区全局默认 24h，会话详情默认 All，上游卡片/详情默认 24h；KPI/活动/会话/路由/拒绝/上游详情跟随；在途、5m 读数、工作集成员、模型/错误、固定热图（`live.heatmap`）、实时记录与当前态不变；上游详情成员中的所选窗口部分随选择器变化。 |
| REQ-LIVE-035 | 已实现 | 新增 `usage_conversation_rollup_hourly`、`usage_upstream_rollup_hourly`、`usage_model_rollup_hourly` 与 duration/TTFT/TTFB 直方图；`LiveConversationUsage`、`LiveUpstreamUsageWindow`、`LiveUpstreamConversationPage`、`LiveUpstreamModelPage`、`LiveUpstreamConversationLatency`、`LiveUpstreamModelLatency` 与 `LiveTimeseriesRollup` 在 `RollupCutoff`/5m/All 分界读取，脏小时由回填重算；KPI 与活动图使用 rollup-backed 查询；升级回填时切过小时的维度表与网络字节列从存活原始片段回填一次。 |

- Requirement coverage: 2026-12-21 规范扩展已落地，REQ-LIVE-033/034/035 已实现；既有部分实现项（REQ-LIVE-004/013/026/027/029/030 等）见上表与 Remaining Gaps；0 阻塞。

## Implemented Spec Changes (2026-12-21)

- REQ-LIVE-033：会话/上游卡片合并全部在途行与所选窗口终态行；详情 scoped 尾部合并全部在途行与固定实时尾部（`live.records`）及游标历史；均只按调用开始时间倒序，无在途优先/预留槽；在途不占终态上限；`unknown` 前 1s 显示等待终态并保留最后阶段。
- REQ-LIVE-034：统一窗口选择器与各界面默认值；KPI/活动/会话卡片/路由/拒绝跟随；在途、5m 实时读数、工作集成员、亲和摘要、模型/错误、热图、实时记录与当前态不变；KPI 前一等长窗口对比、`All` 无基线；活动自动分桶；上游详情矩阵 5m + 所选窗口。
- REQ-LIVE-035：读取 usage-rollup 新增的会话/上游/模型小时汇总与直方图；早于 `RollupCutoff` 的小时读 rollup（起点早于分界时从起点所在小时开始），分界及之后的小时与 5m 读 raw，`All` 读全部保留 rollup + 分界后的 raw；脏小时由回填重算；保留期跟随 `USAGE_ROLLUP_RETENTION_DAYS`；逐条终态调用仍受原始保留期限制。
- 变更项：REQ-LIVE-006 上游详情成员随窗口；REQ-LIVE-007 KPI 窗口与 rollup；REQ-LIVE-008 活动窗口与热图固定；REQ-LIVE-010 会话卡片统计/调用记录；REQ-LIVE-011/012 固定 5m；REQ-LIVE-013 路由窗口；REQ-LIVE-017 亲和 2s 与 core 上报 0.5s；REQ-LIVE-021 rollup 例外；REQ-LIVE-025 上游卡片；REQ-LIVE-026 亲和发布窗口 2s；REQ-LIVE-027 详情窗口统计与在途尾部；REQ-LIVE-028 上游详情窗口/矩阵/缓存率；REQ-LIVE-031/032 在途转终态原地更新与等待终态。
- 实现后需刷新 `SPEC.md` 的 Visual Evidence：现有 KPI/卡片/窗口截图描述的是 2026-12-21 规范扩展前的界面。
- Verification commands（2026-12-21 规范扩展实现后）：
  - `cd web && bun run test` — 102 个测试文件、746 个测试通过。
  - `cd web && bun run typecheck` — 通过。
  - `cd web && bun run lint` — 通过（18 条既有 warning，0 error）。
  - `cd core && cargo test` — 通过。
  - `cd server && go test ./...` — 通过。
  - 真实 PostgreSQL（agent-vm）：`go test ./internal/store -run Integration -count=1` 通过，覆盖迁移、`RollupUsage`、会话/上游/模型 rollup 读面、直方图、切过小时维度/字节回填与 `LiveTimeseriesRollup`。
  - `cd web && bun run build` — 通过；`bun run build:demo` 未重跑，界面视觉证据需在部署或 demo 构建上刷新。
- Rollout facts:
  - 新增迁移 `server/migrations/00060_usage_rollup_dimensions.sql`（会话/上游/模型小时汇总与直方图）与 `00061_usage_rollup_network_bytes.sql`（rollup 网络字节），两者将回填游标指向现存最早保留网关小时；`RollupUsage` 同步重建三张维度表，保留期清理同步删除。
  - 迁移 `server/migrations/00020_usage_prompt_cache_key.sql` 仅新增可空 `usage_events.prompt_cache_key`；`usage_events.affinity_*` 列与亲和相关表由 conversation-affinity 迁移单独引入，不属于本主题。
  - `/api/events` 由 `httpapi.LiveRegistrar` 挂载；`live.NewHub` 随进程启动，无独立存储。
  - `/api/overview` 新增可空 `avg_ttft_ms` 与 `avg_attempts`，`openapi.yaml` 与 `docs/api.md` 已同步。
  - core 元能力 `live_snapshot` 随 `telemetry::FEATURES` 发布，旧 core 无需升级即可继续服务。
  - egress/upstream 最近测试结果通过 `httpapi.EgressOptions.ProbeSink` 写入 live hub 内存；没有新增审计表或实时表。

## Coverage / rollout summary

- 控制面每 500ms 轮询可达且声明能力的 core，按 `request_id` 合并；topic 刷新按 250ms/1s/2s 独立合并。
- 实时页把事件与快照错误限制在各自区域；404/401/不可用不会清空已可用区域。
- 演示站为独立构建产物 `web/dist-demo`，不进入 API 镜像。

## Remaining Gaps

- 真实网络端到端 p95 没有在仓库内自动执行：需要部署中的 PostgreSQL、core 与浏览器环境；已提供确定性 harness 覆盖链路与本地边界。
- 路由候选状态由当前配置、绑定与代理运行态推导，不是决策发生时的历史快照；没有为实时视图新增决策历史表。
- 会话亲和的 `affinity_source`、`affinity_epoch`、`affinity_generation` 与 `affinity_upstream_id` 已接入实时读模型；亲和候选排序与当前绑定重算尚未实现，当前仍展示稳定候选顺序。
- 会话详情页缺少响应头形式的 `Referrer-Policy`、访问日志与审计对原始 key 的脱敏（当前只有文档级 `no-referrer`）；实时页的实时记录详情抽屉仍是组件内弹窗，未纳入 URL。
- 虚拟化覆盖会话列表（含行语义）、实时记录表、模型性能表、上游卡片网格、上游详情的对话/模型/记录三张列表与 scoped 记录；路由决策、出站代理与实例列表仍全量渲染。
- 工作集与亲和快照各读一次 5 分钟窗口、上限 2000 条终态事件；读取多取一条以识别是否触及上限，`live.conversations`、`live.upstreams` 与 `live.upstream-detail` 的 `working_set_truncated` 表达该事实，前端据此把亲和计数与工作集成员判定显示为未知，而不是少算的数字或“已离开工作集”（已实现）。
- 列表分页档位（20/50/100）是 SSE topic 参数的一部分：改档会改变订阅键并重开全部 topic（会话、上游、上游详情），触发额外快照；按固定 limit 订阅、前端切片尚未实现。
- `live.records` 仍只有 5 分钟窗口与 20/50/100 档；会话详情页的历史分页走 `/api/affinity-bindings/.../requests`（复合 keyset 游标与 `00046` 索引），实时尾部用 `filters.downstream_key` 订阅后本地匹配，`request_id` 去重并以 100 条为上限标注“可能不完整”。
- 在途活跃快照尚未携带首次尝试的亲和字段。
- 会话详情 URL 含原始 `prompt_cache_key`；前端 `Referrer-Policy`、访问日志脱敏与审计脱敏尚未实现。
- `fault_failover` 的切换 `from` 依赖 `usage_events.affinity_previous_upstream_id`（契约已定，列、捕获与摄入校验未落地），当前该侧为 `null`，前端以“绑定失效 → new”呈现。
- `affinity_previous_upstream_id` 尚未在 `openapi.yaml`、`docs/api.md`、`docs/protocol.md` 与 usage-batch schema 中登记（列本身未落地）；Live SSE 载荷由 `contracts/live-events.md` 承载，不进 openapi。
- egress/upstream 最近测试结果按设计只存在于控制面内存，重启后显示未知。
- 仓库内没有 Playwright 全链路栈；视觉证据来自 demo 静态构建。

## Related Changes

- `core/src/live.rs`、`core/src/server.rs`、`core/src/state.rs`、`core/src/proxy/*`：活跃快照与请求元数据登记。
- `server/internal/live/*`、`server/internal/store/live.go`、`server/internal/httpapi/live.go`、`server/internal/httpapi/egress.go`：SSE topic、replay、聚合、候选、上游统计与测试结果内存。
- `web/src/features/live/*`、`web/src/pages/live/index.tsx`、`web/src/demo/mock/live.ts`：实时页、连接状态机、路由泳道与 demo 通道。

## References

- `./SPEC.md`
- `./contracts/live-events.md`
- `./HISTORY.md`
