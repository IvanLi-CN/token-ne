# 上游出站代理池：实现覆盖

## 状态

未开始。需求契约已落，代码与迁移均未改动。

## 需要改动的代码路径

| 位置 | 现状 | 目标 |
|---|---|---|
| `server/migrations/` 新迁移 | `upstreams.egress_proxy_id` 单个可空外键 | 新建 `upstream_egress_proxies(upstream_id, proxy_id, used_at)`，backfill 后删列 |
| `server/internal/store/types.go` | `Upstream.EgressProxyID *string` | 池成员切片与 `EgressSelection` |
| `server/internal/store/resources.go` | 单列读写与单个 `ensureEgressPortTx` | 连接表读写与 N 成员端口预留 |
| `server/internal/store/egress.go` | `PurgeEgressProxy`、`ReleaseEgressPort` 按单列检查 | 改为按连接表检查 |
| `server/internal/store/live.go` | 单个 `left join` | 按候选聚合池成员 |
| `server/internal/httpapi/upstreams.go` | `needsUpstreamPort` 比较单个 ID | 集合差 |
| `server/internal/httpapi/egress.go` | `upstreamTransport` 绑定单个 profile | 取池内第一个可用成员 |
| `server/internal/cores/snapshot.go` | 单值 `egress_proxy_id` | 双形状与 `egress_proxy_pool` 能力门禁 |
| `server/internal/cores/snapshot_validation.go` | 单值引用校验 | 数组引用校验与互斥 |
| `core/src/config/types.rs` | `Upstream.egress_proxy_id` | `egress_proxy_ids` 与 `egress_selection` |
| `core/src/proxy/egress.rs` | `binding()` 纯函数无策略 | 按策略与作用域选成员 |
| `core/src/proxy/retry/prepare.rs` | 每尝试取绑定 | 每尝试取选中成员 |
| `core/src/proxy/attempt.rs` | 每次新建 client | 沿用，代理侧失败可换成员 |

## 文档同步缺口

本次只同步了 `docs/prd.md`、`docs/protocol.md`、`docs/schemas/config.schema.json`、`openapi.yaml` 与 `docs/specs/egress-proxy/SPEC.md`。以下文件仍描述单代理绑定，需在实现阶段一并修订：

- `docs/architecture.md`（候选选路章节、出站代理 DDL、数据面出口描述、revision 触发条件）
- `docs/api.md`（`egress_proxy_id` 写入字段与回退直连的表述）
- `DESIGN.md`（上游编辑器的绑定选择器）
- `docs/upstream-http.md`（core 出站行为的 `egress_proxy_id` 单值描述与「未绑定则直连」表述）
- `web/src/demo/mock/fixtures.ts`（mock 上游与回收站字段仍为 `egress_proxy_id`/`egress_proxy_name`）

## 验证命令

- `docs/schemas/config.schema.json`：`jq -e . docs/schemas/config.schema.json`
- `openapi.yaml`：仓库既有 OpenAPI 校验工作流
- 实现阶段：`cd server && go test ./internal/cores/...`、`cd core && cargo test --test egress`
