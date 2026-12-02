# 代理订阅、批量导入与计划刷新实现状态

> 当前有效规范以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实。

## Current Status

- Implementation: 已实现。控制面具备代理订阅、三种格式的批量导入、订阅刷新差异应用、通用计划任务、延迟端口分配、XHTTP/XMUX 传输、`系统 -> 代理` 页面和 `系统 -> 计划任务` 页面；Upstreams 只保留 `egress_proxy_id` 绑定选择器。
- Lifecycle: active（已实现，等待 Compose/真实 XP 端到端验证）
- Feature switch: 无单独开关。页面入口始终存在；Xray overlay 未部署时仍可管理库存，但启用档案会被现有网络门禁拒绝。

## Implementation Coverage

| Requirement | Implementation | Verification | Status |
| --- | --- | --- | --- |
| `REQ-PRX-001` | `server/migrations/00024_proxy_subscriptions.sql`、`server/internal/store/egress.go`、`server/internal/store/egress_backfill.go`、`server/internal/httpapi/egress.go` | 来源字段、`node_key` best-effort 回填与部分唯一索引、订阅节点只读、删除/绑定约束、`missing` 禁止启用 | 已实现；迁移与 store 集成测试通过 |
| `REQ-PRX-002` | `server/internal/store/egress.go`、`server/internal/xray/reconcile.go` | 并发分配、停用保留、删除回收、耗尽 409、绑定分配 | 已实现；并发启用与端口复用集成测试通过 |
| `REQ-PRX-003` | `server/internal/proxyimport`、`server/internal/httpapi/proxy_import.go` | 三种格式、部分成功、重复身份、限额、脱敏 | 已实现；解析与 API 测试通过 |
| `REQ-PRX-004` | `server/internal/store/proxy_subscription.go`、`server/internal/httpapi/proxy_subscription.go`、`server/internal/schedule` | URL 加密/脱敏、唯一指纹、只读频率投影、绑定删除 409、手动刷新冲突 | 已实现；API 与 cron 测试通过 |
| `REQ-PRX-005` | `server/internal/proxysub/proxysub.go`、`server/internal/proxyimport` | Raw/Base64/Clash、重定向/私网策略、2 MiB、10s、零节点失败 | 已实现；fixture 与抓取策略测试通过 |
| `REQ-PRX-006` | `server/internal/store/proxy_subscription_refresh.go`、`server/internal/store/egress.go` | 新增/轮换/缺失/重现、事务回滚、绑定保留、无直连 | 已实现；刷新编排与 store 集成测试通过 |
| `REQ-PRX-007` | `server/internal/xray/profile.go`、`server/internal/httpapi/egress.go`、`server/internal/proxyimport` | XHTTP/XMUX schema、REALITY 装载、flow 拒绝、SMux 忽略 | 已实现；Xray 构造与解析测试通过 |
| `REQ-PRX-008` | `server/internal/schedule`、`server/internal/proxysub/proxysub.go`、`server/internal/store/scheduled_task.go`、`server/internal/httpapi/scheduled_task.go`、`server/cmd/api/main.go` | 五段 UTC cron、预设/兼容映射、到期领取、租约、退避、停用/删除、`next_run_at` 清空、任务 PATCH、聚合执行记录、30 天清理、关停 | 已实现；cron、调度器编排、任务 API 测试通过 |
| `REQ-PRX-009` | `web/src/pages/system/proxy`、`web/src/pages/system/tasks`、`web/src/features/proxy/*`、`web/src/features/tasks/*`、`web/src/features/schedule/*`、`web/src/app/{router,system-nav,route-paths}.ts*` | 路由/导航、订阅与手工出站代理独立编辑页、任务列表、执行记录、频率编辑、导入预览、只读字段、上游绑定 | 已实现；Vitest 与路由测试通过 |
| `REQ-PRX-010` | `server/internal/metrics`、`server/internal/store`（审计）、日志 | 脱敏扫描、稳定错误码分类、指标有界、审计计数 | 已实现；指标测试通过 |

- Verification commands:
  - `cd server && go vet ./... && TEST_DATABASE_URL=... go test -p=1 ./... && go build ./...`：通过（PostgreSQL 19.0，在 Agent VM 中运行；共享数据库下串行执行包测试，避免其他包的全局路由夹具竞争）。
  - `cd web && bun run typecheck && bun run lint && bun run test && bun run build && bun run build:demo`：通过。
  - `python3 ops/scripts/check.py`：通过。
  - `cd core && cargo fmt --check && cargo clippy -- -D warnings && cargo test`：本变更未改 Rust core；未重复执行。

## Coverage / rollout summary

- 复用现有 `egress_proxies`、上游绑定、Xray 对账、core SOCKS5 快照和用量归属；不新增 core 字段，不改变“代理不可用时失败、不回退直连”的合同。
- 端口从“创建即分配”改为“首次启用或绑定时分配”；现有档案迁移保留原端口，从未启用或绑定过的库存不占端口。
- 计划任务使用 PostgreSQL 持久化唯一的全局定义/聚合执行记录和租约，首个版本只注册 `proxy.subscription.refresh`；一次执行刷新全部启用订阅；计划触发使用进程内五段 UTC cron 解析器，不引入外部 cron、消息队列或独立 worker 服务。
- XP 的三种格式由控制面统一解析；XHTTP/XMUX 进入档案传输字段；Clash 的 `smux` 只解析并忽略，因为它是 Mihomo 客户端策略。
- 刷新指标使用固定标签集（结果、触发方式、变化类型、错误分类）；订阅 URL、节点凭据、服务器和显示名都不进入标签、日志或审计。

## Remaining Gaps

- 尚未用真实 XP 订阅、真实 Xray 装载和 Compose 全栈执行端到端验证；fixture 与单元/集成测试不能证明线上 XP 节点可用。
- 外部 TLS 反向代理、Xray overlay 和核心容器不在本仓库测试环境中；网络门禁与对账的真实 Docker 行为仍由部署环境验证。
- 抓取在自定义 `DialContext` 中解析、校验并直连已校验的 IP，不再有默认 Transport 重新解析；应用层不存在独立的第二次解析窗口，基础设施层出站策略仅作为纵深防御保留。
