# 记录表列偏好与共享列注册表 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 新增主题，`Lifecycle=active`，无被替代 spec。
- **Request log** 与 **Live records** 的列均由本主题的注册表定义，替代此前各自的内联列数组；API 载荷只增字段、不回填历史行（逐行维度可空，聚合新增非空 `input_tokens_paired`）；Web 的 `LiveRecord` 收敛为 `RequestSummary` 并删除实时话题从未发送的字段。
- 列偏好只存浏览器 `localStorage` 的 `token-ne.table-columns.v1`：清除浏览器数据即失去偏好，属预期行为；不做迁移与账号级同步。

## Replacements / Background

- 触发背景：两张记录表列集分叉、语义相同的列渲染口径不一致、**Request log** 的上游列显示上游 ID 而非目录名，且使用方无法按自己的工作流选择列。
- 与既有主题的关系：`realtime-dashboard` 拥有 **Live records** 的面板行为；`request-detail` 拥有 **Request detail** 抽屉与深链；`usage-analytics` 拥有窗口级统计口径。本主题只拥有记录表的列契约与列偏好，并复用它们的渲染口径与格式化函数。
- 争议点与结论：token 维度原本被有意留在 `RequestDetail`；逐行「缓存命中率」无法由列表载荷推出，因此改为把 5 个 token 维度与 `error_class`/`error_code` 提升到列表载荷。理由与取舍见 ADR 0043。
- 术语背景：规范名 **Cache hit rate**（缓存命中率），窗口口径与行级口径共用同一定义；「缓存率」只作口语别名，不进界面与文档。
- 已知偏差（本主题修正）：修正前窗口 KPI「缓存命中率」只筛分子、分母覆盖全部输入，缓存计数缺失的记录被按 0 计入；本主题把两个计数统一为「分子与分母同批已知」（服务端 `input_tokens_paired`），并让行级与窗口级缓存率共用同一口径。
- 实现背景：列注册表的声明顺序决定了属表的默认表头（按可用表与默认可见性过滤后得出），因此注册表顺序是契约的一部分；`LiveRecord` 收敛为 `RequestSummary`，实时记录话题与请求列表共用同一份载荷，不再各自声明字段。
- 2026-12-18：新增 `output_speed`（输出速度）列，两表可用且默认隐藏；分母统一为 **Response time**（`duration_ms - ttft_ms`），详情抽屉「输出速度」复用同一函数；模型性能表的 `avg_response_ms` 列名改为「平均总耗时」以避免与响应时间混淆。
- 兼容性：API 只增字段，不回填历史行；逐行维度可空，聚合新增非空 `input_tokens_paired`；列偏好为浏览器侧状态，清除站点数据即回到默认，不参与迁移。

## Related Changes

- PR #118（`th/界面优化`）：记录表列偏好与可搜索筛选的首个交付。

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`