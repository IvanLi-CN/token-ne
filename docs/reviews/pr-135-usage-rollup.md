# PR #135 代码审查：网关用量小时汇总

> 分支 `th/usage-rollup`，rebase 到 `main`（`231f0f44`）后 HEAD `b96cdc1a`。
> 验证环境：agent-vm 上 `postgres:19.0-alpine` + Go 1.27.4，与 CI 相同的 `TEST_DATABASE_URL`。

## 结论

实现方向正确，分层清晰（迁移 / store / retention / httpapi / web），文档与 SPEC 同步度高。阻断合并的问题只有一个，已在本分支修复；其余为可合并后跟进的问题，另有一处测试隔离与一处语义缺口需要决策。

## 阻断项（已修复）

### B1 迁移版本号与 `main` 冲突，导致全部 server 集成测试失败

- 现象：rebase 到 `main` 后，`00053_usage_rollup_hourly.sql` 与 `main` 的 `00053_upstream_model_multi_binding.sql` 同号。goose 在 migrate 阶段直接报 `found duplicate migration version 53`，`internal/store`、`internal/cores`、`internal/httpapi` 等所有依赖真实库的包一律失败。
- 根因：PR 最后一个提交 “renumber rollup migrations after main sync” 的重编号发生在 `main` 合入 `00053` 之前，之后 `main` 前进，重编号失效。
- 修复：重编号为 `00055/00056/00057`（`main` 当前最大为 `00053`），同步更新 `IMPLEMENTATION.md`。
- 证据：修复前 `go test ./internal/store/` 全线 duplicate version；修复后干净库 `go test -p 1 ./...` 26 个包全绿。

## 建议合并前处理

### S1 `avg_attempts` 在汇总模式下被写死为 `null`

`UsageOverviewRollup` 用常量 `null::float8` 填充 `avg(attempt_count)`，因为 `usage_rollup_hourly` 没有 attempts 列。总览与统计页都传 `include_rollup=1`，所以只要窗口早于保留期，实时 KPI “平均尝试”与基线对比都显示为空/基线未知，即使数据完全可得。

- 最小修法：汇总表增加 `attempts bigint`（`coalesce(sum(attempt_count),0)`），读取侧用 `avg` 改为 `sum(attempts)/sum(requests)`；窗口内无汇总行时回退到原始样本均值。
- 若不修，需在 SPEC 与前端明确“汇总区间不提供平均尝试”，避免静默丢指标。

## 可合并后跟进

### F1 汇总集成测试依赖共享 `usage_rollup_progress` 单行

`TestRollupUsageKeepsReasoningEffortAndExcludesImportedRowsIntegration` 断言 `ClearRollupResume` 后 `CoveredThrough == hour+1h`，但 `usage_rollup_progress` 是单行全局状态（`id boolean primary key`），且 `ClearRollupResume` 用 `greatest()` 单调推进。同一库重复运行会残留更大的 `covered_through`，第二个 `hour`（随机 744–10744 小时前）更旧，断言必失败。

- 证据：同一测试连跑两次，第一次通过、第二次失败；清空该表后单跑通过。
- 修法：测试开始前 `truncate usage_rollup_progress` 并重新插入种子行，或让 `covered_through` 可取更小值。CI 每次新库所以不暴露，但本地/共享库会。

### F2 新增 overview 测试依赖未来时间戳

`TestUsageOverviewUsesRollupCountsAndImportedLatencyIntegration`（既有文件，PR 修改）把事件放到 `now+2h`，而 rollup 路径的 cutoff 在方法内用实时 `time.Now()` 计算——`UsageRange` 不携带参考时刻。一旦窗口落入 `now-30d` 以内，`UsageOverviewRollup` 会走合并路径，行为将随运行时刻漂移。当前测试只调用 `UsageOverview`（非 rollup）所以不会触发，但这是设计可测性缺口。

- 修法：让 `UsageRange` 携带 `Now`（零值回退 `time.Now()`），所有 cutoff 与直方图查询统一使用它；测试即可确定性覆盖合并路径。

### F3 迟到事件标记为每事件一次写

`markRollupDirty` 对每批插入的每个不同小时各执行一条 `insert ... on conflict do nothing`，正常稳态下每个请求都会命中“当前小时”，等于把热点行写放大到每条 ingest 事务。可改为单条 `unnest($1::timestamptz[])` 批量插入，或按小时聚合后一次性写入。

### F4 `rollupBeforePrune` 首次回填与游标语义

首次运行（`ResumeFrom == nil && (CoveredThrough == nil || CoveredThrough < cutoff)`）会把 `from` 设为 cutoff 并回填整个保留窗口；这在 30 天数据上是一次 30 个 24h 分块的同步回填，全在 retention 任务的租约内完成。`Lease` 时长若小于回填耗时，`renewLease` 只在分块之间调用，仍可能丢租约后继续写。建议在分块间显式 renew，或把首轮回填拆到独立命令并让 retention 只做最近两小时。

## 已验证项

- 干净库 `go test -p 1 ./...`：26 包全绿（含 migrations 14s、store 7.8s、httpapi 13s）。
- `golangci-lint run ./...`（v2.15.0）：0 issues。
- `gofmt -l`：无输出；`go vet ./...` 通过。
- Web：`bun run typecheck` 通过，`bunx vitest run` 85 文件 / 635 用例全绿；`bun run lint` 18 条警告均为既有文件，不涉本 PR。

## 已排除的假阳性

初次在非全新库上跑全量时 `cores` 与 `httpapi` 出现 7 个失败（`decrypt core upstream credential`、`missing legacy Compose core`、`upstream_multi_binding` 声明缺失）。用 `origin/main` 的 `internal/cores` 与同一份其它代码在相同库上复跑，失败完全一致；干净 schema 上全绿。判定为共享测试库残留污染，与本 PR 无关。
