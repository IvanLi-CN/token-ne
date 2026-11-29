# 用量统计与历史数据迁移实现状态

> 当前有效规范以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 事实。

## Current Status

- Implementation: 尚未实现。规格、ADR 0019、术语表与 `PLAN.md` 已落盘。
- Lifecycle: active
- Feature switch: 无。

## Implementation Coverage

| Requirement | Implementation | Tests |
| --- | --- | --- |
| `REQ-STAT-001` | 待实现：`server/migrations/` 新增迁移，为 `usage_events` 加 `text_input_tokens`、`text_output_tokens` | — |
| `REQ-STAT-002` | 待实现：`server/internal/cost/cost.go` 改收显式文本输入与输出 | — |
| `REQ-STAT-003` | 待实现：删除 `server/internal/store/usage_ingest.go` 的 `tokenUsage()` 修补路径；归一化归 `core/src/proxy/commit.rs` | — |
| `REQ-STAT-004` | 待实现：同一迁移内回填历史行，负数或输入为空时留空并输出计数 | — |
| `REQ-STAT-005` | 已决定：不加约束，见 ADR 0019 | — |
| `REQ-STAT-006` | 待实现：`server/cmd/api` 的 `import usage` 子命令；分片参数见 `PLAN.md` §6，每片独立事务、按源 `id` 游标串行推进；复用 `usageInsert` 的 `jsonb_to_recordset` 路径；`usage_import_batches` 每次导入一行台账 | — |
| `REQ-STAT-007` | 待实现：按 `Asia/Shanghai` 解析 `occurred_at` | — |
| `REQ-STAT-008` | 待实现：成本原值写入，不重算、不补齐 | — |
| `REQ-STAT-009` | 待实现：缺失维度写空值 | — |
| `REQ-STAT-010` | 待实现：`PruneUsage` 只作用于网关来源 | — |
| `REQ-STAT-011` | 待实现：三个聚合端点扩展 token 维度与成本覆盖计数 | — |
| `REQ-STAT-012` | 待实现：`/stats` 路由与主导航项 | — |
| `REQ-STAT-013` | 待实现：五个面板 | — |
| `REQ-STAT-014` | 待实现：空态与环比占位符 | — |
| `REQ-STAT-015` | 待实现：三处口径一致性测试 | — |

## Verification Commands

- `cd server && go vet ./... && go test ./...`
- `cd core && cargo fmt --check && cargo clippy -- -D warnings && cargo test`
- `cd web && bun run typecheck && bun run lint && bun run test && bun run build`
- `bunx --bun @redocly/cli@latest lint openapi.yaml`

数据库往返与回填行为只能由 CI 的 `server` job 验证（`postgres:19.0-alpine` service + `TEST_DATABASE_URL`）；本机不启动数据库服务端，相关集成测试本地为 skip。

## Migration Facts

来源是外部部署的用量监控系统，其调用事实表 `codex_invocations`。规模与时间跨度随部署而异，实施前须在目标环境实测，不在此文档固化。

来源表与目标表的字段映射（不含具体数值）：

| 目标列 | 取值 |
| --- | --- |
| `source` | `codex-monitor-<源 source>` |
| `external_id` | `<invoke_id>\|<occurred_at>` |
| `requested_model` | `model` |
| `text_input_tokens` | `input_tokens`（源语义即未缓存） |
| `cached_input_tokens` | `cache_input_tokens` |
| `text_output_tokens` | `output_tokens` |
| `reasoning_tokens` | `reasoning_tokens` |
| `input_tokens` | `text_input + cached + cache_write` |
| `output_tokens` | `text_output + reasoning` |
| `total_tokens` | `input + output` |
| `cost_usd` | `cost`，空值保留 |
| `duration_ms` | `t_total_ms` 四舍五入 |
| `upstream_ttfb_ms` | `t_upstream_ttfb_ms` 四舍五入 |
| `ttft_ms` | 空（源只记录上游侧首字节） |
| `outcome` | `success` / `upstream_error` / `local_error` / `aborted` |
| `core_version`、`core_instance`、`endpoint`、`stream`、`egress_mode`、`egress_proxy_id`、`error_class` | 空 |

不迁移：`payload`、`raw_response`、7 个分段延迟、`failure_class`、`failure_kind`、`is_actionable`、`cost_estimated`、`price_version`、全部 rollup 表、`stats_source_*`、`codex_quota_snapshots`、账号池与代理相关表。

需要保留的源数据语义（实施时必须处理，但不在文档记录具体分布）：

- 源 `input_tokens` 不含缓存，目标 `input_tokens` 含缓存。
- 源的 `output_tokens` 不含推理，目标 `output_tokens` 含推理。
- 部分记录缺少 token、成本或状态，必须按「未知」处理，不得补零。
- 部分记录的 `invoke_id` 为空，幂等键必须包含时间戳。

## Rollout Facts

- 迁移新增列可空；控制面先部署不破坏现有行为，旧 core 不上报新维度时新列为空，成本按存储维度计算。
- 不加行内一致性约束，见 ADR 0019。

## Remaining Gaps

- 真实 PostgreSQL 上的迁移与回填尚未验证。
- 迁移后数据存在日期空洞；具体规模随源部署而异，实施前实测。
- 无约束兜底，需要一条常规审计查询发现内部不一致行。
- 延迟字段命名问题另立 issue #52。
