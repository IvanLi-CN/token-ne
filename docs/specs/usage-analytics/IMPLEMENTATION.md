# 用量统计与历史数据迁移实现状态

> 当前有效规范以 `./SPEC.md` 为准；这里记录实现覆盖、交付进度与 rollout 事实。

## Current Status

- Implementation: 迁移、成本去减法、core 上报、历史导入与分析页均已落盘；真实数据库回填与导入结果待补。
- Lifecycle: active
- Feature switch: 无。

## Implementation Coverage

| Requirement | Implementation | Tests |
| --- | --- | --- |
| `REQ-STAT-001` | `server/migrations/00017_accounted_token_dimensions.sql` 加两列 | `store/usage_token_details_test.go` |
| `REQ-STAT-002` | `server/internal/cost/cost.go` 只读列、不再减法 | `cost/cost_test.go`、`cost/cost_tiers_test.go` |
| `REQ-STAT-003` | `tokenUsage()` 已删除；`core/src/proxy/commit.rs` 的 `text_part` 归一化并上报 | `cost/commit.rs` 的 `anthropic_counters_become_inclusive_input` 等 |
| `REQ-STAT-004` | `00017` 带回填与 `raise notice` 计数 | 真实数据库待验证 |
| `REQ-STAT-005` | 已决定：不加约束，见 ADR 0019 | — |
| `REQ-STAT-006` | `server/cmd/api/import_usage.go` + `main.go` 分派；`historyimport` 每片独立事务、按源 `id` 游标推进、台账每批一行 | `historyimport/import_test.go` |
| `REQ-STAT-007` | `ParseInLocation` 按 `Asia/Shanghai` 解析后转 UTC | `historyimport/import_test.go` |
| `REQ-STAT-008` | 成本原值写入 `cost_usd`，不重算 | `historyimport/import_test.go` |
| `REQ-STAT-009` | `sumNullable` 让未记录的维度保持为空 | `historyimport/import_test.go` |
| `REQ-STAT-010` | `PruneUsage` 只删 `source = 'gateway'` | 真实数据库待验证 |
| `REQ-STAT-011` | 聚合返回九个维度、成本覆盖、成败计数、p50 与样本数 | `httpapi/contract_test.go` |
| `REQ-STAT-012` | `web/src/pages/stats/`、`app/router.tsx`、`app/system-nav.ts` | `web` 构建与类型检查 |
| `REQ-STAT-013` | `web/src/features/stats/` 五个面板；`UsageBreakdown` 的 `model` 分组使用 `coalesce(resolved_model, requested_model)` | 无组件测试，靠既有测试与构建 |
| `REQ-STAT-014` | `EmptyRange` 与 `—` 占位符 | 无组件测试 |
| `REQ-STAT-015` | 口径统一在 `features/stats/derive.ts` | 无独立一致性测试 |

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
| `attempt_ttfb_ms` | `t_upstream_ttfb_ms` 四舍五入（终态尝试级） |
| `ttft_ms` | 空（源只有尝试级首字节，没有请求级首个语义增量观测） |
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
