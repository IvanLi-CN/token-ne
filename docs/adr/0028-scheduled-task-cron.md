# ADR 0028: 计划任务使用 UTC cron 与单一频率入口

## Status

Accepted. Amended by [ADR 0034](./0034-business-timezone.md): cron 挂钟时间改为按部署业务时区解释，DST 策略与日界定义见该 ADR；本 ADR 的其余决定继续有效。Supersedes [ADR 0027](./0027-scheduled-tasks-in-api-process.md) for task granularity (one global subscription-update task instead of one row per subscription) and the scheduling model (five-field UTC cron instead of an editable interval-only trigger). ADR 0028 makes the scheduled-task page the sole editor of the single shared frequency; the subscription page only displays it. The lease, 30-second in-process ticker, backoff and run-history decisions in ADR 0027 remain in force.

## Context

首个计划任务版本把刷新频率保存在 `proxy_subscriptions.interval_seconds`，计划任务只镜像该间隔，任务页不允许编辑。管理员需要 crontab 语义和单一频率入口；任务页还必须同时提供任务定义列表和执行记录列表。订阅页只展示频率并跳转任务页，避免两套可编辑间隔产生无法解释的漂移。

## Decision

- 计划触发使用五段 crontab 表达式；表达式本身不携带时区字段，挂钟时间由部署业务时区解释（见 ADR 0034）。不支持秒级 cron。`scheduled_tasks.cron_expression` 是唯一事实。
- `interval_seconds` 保留为兼容投影和退避上限，不再作为独立管理输入。投影取相邻两次匹配的最小间隔，并 clamp 到 `[300, 604800]` 秒；无法表示的频率仍由 `cron_expression` 决定实际触发。
- 计划任务页是唯一编辑入口；保存更新唯一任务、全部订阅兼容投影和下一次运行时间，订阅页只展示该频率。订阅更新 MUST 只有一条全局任务，不为每个订阅创建任务行。
- 手动触发和计划触发共用同一全局租约并分别记录 `manual` / `scheduled`。计划任务页的“立即运行”是**全局手动运行**：刷新全部启用订阅并只写一条聚合运行记录。订阅行的“立即刷新”是**按订阅手动运行**：领取同一全局租约，只刷新该订阅，也记录为该全局任务的一条 `manual` 运行；两种入口互斥，不得并发。全局手动运行刷新全部启用订阅，可以消费已到期槽位并推进下一次 cron；订阅行按订阅刷新不得消费已到期的全局槽位，该槽位仍留给批量刷新。
- 计划任务页左侧只有一条全局“订阅更新”任务，频率设置入口位于任务卡片；右侧执行记录默认展示全部任务，选中后才过滤，记录通过 `GET /api/scheduled-task-runs` 读取。
- 频率配置界面使用常用预设加自定义 cron；预设是 UI 糖，API 仍接收标准 cron。

## Consequences

正面：

- 一个频率只有一个事实源和一个编辑入口，订阅页与任务页不会漂移。
- 管理员可以使用标准 cron，同时保留常用频率的友好选择。
- 任务定义与执行历史分离，排障和审计更直接。

负面：

- cron 解析器必须维护并测试列表、范围、步长、名称和 UTC 边界。
- 旧客户端需要通过计划任务页或 cron API 调整频率，不能再用订阅请求携带频率。
- 失败重试可能早于下一次 cron，这是对标准 cron 的有意扩展。
