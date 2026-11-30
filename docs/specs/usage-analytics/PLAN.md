# 开发与验证方案

> 本文是执行方案，不是规范。需求契约见 `./SPEC.md`；实现状态见 `./IMPLEMENTATION.md`。
> 每一节标题后的括号标明它覆盖的 `REQ-STAT-*`，末尾有一张总表核对。

## 0. 前置事实（实测）

这些事实决定后续所有设计，先列出：

| 事实 | 影响 |
| --- | --- |
| `usage_events` **没有** `source`、`provider`、`external_id`、`import_batch_id` 列 | 来源维度、幂等、台账全部缺失，必须先加 |
| `usage_import_batches` 表**不存在** | 台账需新建 |
| `core_version`、`core_instance`、`endpoint`、`stream`、`outcome` 为 `NOT NULL` | 导入行没有这些值，必须放宽 |
| `usage_events` 现有 `input_tokens` 含缓存、`output_tokens` 含推理 | 与源口径相反，需转换 |
| 目标库无宿主端口映射，只在 `token_ne_data` 网络可达 | 导入必须在该网络内执行 |
| 数据库迁移由容器启动时 `goose` 自动应用 | 迁移随镜像发布生效 |
| 本机不得运行数据库服务端 | 数据库相关验证只能在 CI 或部署环境 |

## 1. 阶段划分与需求映射

| 阶段 | 内容 | 覆盖需求 |
| --- | --- | --- |
| P0 | Schema 基础：来源维度、幂等键、台账表、NOT NULL 放宽 | 001, 006, 010 |
| P1 | Token 维度列与回填 | 001, 004, 005 |
| P2 | 成本去减法 | 002, 003 |
| P3 | 聚合扩展 | 011 |
| P4 | 导入命令 | 006, 007, 008, 009, 010 |
| P5 | 分析页 | 012, 013, 014, 015 |
| P6 | 真实导入与对账 | 006, 007, 008, 010 |

P0 与 P1 可合并为一个迁移；分列是为了让需求映射清晰。

## 2. P0：Schema 基础（REQ-STAT-001、006、010）

### 迁移 `00016_usage_history_import.sql`

```sql
-- +goose Up
-- 一条用量事实的生产者。网关写 'gateway'，导入写来源名。
alter table usage_events
  add column source text not null default 'gateway',
  add column provider text,
  add column external_id text,
  add column import_batch_id uuid;

-- 来源内唯一，用于导入幂等；网关行 external_id 为空，不参与。
create unique index usage_events_source_external
  on usage_events (source, external_id)
  where external_id is not null;

-- 来源 + 时间：来源过滤与长跨度查询的入口。
create index usage_events_source_time
  on usage_events (source, occurred_at desc);

-- 导入行没有 core、endpoint、stream；这些是网关事实的属性，不是用量事实的属性。
alter table usage_events
  alter column core_version drop not null,
  alter column core_instance drop not null,
  alter column endpoint drop not null,
  alter column stream drop not null;

create table usage_import_batches (
  id uuid primary key,
  source text not null,
  origin text not null,
  format text not null,
  status text not null check (status in ('running', 'completed', 'failed')),
  read_count bigint not null default 0,
  inserted_count bigint not null default 0,
  duplicate_count bigint not null default 0,
  rejected_count bigint not null default 0,
  first_occurred_at timestamptz,
  last_occurred_at timestamptz,
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);

-- +goose Down
drop table if exists usage_import_batches;
alter table usage_events
  alter column core_version set not null,
  alter column core_instance set not null,
  alter column endpoint set not null,
  alter column stream set not null;
drop index if exists usage_events_source_time;
drop index if exists usage_events_source_external;
alter table usage_events
  drop column if exists import_batch_id,
  drop column if exists external_id,
  drop column if exists provider,
  drop column if exists source;
```

### Down 迁移的约束

Down 只在导入数据已清空时可用。若表里存在 `core_version is null` 的行，`set not null` 会失败——这是有意的：不允许在还有导入数据时回滚结构。

### 代码同步

| 文件 | 改动 |
| --- | --- |
| `server/internal/usage/event.go` | 网关事件强制 `source='gateway'`；`CoreVersion`/`CoreInstance`/`Endpoint`/`Stream` 改为可空 |
| `server/internal/store/usage_ingest.go` | 写入新列；网关路径显式填 `source='gateway'` |
| `server/internal/store/usage_query.go` | `UsageRange` 已有 `Source` 过滤，补 `source` 列引用 |
| `server/internal/store/history.go`（新增） | 导入写入与台账 |
| `server/internal/httpapi/usage_routes.go` | 新增 `GET /api/usage/sources` |
| `openapi.yaml` | 同步 |

### 验收

- CI 集成测试：网关行写入后 `source = 'gateway'`
- CI 集成测试：两行同 `(source, external_id)` 只保留一行
- CI 集成测试：`core_version` 为空的行可以插入
- `go vet` + `go test` 通过

## 3. P1：Token 维度与回填（REQ-STAT-001、004、005）

### 迁移 `00017_accounted_token_dimensions.sql`

```sql
-- +goose Up
alter table usage_events
  add column text_input_tokens bigint,
  add column text_output_tokens bigint;

update usage_events
   set text_input_tokens  = input_tokens - coalesce(cached_input_tokens,0)
                                       - coalesce(cache_write_tokens,0)
                                       - coalesce(audio_input_tokens,0),
       text_output_tokens = output_tokens - coalesce(reasoning_tokens,0)
                                        - coalesce(audio_output_tokens,0)
 where input_tokens is not null
   and output_tokens is not null
   and input_tokens - coalesce(cached_input_tokens,0)
                    - coalesce(cache_write_tokens,0)
                    - coalesce(audio_input_tokens,0) >= 0
   and output_tokens - coalesce(reasoning_tokens,0)
                     - coalesce(audio_output_tokens,0) >= 0;

do $$
declare n bigint;
begin
  select count(*) into n from usage_events
   where text_input_tokens is null or text_output_tokens is null;
  raise notice 'token dimension backfill left % rows empty', n;
end $$;

-- +goose Down
alter table usage_events
  drop column if exists text_output_tokens,
  drop column if exists text_input_tokens;
```

### 为什么不加 CHECK 约束（REQ-STAT-005）

不加。理由见 ADR 0019：宁可记录一条内部不一致的事实，也不让真实用量无法入库。成本正确性由 P2 保证，不依赖约束。

### 验收

- 集成测试：`cached + write > input` 的行回填后两列为空，迁移不报错
- 集成测试：正常行回填值等于手算结果
- 集成测试：迁移后仍能插入一行内部不一致的事实（不被拒绝）
- CI 日志包含 `token dimension backfill left N rows empty`

## 4. P2：成本去减法（REQ-STAT-002、003）

### 改动

| 文件 | 改动 |
| --- | --- |
| `server/internal/cost/cost.go` | `Usage` 增 `TextInput`、`TextOutput`；`Calculate` 直接使用，删除 `input - cached - write - audio` 与 `output - audio - reasoning` |
| `server/internal/store/usage_ingest.go` | 删除 `tokenUsage()` 的运行时修补；改传显式文本维度 |
| `server/internal/usage/event.go` | 增两字段；校验：非空时不得为负 |
| `core/src/proxy/commit.rs` | 归一化时同时算出文本维度并上报 |
| `core/src/proxy/usage.rs` | 事件结构增两字段 |
| `docs/schemas/usage-batch*.json` | 契约同步 |

### 归一化归属（REQ-STAT-003）

| provider 形态 | 文本输入 | 文本输出 |
| --- | --- | --- |
| OpenAI（`prompt_tokens` 含缓存） | `prompt_tokens − cached − cache_write − audio_in` | `completion_tokens − reasoning − audio_out` |
| Anthropic（`input_tokens` 不含缓存） | `input_tokens` 原值 | `output_tokens` 原值 |

减法只发生在 core 把 provider 原始计数换算成目标口径时。控制面只接受已完整的维度，不再二次推导。

### 验收

- 单元测试：`Calculate` 不再接受「总量减明细」的形态
- 单元测试：`TextInput=0`、`Cached=100` 时只按缓存价计费
- 单元测试：`TextInput` 为负时不可计价
- core 测试：两种 provider 形态各自产出正确文本维度
- 集成测试：控制面收到内部不一致的上报时不再改写数字

## 5. P3：聚合扩展（REQ-STAT-011）

### 改动

| 端点 | 新增 |
| --- | --- |
| `GET /api/overview` | 五个 token 维度、`cost_known_requests`、`cost_unknown_requests`、`success_requests`、`failure_requests`、`p50_latency_ms`、`latency_samples`、`p50_ttft_ms`、`ttft_samples` |
| `GET /api/usage/timeseries` | 五个 token 维度、成功/失败计数 |
| `GET /api/usage/breakdown` | 五个 token 维度、成本覆盖计数、`cost_per_million_tokens` |
| `GET /api/usage/sources` | 来源、请求数、首末时间 |

`cost_usd` 只累加已知成本；未知以计数给出，不折算为零。

### 验收

- 契约测试：三个端点返回新字段
- 集成测试：已知成本之和等于逐行累加；未知计数等于空成本行数
- 集成测试：`success_requests + failure_requests = requests`
- `redocly lint openapi.yaml` 通过

## 6. P4：导入命令（REQ-STAT-006、007、008、009、010）

### 命令形态

沿用现有二进制与子命令风格（`/app/api auth …`、`/app/api config …`）：

```
api import usage --format codex-monitor --path <sqlite> [--batch 5000] [--dry-run]
```

实现位置：`server/cmd/api/import_usage.go`，复用 `store` 的批量写入 SQL。

### 执行位置

目标库无宿主端口映射。两种可行方式：

| 方式 | 做法 |
| --- | --- |
| A | 在 101 上 `docker run` 一个临时容器，加入 `token_ne_data` 网络，挂载源库与镜像 |
| B | 在 101 的 `token-ne-api` 容器内 `exec` 执行（需源库可挂载进去） |

优先 A：不触碰正在服务的容器。

### 分片

| 参数 | 值 | 理由 |
| --- | --- | --- |
| 每片行数 | 5000 | 百万级行数下减少提交次数，单片事务仍短 |
| 事务 | 每片一个 | 失败只丢当前片 |
| 游标 | 源表 `id` 递增 | 稳定可续 |
| 并行 | 无 | 读 SQLite 单文件本身串行 |

### 幂等与台账

- `external_id = <invoke_id>|<occurred_at>`，唯一索引 `(source, external_id)`
- 写入 `on conflict do nothing`
- 台账每次执行一行；`read = inserted + duplicate + rejected` 必须成立

### 字段映射与拒绝处理

| 情况 | 处理 | 需求 |
| --- | --- | --- |
| 时间无法解析 | 计为拒绝并记录源 `id` | 006 |
| token 维度为负 | 计为拒绝并记录源 `id` | 006 |
| 成本为空 | 写入空值 | 008 |
| 估算成本 | 按原值写入，不重算 | 008 |
| 源缺失某维度 | 写空，不写零 | 009 |
| 模型为空 | 允许，`requested_model` 留空 | 009 |
| 时区 | 按来源声明的时区解析 | 007 |
| 导入行清理 | `PruneUsage` 只删 `source='gateway'` | 010 |

### 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 无拒绝 |
| 1 | 有拒绝 |
| 2 | 致命错误 |

### 验收

- CI 集成测试：导入小夹具，行数守恒、幂等成立
- CI 集成测试：连续执行两次，第二次写入为零
- CI 集成测试：时区解析正确（取已知时间戳比对）
- CI 集成测试：空成本行迁移后仍为空
- CI 集成测试：`PruneUsage` 后导入行仍在
- 部署环境 `--dry-run`：输出统计，不写库

## 7. P5：分析页（REQ-STAT-012、013、014、015）

### 改动

| 文件 | 改动 |
| --- | --- |
| `web/src/pages/stats/index.tsx` | 新增页面 |
| `web/src/features/stats/*` | 摘要、构成、排名、质量、来源五个面板 |
| `web/src/app/system-nav.ts` | 主导航插入「统计」 |
| `web/src/app/router.tsx`、`route-paths.ts` | 路由登记 |
| `web/src/features/overview/time-range.tsx` | 补 `近 90 天`、`近 1 年`、`全部历史` |
| `web/src/demo/mock/*` | 覆盖新字段，否则 fail-closed 报错 |

### 逐条对应

| 需求 | 实现 |
| --- | --- |
| 012 | `/stats` 路由、导航项、默认「全部历史」 |
| 013 | 五面板：区间摘要（含环比）、token 构成与缓存占比、模型排名与单位成本、成败计数、来源对比 |
| 014 | 空区间空态；环比基线无数据时显示 `—` |
| 015 | 三处口径一致性测试 |

### 验收

- `bun run typecheck && lint && test && build` 通过
- demo 构建可渲染 `/stats`，五面板有值
- 组件测试：空区间不渲染零值图形
- 组件测试：基线为空时环比显示 `—`

## 8. P6：真实导入与对账（REQ-STAT-006–010）

| 步 | 动作 | 验证 |
| --- | --- | --- |
| 1 | 部署环境 `--dry-run` | 统计与源一致 |
| 2 | 正式导入 | 台账 `status=completed`，退出码 0 |
| 3 | 抽样 100 行逐字段比对 | 无差异 |
| 4 | 总额对账 | token 与成本总额与源一致 |
| 5 | 打开 `/stats` | 面板显示导入数据 |

### 对账 SQL

```sql
-- 计数守恒
select source, read_count, inserted_count, duplicate_count, rejected_count,
       read_count = inserted_count + duplicate_count + rejected_count as balanced
  from usage_import_batches order by started_at desc;

-- 与目标表对齐
select source, count(*), sum(total_tokens), sum(cost_usd)
  from usage_events where source like 'codex-monitor-%' group by source;
```

## 9. 回滚

| 阶段 | 方式 |
| --- | --- |
| P0 | 先清空导入行，再 `goose down`（否则 `set not null` 失败） |
| P1 | `goose down` 删除两列 |
| P2 | 回滚代码 |
| P4 | `delete from usage_events where source like 'codex-monitor-%'` |
| P5 | 移除路由与导航 |

## 10. 风险

| 风险 | 处理 |
| --- | --- |
| 回填在生产表上执行 | 当前行数有限；若未来过大再改分批 |
| 导入与在线流量争抢 | 分片提交，单片事务短；必要时降低 `--batch` |
| 无 CHECK 约束导致内部不一致 | 提供审计查询（见下） |
| 幂等键依赖时间文本 | 导入时校验可解析，失败计为拒绝 |
| Down 迁移在导入数据存在时失败 | 有意的护栏，先清数据再回滚 |

审计查询：

```sql
select count(*) from usage_events
 where input_tokens is not null and text_input_tokens is not null
   and input_tokens <> text_input_tokens
                       + coalesce(cached_input_tokens,0)
                       + coalesce(cache_write_tokens,0)
                       + coalesce(audio_input_tokens,0);
```

## 11. 需求覆盖总表

| 需求 | 阶段 | 落点 |
| --- | --- | --- |
| REQ-STAT-001 | P0, P1 | 来源列、两 token 列、索引 |
| REQ-STAT-002 | P2 | `cost.Calculate` 去减法 |
| REQ-STAT-003 | P2 | 归一化归 core，删 `tokenUsage()` |
| REQ-STAT-004 | P1 | 迁移内回填 + 负数留空 + notice |
| REQ-STAT-005 | P1 | 不加 CHECK，ADR 0019 |
| REQ-STAT-006 | P0, P4, P6 | 幂等键、台账、分片、退出码 |
| REQ-STAT-007 | P4 | 按来源时区解析 |
| REQ-STAT-008 | P4 | 成本原值，不重算 |
| REQ-STAT-009 | P4 | 缺失维度写空 |
| REQ-STAT-010 | P0, P4 | `source` 列 + `PruneUsage` 限定 |
| REQ-STAT-011 | P3 | 三端点扩展 |
| REQ-STAT-012 | P5 | 路由、导航、默认全部历史 |
| REQ-STAT-013 | P5 | 五面板 |
| REQ-STAT-014 | P5 | 空态与环比占位 |
| REQ-STAT-015 | P5 | 口径一致性测试 |

全部 15 条均有对应实现点。

## 12. 交付顺序

1. P0 + P1 + P2 + P3 一个 PR（结构与契约同版本）
2. P4 一个 PR
3. P5 一个 PR
4. P6 在部署环境执行，结果写入 `IMPLEMENTATION.md`
