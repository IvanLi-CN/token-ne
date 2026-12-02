# ADR 0026: 计划任务在 API 进程内用数据库租约调度

## Status

Superseded by [ADR 0027](./0027-scheduled-task-cron.md) for the scheduling model: per-subscription task granularity, interval-only triggers, and the editable per-subscription frequency. ADR 0027 replaces them with one global subscription-update task, five-field UTC cron, and a shared frequency edited only from the task page while the subscription page displays it. The database lease, 30-second in-process ticker, backoff and run-history decisions in this ADR remain in force.

## Context

token-ne 控制面需要按订阅自己的间隔抓取和刷新代理节点，但仓库没有计划任务。候选方案包括：每个订阅一个独立 goroutine、交给宿主 cron/systemd、或引入独立 worker/队列。订阅刷新需要持久化间隔、下一次运行时间、租约、退避、运行历史和手动刷新；同时控制面目前是单 API 进程，未来可能多副本。

## Decision

- 增加通用但最小的 `scheduled_tasks` 与 `scheduled_task_runs`。首个版本只注册 `proxy.subscription.refresh`，每个订阅对应一条任务行。
- API 进程内运行 30 秒 ticker，按到期时间领取任务；领取使用 PostgreSQL 行锁/租约，保证同一任务不会并发执行，进程崩溃后租约过期可重试。
- 任务按间隔调度，首个版本只支持间隔，不支持 cron 表达式。
- 刷新成功后按间隔加 0–10% 抖动；失败使用 30 秒 → 2 分钟 → 10 分钟退避，并以订阅间隔为上限。
- 手动刷新复用同一租约并记录 `manual` 运行；运行记录保留 30 天。
- 不引入外部 cron、消息队列或独立 worker 服务；不把调度状态放在进程内存。

## Consequences

正面：

- 调度状态、租约和运行历史都在数据库，控制面重启可恢复。
- 多副本部署时，行锁/租约能避免同一任务重复执行。
- 手动刷新和计划刷新共享一套并发保护和审计。

负面：

- API 进程承担后台调度；关闭和重启必须处理在途任务。
- 任务表需要定期清理，运行历史有 30 天保留成本。
- 首个版本没有 cron，复杂日历表达式需要后续扩展。
