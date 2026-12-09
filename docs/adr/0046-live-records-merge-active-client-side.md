# 实时记录在前端合并活跃快照与终态记录

实时记录需要同时显示在途请求与终态记录，但两者的数据源和刷新节奏不同：`live.active` 每 250ms 由控制面轮询 core 生成，`live.records` 每 2s 从已落库的 `usage_events` 读取最近 5 分钟终态行。决定由 Web 端把两个 topic 按 `request_id` 合并，终态优先，`terminal_only=1` 只读 `live.records`；服务端不新增合并 topic，也不改变两个 topic 的 wire 形状。这样在途状态保持 250ms 时效，终态列表保持 2s 的刷新节奏与已落库事实，避免服务端为了合并而在 250ms 窗口查库或把在途拖到 2s。

## Considered Options

- 新增 `live.requests` 合并 topic：筛选与上限由服务端统一，但需要新的契约与测试，且 topic 刷新要么每 250ms 查库，要么把在途降到 2s；拒绝。
- 扩展 `live.records` 返回在途行：会破坏 `RequestSummary` 的终态语义，并让详情接口面对尚未落库的请求；拒绝。
- Web 端合并：不改 wire 契约，两个 topic 各自保持节奏；筛选、上限与暂停语义由前端明确定义；接受。

## Consequences

- 记录视图的筛选、20/50/100 上限与暂停需要在前端同时处理两个数据源；在途组单独限制 100 条。
- 终态记录超出终态上限时，在途行在 5s 未知宽限后按上限自然消失，不额外补取。
- `live.records` 仍是唯一的终态记录契约；其他页面继续只消费它。
