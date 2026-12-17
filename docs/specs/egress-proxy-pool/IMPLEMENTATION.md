# 上游出站代理池：实现覆盖

## 状态

已实现。迁移、控制面、快照能力门禁、core 选路与冷却、Web 表单、OpenAPI 与文档均已落地；真实 XP/Xray/Compose 端到端验证待部署环境。

## 落地位置

| 位置 | 结果 |
|---|---|
| `server/migrations/00058_egress_proxy_pool.sql` | 新建 `upstream_egress_proxies(upstream_id, proxy_id)`，backfill 后删除 `upstreams.egress_proxy_id`，并新增 `upstreams.egress_selection`（`sticky`/`lru`/`load_balance`，默认 `sticky`） |
| `server/internal/store/{types,resources,catalog,egress,live}.go` | 池成员按连接表读写；端口预留按成员集合；删除与归档按成员检查引用；退役把受影响上游写入审计 |
| `server/internal/httpapi/{upstreams,catalog,egress}.go` | 写入校验成员 UUID、去重与策略枚举；响应恒带非空数组与显式策略；控制面自身出站取池内第一个可用成员，并把实际成员写入 `/test` 响应、目录同步日志与模型列表响应 |
| `server/internal/cores/{snapshot,snapshot_build,snapshot_validation,protocol}.go` | 双形状与 `egress_proxy_pool` 能力门禁；空池上游不携带策略且校验拒绝空池携带 `egress_selection`；退役成员从池中摘除、整池退役才整条省略；多成员池对非池 core 整条省略，单成员池降级为单值形状 |
| `core/src/config/{types,validate}.rs` | `egress_proxy_pool` 在 `/meta` 声明；`egress_proxy_ids`、`egress_selection`；双形状互斥、成员去重、悬空引用与「无池能力、空池或单值形状不得携带策略」校验 |
| `core/src/proxy/egress.rs`、`core/src/proxy/egress/pool.rs` | 池成员解析、`sticky`/`lru`/`load_balance` 选路、代理侧失败计数与 60 秒起、300 秒封顶的冷却；冷却只由计时结束，`used`/`sticky`/`balanced`/`strikes` 均按最久未用受 `MAX_SCOPES` 限制 |
| `core/src/proxy/retry/{prepare,setup}.rs`、`core/src/server.rs` | 每次请求按策略选一个成员并在 `Session` 里钉住，原地重试沿用同一成员，只有该成员被冷却/禁用或换候选时才重新选路；选路晚于本地 body 校验（本地失败的请求不移动 LRU 与亲和绑定）；池内无可用成员时跳过该候选，全部耗尽才 503；整池冷却走同一转发路径，路由快照记录 `proxy_cooling` |
| `web/src/features/upstreams/*`、`web/src/features/live/*`、`web/src/demo/mock/*` | 池成员多选、策略选择器、列与实时卡片展示、demo 运行时数据 |

## 文档同步

`docs/prd.md`、`docs/protocol.md`、`docs/schemas/config.schema.json`、`openapi.yaml`、`docs/architecture.md`、`docs/api.md`、`docs/upstream-http.md`、`DESIGN.md`、`GLOSSARY.md` 与 `docs/specs/egress-proxy/SPEC.md` 已改为池语义。

## 验证命令

- `docs/schemas/config.schema.json`：`jq -e . docs/schemas/config.schema.json`
- `openapi.yaml`：`bunx --bun @redocly/cli@latest lint openapi.yaml`
- `cd core && cargo fmt --check && cargo clippy -- -D warnings -D clippy::too_many_lines -D clippy::cognitive_complexity -D clippy::too_many_arguments && cargo test`
- `cd server && test -z "$(gofmt -l .)" && go vet ./... && golangci-lint run ./... && go test ./...`
- `cd web && bun run typecheck && bun run lint && bun run test && bun run build && bun run build:demo`
