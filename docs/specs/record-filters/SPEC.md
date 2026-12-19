# 记录筛选与共享筛选条件

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: **Live records** 与 **Request log** 曾各自维护筛选控件与状态：实时记录需要点「应用筛选」、状态只按终态结果单值过滤；历史记录缺少解析后模型、下游 Key、结果分类与来源，且两页切换时筛选条件不保留。记录的输出速度列口径另由 `record-table-columns` 与 `request-detail` 拥有。
- In scope: 两页共用的筛选字段与 URL 状态、控件形态与多选语义、结果分类与 HTTP 状态拆分、实时/历史即时生效交互、在途行的终态过滤与客户端匹配、`GET /api/requests` 与 `live.records` 话题的筛选参数扩展。
- Out of scope: 时间范围共享（实时固定滚动 5 分钟；历史保留自己的 `range`）、条数与游标共享、列偏好与列定义、请求详情内容。

## Terms and Interfaces

- **Record filter state** (记录筛选状态): 两页共用的一组条件：`model`、`resolved_model`、`upstream`、`downstream_key`、`outcome`、`http_status`、`source`。
- **Terminal-only criteria** (仅终态条件): `outcome` 或 `http_status` 非空；只描述终态结果，因此在途行不参与匹配。
- Interface: 共享 URL 查询参数：`model`（可重复）、`resolved_model`、`upstream`（可重复）、`downstream_key`（可重复）、`status`（结果分类，沿用实时记录旧参数名，可重复）、`http_status`（可重复）、`source`；重复键表示同字段 OR，不同字段 AND。
- Interface: `GET /api/requests` 接受 `model`、`resolved_model`、`upstream`、`downstream_key`、`status`（HTTP 状态码）、`outcome`、`source`、`from`、`to`、`cursor`、`limit`。
- Interface: `live.records` 话题 `params.filters` 接受 `model`、`resolved_model`、`upstream`、`status`（终态结果分类）、`http_status`、`downstream_key`、`source`；同时接受旧版标量字符串/整数形式。
- Interface: `web/src/features/records/filters.ts` 负责共享状态的读取、写入、稳定 key 与 topic 映射；`web/src/features/records/record-filter-bar.tsx` 是两页唯一的筛选栏组件。

## Requirements

### REQ-RF-001

- 两页 MUST 共享同一组筛选字段与同一组 URL 参数；切换实时/历史、刷新、前进/后退 MUST 保留这些条件以及不相关的查询参数（如 `mode`、`request`、`sort`）。
- URL 中的无效结果分类、非法 HTTP 状态码、既非规范 UUID 也非 `demo-...` 演示标识的 `upstream`/`downstream_key` 与不符合来源格式的 `source` MUST 被忽略；上游与下游 Key 标识 MUST 以小写规范 UUID（演示数据保留 `demo-...` 标识）形式写入。
- 时间范围、每页条数与游标不属于共享条件。

### REQ-RF-002

- 模型、上游、下游 Key、结果分类与 HTTP 状态 MUST 为可搜索的多选下拉；解析后模型 MUST 为可搜索的单选下拉；来源 MUST 为单行文本输入，只接受 `^[a-z0-9._-]{1,64}$`；不合法来源 MUST NOT 写入 URL 或查询，并在输入框附近提示格式要求。
- 同字段多选 MUST 按 OR 匹配，不同字段 MUST 按 AND 匹配；空值表示未启用该条件。
- 模型搜索按模型 ID；上游搜索匹配名称与记录 ID；下游 Key 搜索匹配名称、记录 ID 与 key 前缀；解析后模型搜索按模型 ID。
- 筛选栏 MUST 保留「清空筛选」，一次清空全部共享条件并清空来源草稿。

### REQ-RF-003

- 实时记录与历史记录 MUST 都不提供「应用筛选」按钮；下拉选中/取消 MUST 立即生效，来源文本输入按上条规则防抖后生效。
- 来源文本输入 MUST 在防抖 300ms 后生效；回车与失焦 MUST 立即生效；不合法来源 MUST NOT 提交；输入法组字期间的回车 MUST NOT 提交。实现 MUST NOT 因实时话题或 SSE 重渲染重置防抖计时。
- 每次筛选变化 MUST 用 `replace` 写 URL；历史页 MUST 同时把游标重置到第一页并清空已选记录。

### REQ-RF-004

- `outcome` 与 `http_status` MUST 拆成两个独立条件：`outcome` 表示终态结果分类（`success`、`upstream_error`、`local_error`、`client_disconnected`、`aborted`）；`http_status` 表示 100–599 的 HTTP 状态码。
- 任一仅终态条件存在时，实时记录 MUST 只显示终态行并隐藏在途行；其余条件 MUST 由客户端应用到在途行（`outcome`/`http_status` 命中时在途行自然不匹配）。
- 实时页在 URL 与共享状态中使用 `status` 承载结果分类以兼容既有链接；历史查询向 `GET /api/requests` 发送 `status`（HTTP 状态）与 `outcome`（结果分类），实时话题发送 `status`（结果分类）与 `http_status`（整数）。

### REQ-RF-005

- `GET /api/requests` MUST 支持重复的 `downstream_key`（规范 UUID）与重复的 `outcome`（仅合法终态分类），空值等同于未提供；非法值 MUST 返回 `400`。
- 服务端存储筛选 MUST 对 `downstream_key` 与 `outcome` 使用同字段 OR、跨字段 AND 语义。
- `live.records` 话题 MUST 接受数组形式的筛选值并映射到终态查询；旧版标量字符串/整数 MUST 继续可解析，重复值与空串 MUST 被归一化。

## Verification

### VER-RF-001

- Method: 单元测试 `web/src/features/records/filters.test.ts` 与路由/页面测试。
- covers: `REQ-RF-001`, `REQ-RF-004`
- Pass condition: 重复参数往返一致、`status` 映射结果分类、`http_status` 映射状态码；无效分类、原型键、非法 HTTP 状态码、非规范 UUID 与不合法来源值被丢弃；`/live/records` 切换实时/历史保留同一组条件。

### VER-RF-002

- Method: 组件与页面测试（`web/src/features/live/panels-records.test.tsx`、`web/src/pages/requests/index.test.tsx`、`web/src/pages/live/records.test.tsx`）。
- covers: `REQ-RF-002`, `REQ-RF-003`
- Pass condition: 多选/单选/来源控件可用，选择后无「应用筛选」即触发查询或重订阅；来源在 300ms 后、回车或失焦时写入，不合法来源不提交并显示格式提示；历史分页状态在条件变化后复位且不复用旧游标。

### VER-RF-003

- Method: 服务端契约与话题测试（`server/internal/httpapi/contract_test.go`、`server/internal/live/live_test.go`、`server/internal/store/usage_query_integration_test.go`）及 Web 请求映射断言。
- covers: `REQ-RF-005`
- Pass condition: `/api/requests` 解析并转发 `downstream_key` 与 `outcome` 多值，非法值与空白值契约正确；`live.records` 数组筛选映射到 `DownstreamKeys`/`Outcomes`/`Statuses`，空串 `http_status` 被归一化，旧标量仍可解析，非法数组元素返回 `invalid_params`。

## Related ADRs

None

## Visual Evidence

![历史记录：统一的七字段筛选栏，无「应用筛选」按钮](./assets/record-filters-history.png)
![实时记录：从历史切换后保留同一组筛选条件](./assets/record-filters-live.png)

## References

- `../record-table-columns/SPEC.md`
- `../realtime-dashboard/SPEC.md`
- `./IMPLEMENTATION.md`
- `./HISTORY.md`
