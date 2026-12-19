# 记录表列偏好与共享列注册表

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: **Request log** 与 **Live records** 两张记录表的列集各写在各处，列宽、顺序和可见性都不由使用者控制；同一语义的列在两张表里渲染口径已经分叉（模型、状态、上游），**Request log** 的上游列甚至只显示上游 ID 而不显示目录名。用量记录里已有、但列表载荷未携带的证据（token 维度、错误分类）使「缓存命中率」「错误分类」这类高价值列无法出现。
- In scope: 两表共用的列注册表、列可见性与顺序的浏览器侧偏好、列设置面板与可访问性、窄屏卡片模式跟随、`Request log` 上游列显示名修复、列表载荷的 token 维度与错误字段扩展、Web 类型与服务端载荷对齐。
- Out of scope: 列宽与行密度自定义；表头排序（只允许后端支持的字段）；列预设；表格导出；服务端/账号级偏好同步；把详情抽屉展示的压缩算法/模式/级别、编码、改写标记、上游 TTFB 与尝试耗时提升为列；新增候选列以外的列。

## Terms and Interfaces

- **Request log** (请求记录): 按时间区间检索历史用量记录的控制面页面。
- **Live records** (实时记录): **Live view** 的「记录」视图，只覆盖滚动窗口。
- **Column preference** (列偏好): 两张记录表的列可见性与列顺序；保存在浏览器侧、按表独立，不写入分享链接，也不随账号同步。
- **Cache hit rate** (缓存命中率): **Cached input tokens** 占输入 tokens 的比例；只有两者同时已知时才计入，缺失表示未知，不补零。
- Interface: `web/src/features/requests/record-columns.tsx` 导出列注册表；两张记录表都从它构造列数组，`DataTable` 与 `Column<T>` 契约不变。
- Interface: `token-ne.table-columns.v1` 形如 `{ "<tableId>": { "order": string[], "hidden": string[] } }`，`tableId` 取 `requests`、`live.records`。
- Interface: `GET /api/requests` 与 `live.records` 话题的 `RequestSummary` 增加可空字段 `input_tokens`、`cached_input_tokens`、`cache_write_tokens`、`output_tokens`、`reasoning_tokens`、`error_class`、`error_code`。

## Requirements

### REQ-RTC-001

- 两张记录表的全部列 MUST 来自同一个列注册表；同一列 key MUST 只有一个标题和一个渲染器。
- 注册表 MUST 为每一列声明其可用表；构造列数组 MUST 只使用当前表可用的列。
- **Request log**、**Live records** 与其概览预览 MUST NOT 各自维护内联列数组。
- Overview 页的请求预览 MUST 使用自己的固定列集，MUST NOT 读取 **Column preference**。

### REQ-RTC-002

- 注册表 MUST 至少包含下表列；「默认」表示首次访问时的可见状态，表的行顺序 MUST 是注册表声明顺序：两张表的默认表头由它过滤掉不可用与默认隐藏的列后得出。

| key | 标题 | 可用表 | 默认 |
|---|---|---|---|
| `time` | 时间 | 两表 | 可见 |
| `model` | 模型 | 两表 | 可见 |
| `resolved` | 解析后 | 两表 | 仅实时可见 |
| `upstream` | 上游 | 两表 | 可见 |
| `upstream_model` | 上游模型 | 两表 | 隐藏 |
| `status` | 状态 | 两表 | 可见 |
| `key` | 下游 Key | 两表 | 仅实时可见 |
| `source` | 来源 | 两表 | 仅实时可见 |
| `egress` | 出站 | 两表 | 仅请求记录可见 |
| `requests` | 请求数 | 仅请求记录 | 可见 |
| `attempts` | 尝试 | 两表 | 可见 |
| `ttft` | TTFT | 两表 | 可见 |
| `duration` | 总耗时 | 两表 | 可见 |
| `output_speed` | 输出速度 | 两表 | 隐藏 |
| `tokens` | Token | 两表 | 可见 |
| `cache_rate` | 缓存命中率 | 两表 | 隐藏 |
| `input_tokens` | 输入 Token | 两表 | 隐藏 |
| `cached_input_tokens` | 缓存输入 Token | 两表 | 隐藏 |
| `cache_write_tokens` | 缓存写入 Token | 两表 | 隐藏 |
| `output_tokens` | 输出 Token | 两表 | 隐藏 |
| `reasoning_tokens` | 推理 Token | 两表 | 隐藏 |
| `cost` | 费用 | 两表 | 可见 |
| `req_bytes_downstream` | 下游请求体积 | 两表 | 隐藏 |
| `req_bytes_upstream` | 上游请求体积 | 两表 | 隐藏 |
| `resp_bytes_downstream` | 下游响应体积 | 两表 | 隐藏 |
| `resp_bytes_upstream` | 上游响应体积 | 两表 | 隐藏 |
| `req_compression_ratio` | 请求压缩比 | 两表 | 隐藏 |
| `resp_compression_ratio` | 响应压缩比 | 两表 | 隐藏 |
| `error_class` | 错误分类 | 两表 | 隐藏 |
| `error_code` | 错误码 | 两表 | 隐藏 |
| `endpoint` | Endpoint | 两表 | 隐藏 |
| `stream` | 流式 | 两表 | 隐藏 |
| `affinity_source` | 亲和来源 | 两表 | 隐藏 |
| `affinity_bound_upstream` | 亲和首绑目标 | 两表 | 隐藏 |
| `affinity_epoch` | 亲和代际 | 两表 | 隐藏 |
| `request_id` | 请求 ID | 两表 | 隐藏 |
| `prompt_cache_key` | 缓存键 | 两表 | 隐藏 |
| `detail` | 详情 | 两表 | 可见 |
- 上游 / 下游 Key 的已归档状态 MUST 以行内标记呈现，MUST NOT 单独成列。

### REQ-RTC-003

- 首次访问的默认可见列与顺序 MUST 是：**Request log** 为 时间、模型、上游、状态、出站、请求数、尝试、TTFT、总耗时、Token、费用、详情；**Live records** 为 时间、模型、解析后、上游、状态、下游 Key、来源、尝试、TTFT、总耗时、Token、费用、详情。
- 新增列 MUST 默认隐藏。
- `detail` MUST 固定在末位，MUST NOT 被隐藏或移动；`time` MUST NOT 被隐藏。
- 偏好 MUST 至少保留一个可见数据列；不满足时 MUST 拒绝该次隐藏操作并给出可读提示。

### REQ-RTC-004

- **Column preference** MUST 保存在 `localStorage` 的 `token-ne.table-columns.v1` 下，按 `tableId` 分区，形如 `{ "order": string[], "hidden": string[] }`。
- 读取 MUST 逐项对照注册表校验，MUST 丢弃未知 key、重复 key 与当前表不可用的 key；缺失或非法的分区 MUST 回落为默认。
- 恢复默认 MUST 清空该表的偏好并回到默认可见列与默认顺序。
- 存储不可用或写入失败 MUST 只影响偏好持久化，MUST NOT 阻塞表格渲染。
- 偏好 MUST NOT 写入 URL、分享链接或任何服务端接口。

### REQ-RTC-005

- 每张记录表 MUST 在筛选行的最右端提供「列」按钮，打开 Radix Popover 形式的列设置面板，显示当前顺序且即时生效。
- 面板 MUST 使用多选复选列表（原生 checkbox）表达可见性，MUST NOT 使用 `Switch`（`Switch` 只表达单个开关）。
- 面板 MUST 支持调整列顺序，且拖拽 MUST NOT 是唯一路径：MUST 提供键盘可达的上移/下移操作。
- 行内的上移/下移 MUST 使用行内小图标动作（24px、无边框无底色，悬停或聚焦才提亮）并成对紧贴显示，MUST NOT 使用 32px/40px 的正圆图标按钮；禁用态降低不透明度而不是隐藏。
- 面板 MUST 用「身份 / 用量与费用 / 性能 / 传输与压缩 / 排查」标签标注每一个可配置列（固定末位的详情列不参与配置）；顺序 MUST 仍是唯一一条跨分组的线性序列，分组 MUST NOT 进入持久化结构。
- 面板 MUST 提供「恢复默认」。
- 所有图标按钮 MUST 带 `aria-label`；打开、勾选、排序、恢复默认 MUST 全部键盘可达。

### REQ-RTC-006

- 窄屏（<719px）卡片模式 MUST 跟随同一可见列集合与顺序；隐藏列 MUST NOT 渲染为卡片字段。
- 空态、加载态与错误态的文案 MUST 保持不变。

### REQ-RTC-007

- **Request log** 的上游列 MUST 按目录名渲染：`upstream_name` → `upstream_id` → `—`。
- 上游 ID MUST 保留在 tooltip 中；上游已归档时 MUST 保持名称可读并给出归档标记。
- 该渲染口径 MUST 与 **Request detail** 抽屉、**Live records** 及路由信号面板一致。
- demo 夹具 MUST 同时提供 `upstream_id` 与 `upstream_name`，使 demo 路径不再以 UUID 作为默认展示。

### REQ-RTC-008

- `GET /api/requests` 与 `live.records` 话题的 `RequestSummary` MUST 返回 REQ-RTC-002 所需的 `input_tokens`、`cached_input_tokens`、`cache_write_tokens`、`output_tokens`、`reasoning_tokens`、`error_class`、`error_code`。
- 新字段 MUST 为可空；历史行 MUST NOT 被回填。
- 代码中「token 维度只留在 `RequestDetail`」的约定 MUST 被显式取代并同步注释。
- `openapi.yaml`、`docs/api.md` 与 Web 类型 MUST 与新载荷同步。

### REQ-RTC-009

- `cache_rate` MUST 计算为 `cached_input_tokens / input_tokens`。
- 两者任一缺失、或 `input_tokens` 为 0 时 MUST 显示 `—`，MUST NOT 补零。
- 口径 MUST 成对：分子与分母 MUST 只覆盖两个计数同时已知的记录。
- `/stats` 的窗口 **Cache hit rate** MUST 使用同一口径；只过滤输入侧的配对（分子筛 `input_tokens` 非空、分母不筛）MUST NOT 保留。

### REQ-RTC-010

- 体积列 MUST 使用既有数字格式化；压缩比 MUST 用 `record-columns.tsx` 的 `compressionRatioText`（上游字节 ÷ 解码后字节，未知或无解码体积时显示 `—`）。
- 缺失事实 MUST 显示 `—`，MUST NOT 猜测或补零。

### REQ-RTC-011

- Web 类型 MUST 以服务端实际载荷为准：`LiveRecord` MUST NOT 保留实时话题从不发送的字段（如 `upstream_ttfb_ms`），`RequestDetail` MUST 补齐 `price_source`、`price_source_id`（`image_*` 已在既有类型中）。
- 界面 MUST NOT 保留对从不填充字段的读取。

### REQ-RTC-012

- `DataTable`、`Column<T>` 与其既有 props MUST 保持向后兼容；本主题对 `DataTable`/`Column<T>` 只新增列注册表、偏好模块与设置面板（载荷扩展见 REQ-RTC-008/REQ-RTC-011）。

### REQ-RTC-013

- 注册表 MUST 提供 `output_speed` 列（标题「输出速度」，分组「性能」，两表可用，首次访问默认隐藏）；其值由列表载荷的 `output_tokens`、`duration_ms`、`ttft_ms` 计算，MUST NOT 新增 API 字段或回填历史行。
- 分母 MUST 是 **Response time**（`duration_ms - ttft_ms`，只覆盖产生终态的最后一个尝试）：`output_tokens / (response_time / 1000)`，保留 1 位小数并带 `tok/s`；MUST NOT 以总耗时或尝试级上游耗时替代。
- `output_tokens`、`duration_ms` 或 `ttft_ms` 缺失、或 `duration_ms <= ttft_ms` 时 MUST 显示 `—`；非流式请求按协议 `ttft_ms` 为 `null`，同样显示 `—`；在途行 MUST 显示 `—`。
- 请求详情抽屉的「输出速度」MUST 使用同一函数与同一口径（见 `../request-detail/SPEC.md`），MUST NOT 保留第二份公式。

## Verification

### VER-RTC-001

- Method: 静态检查与组件测试；确认两表列数组由注册表构造，且注册表 key 无重复、每 key 唯一渲染器。
- covers: `REQ-RTC-001`, `REQ-RTC-002`
- Pass condition: 两表渲染出的表头序列与注册表声明一致，代码中不存在第二份内联列定义。

### VER-RTC-002

- Method: 单元测试（`web/src/features/requests/column-preference.test.ts`）断言默认表头序列。
- covers: `REQ-RTC-003`
- Pass condition: **Request log** 与 **Live records** 的默认表头与默认列清单逐列一致；新增列默认不出现。

### VER-RTC-003

- Method: 偏好单元测试，沿用 `web/src/demo/inspector/layout.test.ts` 的键前缀/写入值/未知值口径。
- covers: `REQ-RTC-004`
- Pass condition: 键名与形状符合约定；未知、重复、不可用 key 被修剪；恢复默认回到默认序列；存储抛错时表格仍渲染。

### VER-RTC-004

- Method: 交互测试（勾选隐藏列、拖拽换序、键盘上移、尝试隐藏全部数据列）+ 浏览器核对 600px 卡片。
- covers: `REQ-RTC-003`, `REQ-RTC-005`, `REQ-RTC-006`
- Pass condition: 表头与行单元格同步增减/换序；`detail` 无法移动或隐藏；`time` 无法隐藏；最后一个数据列无法隐藏；窄屏卡片字段同集合。

### VER-RTC-005

- Method: demo 夹具检查 + 浏览器核对（上游列单元格暂无自动化行渲染测试）。
- covers: `REQ-RTC-007`
- Pass condition: 有名称的行显示名称且 tooltip 为 ID；缺名称的行回退 ID；两者皆无显示 `—`；demo 行显示名称。

### VER-RTC-006

- Method: `server/internal/store` 的列表载荷测试与 OpenAPI 契约测试；实时话题直接序列化同一份 `RequestSummary`，由类型契约保证。
- covers: `REQ-RTC-008`, `REQ-RTC-011`
- Pass condition: 列表载荷携带新字段；历史行为 `null`；OpenAPI 与 Web 类型一致。

### VER-RTC-007

- Method: `cache_rate` 单元测试（缺失、0、正常三态）；体积与压缩比走浏览器核对（压缩比 = 上游字节 ÷ 解码后字节，见 REQ-RTC-010；抽屉展示的是网关两跳之间的变化，两者不要求文案一致）。
- covers: `REQ-RTC-009`, `REQ-RTC-010`
- Pass condition: 缺失与 0 显示 `—`；正常值等于 `cached_input_tokens / input_tokens`；窗口 KPI 与行级列同口径（缓存计数缺失的记录不按 0 同时进入分子与分母）；压缩比按 REQ-RTC-010 的口径显示，缺失或解码后为 0 时 `—`。

### VER-RTC-008

- Method: 运行 `web/src/components/data-table.test.tsx` 与用列注册表的页面测试，确认 `DataTable`/`Column<T>` 的既有 props 与行渲染行为未被修改。
- covers: `REQ-RTC-012`
- Pass condition: 既有 `DataTable` 契约测试无需修改即通过；两张记录表仍按 `columns` 数组渲染表头与单元格。

### VER-RTC-013

- Method: 单元测试 `web/src/features/records/output-speed.test.ts` 与列注册表测试 `web/src/features/requests/column-preference.test.ts`；抽屉测试复用同一函数。
- covers: `REQ-RTC-013`
- Pass condition: 正常样本等于 `output_tokens / ((duration_ms - ttft_ms) / 1000)` 并保留 1 位小数；缺 TTFT（非流式）、窗口不为正或输出缺失时返回 `—`；`output_speed` 在两表注册且默认隐藏。

## Related ADRs

- [ADR 0043: 记录表列偏好保存在浏览器侧并由共享列注册表服务](../../adr/0043-record-table-column-preferences.md)

## Visual Evidence

![请求记录的列设置面板：可见性勾选、拖拽与键盘排序、恢复默认](./assets/requests-panel.png)
![请求记录：隐藏出站并启用缓存命中率、请求/响应压缩比与错误分类](./assets/requests-configured.png)
![实时记录的列设置面板：同一注册表服务的第二张表](./assets/live-panel.png)
![请求记录：启用「输出速度」列，tok/s 单位弱化显示](./assets/output-speed-column.png)

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
- `../realtime-dashboard/SPEC.md`
- `../request-detail/SPEC.md`
- `../usage-analytics/SPEC.md`