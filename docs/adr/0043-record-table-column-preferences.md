# ADR 0043: 记录表列偏好保存在浏览器侧并由共享列注册表服务

Status: Accepted.

## Context

**Request log** 与 **Live records** 是两张同源数据（`store.RequestSummary`）的记录表，却各自维护列数组：请求记录的列导出在 `web/src/features/requests/presentation.tsx`，实时记录的列内联在 `web/src/features/live/panels-records.tsx`。结果同一语义的列在两张表里渲染成不同东西（模型有/无解析后回退、状态用两套 outcome 文案、上游一处显示目录名一处显示 UUID），使用方也无法按自己的工作流选列或调顺序。

同时，逐行「缓存命中率」与「错误分类」所需字段被有意留在详情层：`server/internal/store/usage_query.go` 里写着 "The token dimensions stay on RequestDetail; the request list and the live trend need only these two."。只做前端的列开关，只会得到一批永远显示 `—` 的死列。

## Decision

- 列定义收敛为单一注册表（`web/src/features/requests/record-columns.tsx`）：每列声明 key、标题、渲染器与可用表，同一 key 只有一个渲染器；两张记录表都从它构造列数组，`DataTable`/`Column<T>` 契约不变。
- 列偏好是 **Column preference**：可见性 + 顺序（唯一一条跨分组的线性序列），存在 `localStorage` 的 `token-ne.table-columns.v1`，按 `tableId`（`requests`、`live.records`）分区；读取时按注册表修剪未知/重复/不可用 key，缺省回落默认；提供「恢复默认」。
- 偏好按表独立：两表可用列不同、使用场景不同（历史区间检索 vs 滚动窗口），共用的是列语义与注册表，不是偏好值。
- 默认可见列集与顺序逐列等于变更前，新增列默认隐藏；上游列单元格由记录 ID 改为目录名（ID 进 tooltip，归档行加行内标记），下游 Key 列在 Key 已归档时同样加行内标记，这是本次仅有的两处单元格可见变化；`detail` 固定末位且不可隐藏/移动，`time` 不可隐藏，至少保留一个可见数据列。
- 设置面板用 Radix Popover + 多选复选列表（非 `Switch`）+ 排序；拖拽不是唯一路径，必须提供键盘可达的上移/下移。
- 服务端把 5 个 token 维度与 `error_class`/`error_code` 提升到列表载荷，取代 "token 维度只留在 `RequestDetail`" 的约定；**Cache hit rate** 是派生列不落库，行级与 `/stats` 窗口级共用同一定义（两者同时已知才计入，缺失不补零）。
- 明确不做：列宽与行密度、表头排序、列预设、表格导出、服务端/账号级偏好同步、把 `Request detail` 专属的压缩算法/模式/级别、编码、改写标记、上游 TTFB 与尝试耗时提升为列（字节与压缩比已是记录表列）。

## Considered Options

- **偏好存服务端账号设置**：跨设备同步更"正确"，但要新增偏好表、API、迁移与权限边界，且产品里已有 `token-ne.navigation.v1`、主题等本地偏好的既定做法。拒绝。
- **两张表各留自己的列定义，只加前端开关**：改动最小，但语义分叉会继续扩大，且「缓存命中率」「错误分类」永远是死列。拒绝。
- **用「简单/详细」这类列模板替代列偏好**：仓库里已有该模式（`panels-performance.tsx` 的简单/详细切换），但两档无法覆盖「体积」「压缩比」「亲和」等组合需求。拒绝。
- **token 维度继续只留详情，缓存命中率不进记录表**：避免协议扩展，但记录表失去最主要的成本排查列。拒绝。
- **把详情里全部传输事实（压缩算法/模式/级别、编码、改写标记、上游 TTFB）都做成列**：列数爆炸且多数列常年空白。拒绝，留在 `Request detail`。
- **偏好写入 URL**：可分享但会污染深链与筛选状态，且与「只存本机」的既有约定冲突。拒绝。

## Consequences

正面：

- 两张记录表共享同一列语义，上游等列的渲染口径不再分叉；**Request log** 的上游列不再显示 UUID。
- 使用方可以按成本、性能或排查视角自组列；偏好即时生效且不触碰服务端。
- 列表载荷补齐 token 维度与错误字段后，记录表第一次具备逐行成本与失败归因能力。

负面：

- 清除浏览器数据会丢失列偏好，且不做迁移。
- 列数上限提高后，宽表在窄屏只能依赖卡片模式与横向滚动；列宽仍不可控。
- 列表载荷扩展是协议变更：OpenAPI、`docs/api.md`、Web 类型与 demo 夹具必须同批更新，Web 先于 API 上线时新增列显示 `—`。
- 断言表头的测试随默认列集固定下来，未来增删默认列需要同步更新测试。

## References

- `../specs/record-table-columns/SPEC.md`
- `../specs/realtime-dashboard/SPEC.md`
- `../specs/request-detail/SPEC.md`
- `../specs/usage-analytics/SPEC.md`
- `../specs/http-compression/SPEC.md`
- `../../GLOSSARY.md`