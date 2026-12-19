# 请求详情与上游错误观测

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: 请求详情抽屉把网关错误与上游错误并排平铺，读者要自己拼「上游 429 → 网关分类 → 下游 503」的因果；重试耗尽后的改写路径从不读取上游响应体，上游错误详情在这些请求上恒为空；抽屉固定 640px 且纵向滚动，关键信息不在首屏。
- In scope: 请求详情深链、上游结构化错误字段的采集/持久化/查询/展示、改写路径的上游错误采集与改写结果持久化、失败因果链、五段式单屏抽屉布局（结论条 / 失败链或路由轨迹 / 关键指标 / 传输 / 明细）、思考等级展示、Live 与请求详情共用抽屉、汇总桶紧凑布局、请求列表分页与长列表虚拟滚动、兼容与迁移边界。
- Out of scope: 请求或响应正文持久化；原始上游响应体存储；上游并发限流与排队；下游错误契约改写；请求列表筛选的 URL 化；为汇总桶新增独立详情页或路由。

## Terms and Interfaces

- **Request detail** (请求详情): 单次请求或 **Imported usage bucket** 的用量、延迟、错误与传输事实的只读视图；导入用量桶按聚合口径展示并明确标注，不展示请求或响应正文。
- **Imported usage bucket** (导入用量桶): 导入历史中按小时与来源聚合的用量行，代表多次请求而不是单次请求；Web 标注为“小时汇总桶”。
- **Gateway error classification** (网关错误分类): Core 对转发失败的结构化归类，由 `error_class`、`error_code` 与固定安全消息组成。
- **Upstream error detail** (上游错误详情): 上游响应中结构化 `error` 对象的 `code`、`type` 与截断后的 `message`；不包含原始响应体。
- **Request detail deep link** (请求详情深链): `/live/records?mode=history&request=<request_id>` 形式的 URL 状态；旧 `/requests?request=` 重定向到该形式。
- **Failure chain** (失败因果链): 一次转发失败的三段因果序列：**Upstream error detail**、**Gateway error classification** 与 **Rewrite outcome**。
- **Rewrite outcome** (改写结果): 客户端最终收到的下游状态与错误码；由 **Core** 合成时来自状态改写规则或固定本地映射（如 401/403、编码/协议、1xx/3xx 映射为 502），透传时为原始上游状态且无改写错误码。
- Interface: `GET /api/requests/{request_id}` 增加可空 `upstream_error_code`、`upstream_error_type`、`upstream_error_message`。
- Interface: usage event v1 增加同名可空字段；旧 Core 缺省时保持 `null`。
- Interface: `GET /api/requests/{request_id}` 增加可空 `rewritten_code`。
- Interface: usage event v1 增加可空 `rewritten_code`；仅状态改写策略命中时写入。
- Interface: `GET /api/requests/{request_id}` 增加可空 `reasoning_effort`；列表 MAY 不返回。
- Interface: usage event v1 增加可空 `reasoning_effort`。
- Interface: Web 路由 `/live/records` 在历史模式读取 `request` 查询参数；旧 `/requests` 重定向到该路由。

## Requirements

### REQ-RD-001

- `/live/records?mode=history&request=<request_id>` MUST 直接打开对应 **Request detail** 抽屉。
- 抽屉 MUST 按 `request_id` 独立获取详情，不要求该请求位于当前列表页、筛选条件或时间窗内。
- 打开和关闭抽屉 MUST 保留其他查询参数，只增删 `request`。
- 请求不存在或 ID 非法时，抽屉 MUST 显示错误状态；URL MUST 保留到用户关闭。
- 从列表行打开时 MUST push 一条带 `location.state.fromRequestList=true` 的历史记录；关闭时若该标记存在 MUST `navigate(-1)`，否则 MUST `replace` 到移除 `request` 后的同一路径。
- 浏览器后退 MUST 关闭抽屉且不离开记录页的历史模式（从列表打开的场景）。
- 关闭后 MUST 恢复焦点：行内打开回到触发按钮，深链打开回到记录页历史模式的列表标题。

### REQ-RD-002

- Core MUST 从上游响应的结构化 `error` 对象提取 `code`、`type`、`message`，覆盖 SSE error 事件、2xx JSON error、经检查的非 2xx JSON error，以及重试耗尽后改写的响应（见 REQ-RD-008）。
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

- 失败请求 MUST 按 REQ-RD-010 的失败因果链展示上游、网关与下游三段，不再使用并列的「网关错误 / 上游错误」分区。
- 上游段 MUST 展示上游状态、上游错误码、上游错误类型与上游消息。
- 上游状态 MUST 取 `status_rewritten_from`；当 `error_class` 属于 `connect_error`、`dns_error`、`tls_error`、`first_byte_timeout`、`idle_timeout`、`local_validation_error`、`aborted` 时 MUST 显示「未记录」，MUST NOT 用下游合成状态填充；其余情况该字段为空时 MUST 回落 `http_status`。
- 网关段 MUST 展示摘要、分类、错误码与记录消息（`error_message`）。
- 下游段 MUST 展示 `http_status`，并在存在时展示改写后的错误码（`rewritten_code`）；`rewritten_code` 为空时 MUST NOT 隐藏该段。
- 上游消息 MUST 按纯文本展示并标注可能包含敏感内容；MUST NOT 渲染为 HTML。
- 汇总桶请求 MUST 标注为“小时汇总桶”，展示 `request_count` 与聚合用量，并 MUST 对仅单请求有意义的字段显示 `—` 或隐藏。
- 成功请求 MUST NOT 渲染失败链。
- 当 `routing.route_trace` 启用且该请求有轨迹事实时，失败链 MUST 作为终态 **Attempt** 的展开内容；MUST NOT 与轨迹并列成第二个因果视图。轨迹契约见 [`../route-trace/SPEC.md`](../route-trace/SPEC.md)。
- 当 `routing.route_trace` 关闭时，轨迹区 MUST 显示稳定的“已关闭”说明且轨迹字段为空；失败链 MUST 按无轨迹请求展示，MUST NOT 读取已存轨迹事实。

### REQ-RD-005

- Live 记录抽屉的“在记录历史中查看” MUST 链接到 `/live/records?mode=history&request=<request_id>`。
- 原有 `/requests?model=<model>` 入口 MUST 被移除；路由决策抽屉中的入口 MUST 改为 `/live/records?mode=history&request=<request_id>`。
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

### REQ-RD-008

- Core MUST 在重试耗尽并生成改写响应之前读取上游响应体，解析结构化 `error` 对象并写入 **Upstream error detail** 三个字段。
- 存在真实上游 HTTP 状态且下游状态与之不同时，Core MUST 把上游状态写入 `status_rewritten_from`；MUST 覆盖改写规则、401/403 映射 502、编码/协议映射 502 与 1xx/3xx 映射 502。状态未改变、未收到上游响应，或失败类别为传输类（连接、DNS、TLS、首字节/空闲超时）与本地校验/中止时 MUST 留空，即使已收到上游响应头。
- 覆盖范围 MUST 包含 408、429、500、502、503、504 的可重试状态，以及映射为 502 的 401/403。
- 读取上限 MUST 沿用 `limits.nonstream_inspect_bytes`（当前 1 MiB）；超出上限、读取超时、非 JSON 或缺少结构化 `error` 对象时 MUST 放弃解析并保持 **Upstream error detail** 三个字段为 `null`。
- 读取发生时，Core MUST 一并写入 `response_bytes_upstream`、`response_bytes_decoded` 与 `response_content_encoding_upstream`。`response_bytes_upstream` 描述传输了什么而不是解析出了什么：超出上限时，触发上限的那个分块也已传输，MUST 照常计入，MUST NOT 只记已接受的前缀。`response_bytes_decoded` 仅在响应体确实被解码时写入；截断或解码失败时为 `null`，MUST NOT 用 0 代替。编码头无法解析或读取本身失败时三项保持 `null`。
- 改写响应是本地合成的，此后不再有上游响应体可观测；该处是这三项最后可得的时机。
- 读取 MUST 走与转发相同的上游 body 读取器，其 idle 超时与请求 deadline 就是读取上界，因此 MUST NOT 延长改写响应的既有超时预算；读取失败 MUST NOT 改变网关分类或下游状态。
- Core MUST NOT 持久化原始响应体、响应头或请求体；截断规则沿用 REQ-RD-002。

### REQ-RD-009

- usage event v1 MUST 增加可空 `rewritten_code`；仅当响应被状态改写策略改写时写入改写规则的 `code`，否则为 `null`。
- `status_rewritten_from` 与 `http_status` 的语义 MUST 保持不变。
- `usage_events` MUST 以可空列保存 `rewritten_code`；迁移 MUST NOT 回填历史行。
- `GET /api/requests/{request_id}` MUST 返回 `rewritten_code`；`GET /api/requests` 列表 MAY 不返回。
- 旧 Core 缺省时 MUST 保持 `null`；摄入 MUST 忽略未知字段。
- OpenAPI、`docs/api.md`、`docs/protocol.md` 与 `docs/errors.md` MUST 同步。

### REQ-RD-010

- 视口宽度 ≥1024px 时，抽屉宽度 MUST 为 `min(1600px, calc(100vw - 64px))`，<1024px MUST 全屏。在 1440×900 视口下，全部内容 MUST 可见，抽屉 MUST NOT 出现纵向滚动。
- 单请求详情 MUST 按「结论条 / 失败链或路由轨迹 / 关键指标 / 传输 / 明细」分区，顺序固定；当 `routing.route_trace` 启用且该请求有轨迹事实时，路由轨迹 MUST 取代失败链分区，失败链只作为终态 **Attempt** 的展开内容出现；**Imported usage bucket** MUST 改用 REQ-RD-011 的紧凑布局，不受本节分区约束。
- 关键指标 MUST 以等宽 readout 展示总耗时、总 Token、费用、请求体、响应体、尝试次数、缓存命中率与输出速度，字号 MUST 大于明细值。
- 输出速度 MUST 使用 **Response time**（`duration_ms - ttft_ms`，只覆盖产生终态的最后一个尝试）作分母：`output_tokens / (response_time / 1000)`，保留 1 位小数并带 `tok/s`；`ttft_ms` 或 `output_tokens` 缺失、`duration_ms <= ttft_ms` 时 MUST 显示 `—`，MUST NOT 回退到总耗时。
- 时间轴 MUST 在总耗时、终态尝试的首字节耗时与上游耗时三项都存在时渲染：阶段条按等待首字节、上游生成与回传收尾分段，图例给出等待首字节、上游生成、下游首个增量与总计。任一前提缺失时 MUST 不渲染该分区。
- 明细 MUST 使用两栏对齐的「标签-值」列表：请求与路由一栏，上游与会话亲和一栏；标签列固定宽度，值左对齐。
- 用量与费用 MUST 以两条比例条展示 Token 构成与成本构成，按分量聚合且不渲染零值分量，条下列出缓存节省；比例条的分母取该组自己渲染出的分量之和，因此图例百分比合计为 100%。
- 请求与响应 MUST 按四段展开：客户端 → 网关、网关 → 上游、上游 → 网关、网关 → 客户端；每段 MUST 展示线上字节与编码。
- 解码后体积 MUST 仅在该段确实被解码过时展示；identity 段的线上字节即解码后字节，重复展示会读成两个事实。
- 压缩率 MUST 按同一段 body 的线上字节比对（下游请求 ↔ 请求上游、上游响应 ↔ 响应下游），取整到 1%，不因重写调整。
- 该段缺失（旧 core 或未记录）时 MUST 显示「未记录」，MUST NOT 用 0 或破折号代替。
- 四段 MUST 分成请求与响应两张卡，每张卡内的两跳各占一行；行内 ≥1024px 为「段名 / 线上字节 / 编码与压缩 / 比率」四栏，<1024px MUST 改为每行一组。
- 值 MUST NOT 截断、MUST NOT 使用省略号；长值 MUST 换行。
- 失败链 MUST 以三行竖排展示上游、网关、下游三段；上游段与网关段的错误码与消息、下游段的错误码与状态 MUST 全文可见。
- 同一事实 MUST 只在一个明细区渲染；关键指标 MAY 以汇总形式重述明细数值。
- 空分组 MUST 收敛为一行说明，MUST NOT 平铺多行 `—`。
- 视口宽度 <1024px 时，明细与传输 MUST 单列；内容超出视口高度时允许纵向滚动。
- 成功请求 MUST NOT 渲染失败链；失败请求缺失段 MUST 显示「未记录」而不是 `—`。

### REQ-RD-011

- `/live/records?mode=history` 的请求详情与 Live 记录详情 MUST 使用同一抽屉组件。
- 两个入口的标题与数据来源 MAY 不同；字段集合、分区顺序与空值规则 MUST 一致。
- Live 详情接口不可用时 MUST 按实时行已有字段渲染，MUST NOT 造值。
- **Imported usage bucket** MUST 使用紧凑布局：只显示时间桶、来源、请求数、模型、总 Token、费用与「小时汇总桶」徽章；端点、亲和、压缩与失败链 MUST NOT 渲染。
- 紧凑布局 MUST 复用同一抽屉组件，MUST NOT 新增独立路由。

### REQ-RD-012

- usage event v1 MUST 增加可空 `reasoning_effort`；Core MUST 从请求体的 `reasoning_effort` 或 `reasoning.effort` 提取字符串值；缺失、非字符串或空字符串 MUST 写 `null`；长度 MUST 截断到 64 个字符。
- `usage_events` MUST 以可空列保存 `reasoning_effort`；迁移 MUST NOT 回填历史行。
- `GET /api/requests/{request_id}` MUST 返回 `reasoning_effort`；列表 MAY 不返回。
- 请求详情 MUST 在明细区展示「思考等级」；字段缺失时 MUST 隐藏该行。
- 历史行与旧 Core MUST 保持 `null`；摄入 MUST 忽略未知字段。
- OpenAPI、`docs/api.md`、`docs/protocol.md`、`docs/schemas/usage-batch.schema.json` 与 `IMPLEMENTATION.md` MUST 同步。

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

- Method: Web 抽屉组件测试覆盖失败链三段、消息敏感标注、汇总桶标注与缺失字段；另有成功请求 fixture 断言失败链不渲染；401/403 映射 502 的 fixture 断言上游段显示 401 而不是 502；七类无上游响应的 fixture（逐类参数化）断言上游段显示「未记录」；无亲和事实的 fixture 断言空分组收敛为一行；导入桶 fixture 断言请求级分区不渲染。
- covers: `REQ-RD-004`
- Pass condition: 三段与字段按契约渲染；上游消息不执行 HTML；成功请求无失败链；空分组只占一行。

### VER-RD-005

- Method: Live 记录组件测试检查链接目标与缺少 `request_id` 的分支；路由决策面板测试断言入口目标为 `/live/records?mode=history&request=<request_id>` 且不再出现 `?model=`。
- covers: `REQ-RD-005`
- Pass condition: 两个入口的链接均为 `/live/records?mode=history&request=<id>`；旧 `?model=` 入口不再出现。

### VER-RD-006

- Method: 迁移测试与跨版本摄入测试检查可空列、历史行不变和旧 Core 兼容。
- covers: `REQ-RD-006`
- Pass condition: 迁移可重复执行；历史行保持 `null`；旧 Core 事件仍被接受。

### VER-RD-007

- Method: Web 测试选择 1000 条并检查请求 URL；DataTable 测试渲染 1000 行并检查窗口化、`aria-rowcount` 与指针选择；服务端验证 1000 接受、1001 拒绝。
- covers: `REQ-RD-007`
- Pass condition: 请求 `limit=1000` 生效；长表只渲染可视窗口；其他列表上限不变。

### VER-RD-008

- Method: Core 转发测试覆盖 401/403（固定 502 并采集上游错误码）、429（改写 503 并采集上游错误对象）、非 JSON body（字段保持 `null`）、不可解码 body（不记录解码体积）、超限 body（线上字节仍非零、不记录解码体积）、直通分支（opt-out 的 429/5xx 保留上游状态与 body），以及 2xx 后 body 停滞的传输类失败（不写入 `status_rewritten_from`）。
- covers: `REQ-RD-008`
- Pass condition: 改写响应对应 503 或 502；上游字段与原始上游状态写入事件；原始 body 不进入事件；读取失败时字段为 `null`；传输类失败不写入 `status_rewritten_from`；超限读取的线上字节非零；直通分支的 body 完整到达客户端。

### VER-RD-009

- Method: 迁移、摄入与查询集成测试覆盖 `rewritten_code` 往返、旧 Core 缺省与历史行不变。
- covers: `REQ-RD-009`
- Pass condition: 改写请求带 code；未改写请求为 `null`；历史行为 `null`。

### VER-RD-010

- Method: 浏览器布局测试（Playwright，非 jsdom）用 demo 数据在 1440×900、1000×900 与 390×844 三档断言：1440×900 断言抽屉宽度为 `min(1600px, 100vw - 64px)`、五段分区顺序（失败链或路由轨迹占第二段）、内容不纵向滚动、2 列明细、两张传输卡同一行且等宽、每跳四栏，且关键指标字号大于明细值；1000×900 与 390×844 断言抽屉全宽、明细单列。三档都断言所有值 `scrollWidth ≤ clientWidth`，并要求实际渲染的值超过 20 个（空抽屉不算通过）。失败链用例断言：无轨迹事实时独立三段、上游 502 与下游 503 全文可见；有轨迹事实时失败链只出现在终态 Attempt 内且仍三段全文可见；另有成功请求用例断言 Token 与费用比例图例至少各出现一项。jsdom 组件测试只保留分区文案与「未记录」断言。用例集由 CI 的阻塞式 `web-e2e` 作业执行，本地可跑 `cd web && bun run test:e2e`。
- covers: `REQ-RD-010`
- Pass condition: 各档的宽度、栅格列数与字号关系符合所在断点的契约；1440×900 下内容不滚动；无截断、无省略号；失败链（独立或终态 Attempt 内）全文可见；同一事实不在两个明细区重复。

### VER-RD-011

- Method: Web 组件测试断言两个入口渲染同一组件（共享 test id 与分区结构）、Live 详情接口失败时按实时行字段渲染且无伪造占位、汇总桶只出现允许字段。
- covers: `REQ-RD-011`
- Pass condition: 两入口的分区与字段集合一致；Live 回退不造值；汇总桶出现全部允许字段且不出现端点、亲和、压缩与失败链。

### VER-RD-012

- Method: Core 单元测试覆盖 `reasoning_effort` 与 `reasoning.effort` 两种形态、缺失、非字符串、空字符串与 65 字符截断；服务端摄入/查询往返测试覆盖历史行与旧 Core 的 `null`；Web 组件测试覆盖展示与隐藏。
- covers: `REQ-RD-012`
- Pass condition: 字段往返正确；缺失、非字符串或空字符串为 `null`；超长值截断到 64 字符；历史行与旧 Core 为 `null`；详情在缺失时隐藏该行。

## Related ADRs

- [ADR 0037: 请求详情保留上游结构化错误字段](../../adr/0037-upstream-error-detail-persistence.md)
- [ADR 0040: 改写路径保留上游错误并持久化改写结果](../../adr/0040-rewrite-path-upstream-error-and-rewritten-code.md)

## Visual Evidence

![请求详情抽屉：失败因果链、关键指标与两栏明细（1440×900）](./assets/detail-drawer-desktop.png)
![请求详情抽屉：窄屏全屏单列（390×844）](./assets/detail-drawer-mobile.png)
![实时记录共用同一抽屉：四段交换与压缩率](./assets/detail-drawer-live.png)
![请求筛选支持搜索与多选](./assets/request-filters-multiselect.png)
![请求列表分页器支持每页 1000 条与虚拟滚动](./assets/request-page-size-1000.png)
![请求列表批量操作悬浮面板](./assets/request-batch-action-bar.png)
![请求详情：输出速度按 Response time 计算，tok/s 单位弱化为次级信息](./assets/output-speed.png)

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
