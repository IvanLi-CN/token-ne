# 历史用量去重 Runbook

导入来源在 `usage_events` 里可能同时留下两种行：源侧已聚合的小时桶（`request_id = 'rollup:<epoch>'`，`request_count` 是整小时的请求数）和该桶的逐条来源行。读取路径对保留期分界之后的原始行按来源求和，于是这些小时被计两遍：小时数、Token 与请求数一起翻倍。

本 Runbook 用一次性、可回滚的三步把导入历史收敛到可长期读取的状态：先去重原始表，让每个小时只有一种形状；再从干净行构建导入来源的小时桶；读取面则以保留期分界统一取数——分界之前读汇总，分界及之后读原始行。

## 实测（2026-12-15，生产库）

| 来源 | 小时 | 双形状 | 只有桶 | 只有逐条 | 桶合计 Token |
| --- | --- | --- | --- | --- | --- |
| `codex-monitor-proxy` | 5,597 | 3,219 | 2,058 | 320 | 615.3 B |
| `codex-monitor-xy` | 795 | 0 | 795 | 0 | 5.9 B |
| `axonhub-export` | 246 | 0 | 0 | 246 | 0 |

双形状小时里桶占 432.3 B Token。按当前读取口径 `codex-monitor-proxy` 合计 1,094.8 B Token / 8,733,497 请求；每个小时只留一种形状后是 662.5 B / 5,306,691，即当前读数虚高 39.5 %。

两种形状是同一批请求：3,219 个双形状小时中 2,477 个小时的请求数完全相同，2,380 个小时的 Token 完全相同。另有 711 个小时桶声称更多请求，其中 21 个小时恰好是逐条行的 2 倍、7 个小时在 3 倍以上（最大 101 倍）——那是源侧把同一小时写了多遍，不是额外流量，因此不保留。

去重与构建完成后，在 `all`、`90d`、`30d` 三个窗口上逐来源比对「原始表全量」与「分界以下汇总 + 分界以上原始」，两侧请求数与 Token 完全相同，网关同样如此：读面切换没有丢小时，也没有把同一小时算两次。

## 取舍

保留逐条行，丢弃重叠小时的桶：

- 逐条行带 `requested_model`、`outcome`、状态码与输入/输出拆分；桶只有小时总量，且 2026-05 之前的旧桶连输入/输出都是 0。
- 桶在重叠小时只是同一批请求的另一种粒度，删掉不丢真实流量。代价是放弃桶在 711 个小时里多报的部分，属于源侧重复写入。

## 为什么不直接写 rollup

先做原始表去重，是因为 rollup 的正确性依赖它：从叠加的两种形状直接汇总会把同一小时算两遍。去重后从干净行汇总可以精确复现去重后的总量（实测 `codex-monitor-proxy` 662,452,049,508 Token / 5,306,691 请求，与 01-audit 的 `tokens_after` / `requests_after` 一致），所以 rollup 才是这些数据的长期归宿。

但只装进去、不改读取路径没有任何效果：`usageFactsSQL` 的原始支路对所有非 `gateway` 来源放行（`or source <> 'gateway'`），汇总支路又写死 `source = 'gateway'`，导入行永远从原始表读。要让它生效，必须同时把 cutoff 变成所有来源的统一边界，并让汇总覆盖 cutoff 以下的每个来源每一小时——漏掉一小时，该小时就从读数里消失。

因此分三步：先去重原始表，再从干净行生成导入来源的小时桶并核对「每个来源每小时：原始合计 == 汇总合计」，最后由读取路径按保留期分界取数。原始导入行在切换后继续保留，供请求级页面使用；是否按保留期裁剪是另一个决定。

顺序不能倒：读面发布后再补构建，分界以下的导入小时会先消失一段时间；先构建再发布，读面切换当天读数就已经对齐。

可用的样本也不缺：`codex-monitor-proxy` 的 3,772,103 行里有 3,760,446 行带 `duration_ms`、3,761,898 行带 `attempt_ttfb_ms`，`axonhub-export` 320,405 行里 171,709 行带 `duration_ms`，`codex-monitor-xy` 没有。延迟直方图按来源各自有无样本生成，不伪造空分布。

## 操作

SQL 位于 `ops/sql/usage-history-dedupe/`。以下命令从仓库根目录运行，SQL 走标准输入，导出文件落在宿主：

```bash
tn-psql() {
  docker exec -i token-ne-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -q'
}

# 1. 审计（只读）。记下 duplicate_hours / tokens_today / tokens_after。
tn-psql < ops/sql/usage-history-dedupe/01-audit.sql

# 2. 导出即将删除的行。文件留在宿主，校验通过前不要丢。
tn-psql < ops/sql/usage-history-dedupe/02-export.sql \
  > /srv/backups/usage-bucket-dedupe-$(date -u +%Y%m%dT%H%M%SZ).csv

# 3. 删除。事务内先打印 doomed_rows，再删。
tn-psql < ops/sql/usage-history-dedupe/03-delete.sql

# 4. 校验：hours_with_both_shapes 必须为 0，其余与上一步的 tokens_after 对齐。
tn-psql < ops/sql/usage-history-dedupe/04-verify.sql

# 5. 从干净行全量重建导入来源的小时桶。可重复执行。
tn-psql < ops/sql/usage-history-dedupe/05-build-import-rollups.sql

# 6. 验收入口一致性：imported_hours_without_bucket、imported_hour_mismatch、
#    imported_hours_with_both_shapes 必须为 0，source_totals 与去重后合计对齐。
tn-psql < ops/sql/usage-history-dedupe/06-verify-read-switch.sql
```

`02` 的导出必须在 `03` 之前完成，且 `03` 打印的 `doomed_rows` 要与导出行数一致（当前是 3,219）。`06` 的三项 failures 全为 0 之前不要发布带统一分界读面的版本。

## 回滚

导出的 CSV 是整行快照，列顺序与表定义一致：

```sql
copy usage_events from stdin with (format csv, header);
```

`event_id` 是主键，重复回灌无副作用；`(source, external_id)` 的唯一索引同样兜底。

## 后续约束

- 重新导入归档或小时桶后必须重跑本流程。验收线：`01` 的 `duplicate_hours` 为 0。
- 同一来源、同一小时不要同时导入两种形状。导入顺序与来源覆盖见 [usage-import.md](./usage-import.md)。
- 导入来源的小时桶由 `05` 维护，导入流程本身不写汇总：重新导入归档或补历史后必须重跑 `04`、`05`、`06`。分界以下缺桶等同于丢小时，`06` 的第一项就是为此设的。
