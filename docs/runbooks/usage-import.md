# 历史用量导入 Runbook

本 Runbook 描述从 `codex-vibe-monitor` 的 SQLite 数据导入 token-ne `usage_events` 的操作顺序，以及三个已经踩过的坑。

## 数据源与覆盖边界

`codex-vibe-monitor` 的调用事实分布在三处，覆盖范围不同：

| 来源 | 位置 | 覆盖 | 每行含义 |
| --- | --- | --- | --- |
| 逐条表 | 主库 `codex_invocations` | 最近 `INVOCATION_MAX_DAYS`（生产为 5 天） | 一次调用 |
| 小时汇总 | 主库 `invocation_rollup_hourly` | 全期 | 一小时 × 一个来源 |
| 归档分片 | `archives/codex_invocations/<年>/<月>/<日>/part-*.sqlite.gz` | 归档策略覆盖的月份 | 一次调用 |

只导逐条表会漏掉绝大部分历史；只导 rollup 会失去模型维度。要全期且保留模型，必须同时导入归档分片。

## 三种导入模式

```bash
# 逐条表（默认），主库最近几天
api import usage --format codex-monitor --path /path/codex_vibe_monitor.db

# 小时汇总，全期但只有总量级指标
api import usage --format codex-monitor --table rollup --path /path/codex_vibe_monitor.db

# 归档分片目录，全期且保留模型与状态
api import usage --format codex-monitor --table archives --path /path/archives/codex_invocations
```

先 `--dry-run` 看 `read/would_insert/rejected`，再实际导入。

## 三种来源可以叠加

同一个调用可能同时出现在主库、月分片和日分片里。这是正常现象，不需要手工去重：`event_id` 由来源名与 `invoke_id + occurred_at` 派生，三处取值相同，因此 `on conflict (event_id) do nothing` 会自动折叠。重跑只会把已有行计为 `duplicates`。

## 坑一：占位前端

`server/internal/web/dist/index.html` 入库的是一张占位页，只为让 `go:embed dist/*` 在新克隆上编译通过。直接用 `go build` 得到的二进制会在每个页面返回"管理界面正在准备中"，而健康检查仍通过。

构建顺序：

```bash
make web-dist        # 构建前端并替换 server/internal/web/dist
make server-build    # 带占位检查，占位未替换时直接失败
```

`make server-build` 依赖 `check-placeholder`，会在 `index.html` 仍含占位文案时退出非零。

## 坑二：PUBLIC_ORIGIN 必须等于浏览器地址

写请求（登录、所有非 GET）会经过 `auth.ValidateOrigin`，它比较 scheme、hostname 与端口三者，且上传的 `Origin` 头必须与 `PUBLIC_ORIGIN` 完全一致。通过隧道或反代把服务暴露在另一个端口时，如果不改 `PUBLIC_ORIGIN`，登录会返回 403 `same-origin request required`，看起来像密码错误。

演示或预览时，`PUBLIC_ORIGIN` 要写成浏览器地址栏里的那个 origin，不是服务实际监听的地址。

## 坑三：Token 口径

两种来源的 token 列口径不同，混淆会让金额与 token 翻倍：

| 来源 | `input_tokens` | `output_tokens` |
| --- | --- | --- |
| 逐条表 | **包含**缓存读 | **包含**推理 |
| rollup 新桶（2026-05 起） | **包含**缓存读 | **包含**推理 |
| rollup 旧桶（2026-05 前） | 列为 0，不可用 | 列为 0，不可用 |

`usage_events` 存的是**互斥**维度：`text_input_tokens + cached_input_tokens + … = input_tokens`。导入时必须相减而不是相加。

rollup 旧桶只记录了 `total_tokens` 与 `cache_input_tokens`，无法还原输入/输出拆分，导入时这些维度留空，不补零也不推导。

## 一行不等于一次请求

逐条来源一行是一次调用，rollup 一行是整小时的聚合。`usage_events` 因此有 `request_count`、`success_count`、`failure_count` 三列，聚合用 `sum(...)` 而不是 `count(*)`。漏掉这一步会把上万个桶当成上万次请求，成功率也会算错。

## 容量

- 全量归档约 2.9 GB 压缩、16 万个分片，导入后数据库数十 GB 量级。
- 解压需要临时磁盘；逐分片解压会在高峰占用与分片等量的空间。
- 目标库所在磁盘可用空间应显著大于归档压缩体积。

## 校验

导入后核对不变量，三者都应为 0：

```sql
select
  count(*) filter (where input_tokens is not null
                     and text_input_tokens + cached_input_tokens <> input_tokens) as input_bad,
  count(*) filter (where output_tokens is not null
                     and text_output_tokens + reasoning_tokens <> output_tokens) as output_bad,
  count(*) filter (where text_input_tokens < 0 or text_output_tokens < 0) as negatives
from usage_events;
```

`total_tokens` 取源列原值；源本身存在少量 `total <> input + output` 的桶，导入不修正它们，也不因此拒绝。
