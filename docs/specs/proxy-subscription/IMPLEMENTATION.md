# 代理订阅、批量导入与计划刷新实现状态

> 当前有效规范以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 相关事实。

## Current Status

- Implementation: 契约已冻结，代码尚未实现。当前仓库仍只有手工创建的单条出站代理档案、Upstreams 页内的档案区域和 `XRAY_RECONCILE_INTERVAL_SECONDS` 定时对账；没有代理订阅、批量导入、计划任务表或 `系统 -> 代理` 页面。
- Lifecycle: active（设计阶段）
- Feature switch: 无单独开关。页面入口必须始终存在；Xray overlay 未部署时仍可管理库存，但启用档案会被现有网络门禁拒绝。

## Implementation Coverage

| Requirement | Planned implementation | Tests | Status |
| --- | --- | --- | --- |
| `REQ-PRX-001` | `server/migrations/*_proxy_subscriptions.sql`、`server/internal/store/egress.go`、`server/internal/httpapi/egress.go` | 来源字段、`node_key` 回填与唯一索引、订阅节点只读、删除/绑定约束、`missing` 禁止启用 | 未实现 |
| `REQ-PRX-002` | `server/internal/store/egress.go`、`server/internal/xray/reconcile.go` | 并发分配、停用保留、删除回收、耗尽 409、绑定分配 | 未实现 |
| `REQ-PRX-003` | `server/internal/proxyimport`（解析与规范化）、`server/internal/httpapi/proxy_import.go` | 三种格式、部分成功、重复身份、限额、脱敏 | 未实现 |
| `REQ-PRX-004` | `server/internal/store/proxy_subscription.go`、`server/internal/httpapi/proxy_subscription.go` | URL 加密/脱敏、唯一指纹、间隔校验、绑定删除 409、手动刷新冲突 | 未实现 |
| `REQ-PRX-005` | `server/internal/proxyimport`、`server/internal/httpx`（受控抓取） | Raw/Base64/Clash、重定向/私网策略、2 MiB、10s、零节点失败 | 未实现 |
| `REQ-PRX-006` | `server/internal/store/proxy_subscription.go`、`server/internal/store/egress.go` | 新增/轮换/缺失/重现、事务回滚、绑定保留、无直连 | 未实现 |
| `REQ-PRX-007` | `server/internal/xray/profile.go`、`server/internal/httpapi/egress.go` | XHTTP/XMUX schema、REALITY 装载、flow 拒绝、SMux 忽略 | 未实现 |
| `REQ-PRX-008` | `server/internal/scheduler`、`server/internal/store/scheduled_task.go`、`server/cmd/api/main.go` | 到期领取、租约、退避、抖动、停用/删除、`next_run_at` 清空、运行记录接口、30 天清理、关停 | 未实现 |
| `REQ-PRX-009` | `web/src/pages/system/proxy`、`web/src/features/proxy/*`、`web/src/app/{router,system-nav,route-paths}.ts*`、`web/src/features/upstreams/page.tsx` | 路由/导航、订阅抽屉、导入预览、只读字段、运行历史展开、上游绑定 | 未实现 |
| `REQ-PRX-010` | `server/internal/metrics`、`server/internal/store`（审计）、日志 | 脱敏扫描、稳定错误码分类、指标有界、审计计数 | 未实现 |

- Verification commands（实现后必须全部覆盖）:
  - `cd server && go vet ./... && go test ./...`
  - `cd server && TEST_DATABASE_URL='postgres://tokenne:tokenne@127.0.0.1:5432/tokenne?sslmode=disable' go test ./...`
  - `cd core && cargo fmt --check && cargo clippy -- -D warnings && cargo test`
  - `cd web && bun install --frozen-lockfile && bun run typecheck && bun run lint && bun run test && bun run build && bun run build:demo`
  - `python3 ops/scripts/check.py`

## Coverage / rollout summary

- 设计复用现有 `egress_proxies`、上游绑定、Xray 对账、core SOCKS5 快照和用量归属；不新增 core 字段，不改变“代理不可用时失败、不回退直连”的合同。
- 端口从“创建即分配”改为“首次启用或绑定时分配”；现有档案迁移保留原端口，从未启用或绑定过的库存不占端口。
- 计划任务使用 PostgreSQL 持久化定义/运行记录和租约，首个版本只注册 `proxy.subscription.refresh`；不引入外部 cron、消息队列或独立 worker 服务。
- XP 的三种格式由控制面统一解析；XHTTP/XMUX 进入档案传输字段；Clash 的 `smux` 只解析并忽略，因为它是 Mihomo 客户端策略。

## Remaining Gaps

- 数据库迁移、API、调度器、解析器、Xray XHTTP 构造和 Web 页面均未实现。
- OpenAPI 尚未加入新端点和 `source`/可空 `inbound_port` 的 schema；`inbound_port` 可空是破坏性变更，实现时必须同步 `openapi.yaml` 并提升主版本。
- Web demo 的 mock API、场景与视觉证据尚未加入。
- 真实 XP 订阅抓取、Xray 装载和 Compose 端到端验证尚未执行；fixture 通过不能证明线上 XP 节点可用。
- 现有 egress 集成测试与端口分配测试需要在实现时改写；不能在未迁移前删除。
