# 请求详情与上游错误观测

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: 请求详情抽屉目前只能展示网关错误分类，无法解释上游返回的结构化错误；抽屉也不在 URL 中留下状态，无法复制链接分享某次请求。
- In scope: 请求详情深链、上游结构化错误字段的采集/持久化/查询/展示、请求列表分页与长列表虚拟滚动、Live 页入口、兼容与迁移边界。
- Out of scope: 请求或响应正文持久化；原始上游响应体存储；上游并发限流与排队；下游错误契约改写；请求列表筛选的 URL 化；为汇总桶单独设计详情页。

## Terms and Interfaces

- **Request detail** (请求详情): 单次请求或 **Imported usage bucket** 的用量、延迟、错误与传输事实的只读视图；导入用量桶按聚合口径展示并明确标注，不展示请求或响应正文。
- **Imported usage bucket** (导入用量桶): 导入历史中按小时与来源聚合的用量行，代表多次请求而不是单次请求；Web 标注为“小时汇总桶”。
- **Gateway error classification** (网关错误分类): Core 对转发失败的结构化归类，由 `error_class`、`error_code` 与固定安全消息组成。
- **Upstream error detail** (上游错误详情): 上游响应中结构化 `error` 对象的 `code`、`type` 与截断后的 `message`；不包含原始响应体。
- **Request detail deep link** (请求详情深链): `/requests?request=<request_id>` 形式的 URL 状态。
- Interface: `GET /api/requests/{request_id}` 增加可空 `upstream_error_code`、`upstream_error_type`、`upstream_error_message`。
- Interface: usage event v1 增加同名可空字段；旧 Core 缺省时保持 `null`。
- Interface: Web 路由 `/requests` 读取 `request` 查询参数。

## Requirements

### REQ-RD-001

- `/requests?request=<request_id>` MUST 直接打开对应 **Request detail** 抽屉。
- 抽屉 MUST 按 `request_id` 独立获取详情，不要求该请求位于当前列表页、筛选条件或时间窗内。
- 打开和关闭抽屉 MUST 保留其他查询参数，只增删 `request`。
- 请求不存在或 ID 非法时，抽屉 MUST 显示错误状态；URL MUST 保留到用户关闭。
- 从列表行打开时 MUST push 一条带 `location.state.fromRequestList=true` 的历史记录；关闭时若该标记存在 MUST `navigate(-1)`，否则 MUST `replace` 到移除 `request` 后的同一路径。
- 浏览器后退 MUST 关闭抽屉且不离开请求页（从列表打开的场景）。
- 关闭后 MUST 恢复焦点：行内打开回到触发按钮，深链打开回到请求列表标题。

### REQ-RD-002

- Core MUST 从上游响应的结构化 `error` 对象提取 `code`、`type`、`message`，覆盖 SSE error 事件、2xx JSON error 与经检查的非 2xx JSON error。
- Core MUST 把三个字段写入 usage event；字段缺失、非字符串或无法解析时 MUST 写 `null`。
- `code` 与 `type` MUST 截断到 128 个字符；`message` MUST 截断到 1024 个字符。
- Core MUST NOT 持久化原始响应体、响应头或请求体。
- 三个字段 MUST NOT 进入下游错误响应或应用日志。
- 既有 `error_class`、`error_code`、`error_message` 的语义 MUST 保持不变。

### REQ-RD-003

- `GET /api/requests/{request_id}` MUST 返回三个新的可空字段；`GET /api/requests` 列表 MAY 不返回它们。
- `usage_events` MUST 以可空列保存三个字段；迁移 MUST NOT 回填历史行。
- 摄入协议 MUST 接受旧 Core 不带这些字段的事件；新 Core 把字段发给旧 API 时 MUST 按 v1 未知字段忽略，不得导致摄入失败。
- OpenAPI、`docs/api.md` 与错误契约 MUST 与新字段同步。

### REQ-RD-004

- 抽屉 MUST 把网关错误与上游错误分区展示。
- “网关错误”分区 MUST 展示摘要、分类、错误码、返回状态与存在时的记录消息（`error_message`）。
- “上游错误”分区 MUST 展示上游状态（`status_rewritten_from`）、上游错误码、上游错误类型与上游消息；仅当至少一个上游字段或上游状态存在时显示。
- 上游消息 MUST 按纯文本展示并标注可能包含敏感内容；MUST NOT 渲染为 HTML。
- 汇总桶请求 MUST 标注为“小时汇总桶”，展示 `request_count` 与聚合用量，并 MUST 对仅单请求有意义的字段显示 `—` 或隐藏。
- 成功请求且没有错误字段时，网关错误分区 MAY 保持现有展示；上游错误分区 MUST 不显示。

### REQ-RD-005

- Live 记录抽屉的“在‘请求’页查看” MUST 链接到 `/requests?request=<request_id>`。
- 原有 `/requests?model=<model>` 入口 MUST 被移除。
- Live 记录缺少 `request_id` 时 MUST 不渲染该链接。

### REQ-RD-006

- 迁移 MUST 只增加可空列；不得改写既有 usage 行。
- 旧 Core MUST 继续工作并产生 `null` 字段。
- 新 Core MUST 在 API 已支持字段后部署；API 先于 Core 是推荐顺序，不是硬依赖。
- 30 天 gateway 用量保留策略 MUST 不变；导入历史 MUST NOT 被删除或回填。

### REQ-RD-007

- 请求列表 MUST 提供每页 50、100、200、500、1000 条，默认 50；切换每页数量 MUST 重置游标和已选记录。
- 有已选记录时 MUST 在视口底部居中显示悬浮批量操作面板，提供更正与清除动作；无选择时 MUST NOT 占位。
- 请求列表 MUST 支持指针拖动连续选择；触摸拖动 MUST 仅从选择列启动，避免与纵向滚动冲突。
- 与页面标题重复的表格 caption MUST 视觉隐藏并保留可访问名称，不占列表布局。
- 超过一屏的请求列表 MUST 使用行级虚拟滚动，只渲染可视窗口与 overscan；表头 MUST 保持可见，行选择与详情操作 MUST 保持可用。
- `GET /api/requests` 的 `limit` MUST 接受 1–1000；其他游标列表的既有上限 MUST 保持不变。
- 分页状态 MUST NOT 写入 URL。

## Verification

### VER-RD-001

- Method: Web 路由测试覆盖深链打开、关闭、浏览器后退、非法 ID 与焦点恢复。
- covers: `REQ-RD-001`
- Pass condition: URL 与抽屉状态一致；关闭后 history 与焦点符合契约。

### VER-RD-002

- Method: Core 单元测试使用 170 B 的 SSE error fixture、2xx JSON error fixture 与非 2xx JSON error fixture，覆盖字段截断与缺失。
- covers: `REQ-RD-002`
- Pass condition: usage event 包含期望的 `upstream_error_*` 字段；原始 body 不进入事件。

### VER-RD-003

- Method: 服务端摄入/查询集成测试覆盖新字段往返、旧 Core 缺省与未知字段忽略。
- covers: `REQ-RD-003`
- Pass condition: 新字段可查询；旧事件保持 `null`；摄入不因未知字段失败。

### VER-RD-004

- Method: Web 抽屉组件测试覆盖网关/上游分区、消息敏感标注、汇总桶标注与缺失字段。
- covers: `REQ-RD-004`
- Pass condition: 分区与字段按契约渲染；上游消息不执行 HTML。

### VER-RD-005

- Method: Live 记录组件测试检查链接目标与缺少 `request_id` 的分支。
- covers: `REQ-RD-005`
- Pass condition: 链接为 `/requests?request=<id>`；旧 `?model=` 入口不再出现。

### VER-RD-006

- Method: 迁移测试与跨版本摄入测试检查可空列、历史行不变和旧 Core 兼容。
- covers: `REQ-RD-006`
- Pass condition: 迁移可重复执行；历史行保持 `null`；旧 Core 事件仍被接受。

### VER-RD-007

- Method: Web 测试选择 1000 条并检查请求 URL；DataTable 测试渲染 1000 行并检查窗口化、`aria-rowcount` 与指针选择；服务端验证 1000 接受、1001 拒绝。
- covers: `REQ-RD-007`
- Pass condition: 请求 `limit=1000` 生效；长表只渲染可视窗口；其他列表上限不变。

## Related ADRs

- [ADR 0037: 请求详情保留上游结构化错误字段](../../adr/0037-upstream-error-detail-persistence.md)

## Visual Evidence

![请求筛选支持搜索与多选](./assets/request-filters-multiselect.png)
![请求列表分页器支持每页 1000 条与虚拟滚动](./assets/request-page-size-1000.png)
![请求列表批量操作悬浮面板](./assets/request-batch-action-bar.png)

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
