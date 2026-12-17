# 上游出站代理池：实现覆盖

## 状态

已实现。迁移、控制面、快照能力门禁、core 选路与冷却、Web 表单、OpenAPI 与文档均已落地；真实 XP/Xray/Compose 端到端验证待部署环境。

## 落地位置

| 位置 | 结果 |
|---|---|
| `server/migrations/00058_egress_proxy_pool.sql` | 新建 `upstream_egress_proxies(upstream_id, proxy_id)`，backfill 后删除 `upstreams.egress_proxy_id`，并新增 `upstreams.egress_selection`（`sticky`/`lru`/`load_balance`，默认 `sticky`） |
| `server/internal/store/{types,resources,catalog,egress,live}.go` | 池成员按连接表读写；端口预留按成员集合；删除与归档按成员检查引用 |
| `server/internal/httpapi/{upstreams,catalog,egress}.go` | 写入校验成员 UUID、去重与策略枚举；响应恒带非空数组与显式策略；控制面自身出站取池内第一个可用成员 |
| `server/internal/cores/{snapshot,snapshot_build,snapshot_validation,protocol}.go` | 双形状与 `egress_proxy_pool` 能力门禁；多成员池整条省略，单成员池降级为单值形状 |
| `core/src/config/{types,validate}.rs` | `egress_proxy_ids`、`egress_selection`、`egress_proxy_pool` 能力；双形状互斥、成员去重与悬空引用校验 |
| `core/src/proxy/egress.rs`、`core/src/proxy/egress/pool.rs` | 池成员解析、`sticky`/`lru`/`load_balance` 选路、代理侧失败计数与 60 秒起、300 秒封顶的冷却 |
| `core/src/proxy/retry/{prepare,setup}.rs`、`core/src/server.rs` | 每次尝试重新选成员；池整体不可用时 503 且不回退直连，路由快照记录 `proxy_cooling` |
| `web/src/features/upstreams/*`、`web/src/features/live/*`、`web/src/demo/mock/*` | 池成员多选、策略选择器、列与实时卡片展示、demo 运行时数据 |

## 文档同步

`docs/prd.md`、`docs/protocol.md`、`docs/schemas/config.schema.json`、`openapi.yaml`、`docs/architecture.md`、`docs/api.md`、`docs/upstream-http.md`、`DESIGN.md`、`GLOSSARY.md` 与 `docs/specs/egress-proxy/SPEC.md` 已改为池语义。

## 验证命令

- `docs/schemas/config.schema.json`：`jq -e . docs/schemas/config.schema.json`
- `openapi.yaml`：`bunx --bun @redocly/cli@latest lint openapi.yaml`
- `cd core && cargo fmt --check && cargo clippy -- -D warnings -D clippy::too_many_lines -D clippy::cognitive_complexity -D clippy::too_many_arguments && cargo test`
- `cd server && test -z "$(gofmt -l .)" && go vet ./... && golangci-lint run ./... && go test ./...`
- `cd web && bun run typecheck && bun run lint && bun run test && bun run build && bun run build:demo`
