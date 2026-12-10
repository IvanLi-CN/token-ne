# 路由轨迹存储契约

本文件固定 `REQ-TRACE-010` 的存储、索引、保留期与容量边界。事件形状见 `./events.md`，HTTP 读面见 `./http-apis.md`。

## 表

```sql
-- 每请求一行，只服务单请求读取；不参与 KPI/费用聚合
create table request_routes (
  terminal_event_id uuid primary key references usage_events(event_id) on delete cascade,
  request_id text not null,
  occurred_at timestamptz not null,
  resolution jsonb,
  affinity jsonb,
  candidates jsonb,
  excluded jsonb,
  truncated boolean not null default false
);

-- 每尝试一行，服务“经过此上游”的查询
create table request_attempts (
  id uuid primary key default gen_random_uuid(),
  terminal_event_id uuid not null references usage_events(event_id) on delete cascade,
  request_id text not null,
  request_occurred_at timestamptz not null,
  attempt_index int not null check (attempt_index between 1 and 10),
  occurred_at timestamptz not null,
  upstream_id uuid not null,
  upstream_model text,
  egress_mode text,
  egress_proxy_id uuid,
  status int,
  error_class text,
  error_code text,
  retry boolean not null,
  is_terminal boolean not null,
  ttfb_ms int,
  duration_ms int,
  unique (terminal_event_id, attempt_index)
);

-- 拒绝事实，不关联 usage_events
create table route_rejections (
  id uuid primary key,
  occurred_at timestamptz not null,
  core_instance text not null,
  request_id text not null,
  downstream_key_id uuid,
  requested_model text,
  endpoint text,
  reason text not null,
  detail text,
  http_status int not null,
  count int not null default 1,
  sampled boolean not null default false,
  unique (core_instance, request_id, occurred_at, reason)
);
```

- `request_occurred_at` 是终态事件时间，反规范化到尝试行，供上游口径分页与计数。
- `request_routes` 不单列 `requested_model`/`resolved_model`；两者存放在 `resolution` JSON 中，读面在缺失时回退到 `usage_events`。
- `route_rejections.requested_model` 与 `endpoint` 在请求尚未解析或路径不可用时为 `null`；这是合法的“尚未知”，不是伪造。
- `request_routes`/`request_attempts` 通过 `on delete cascade` 跟随 `usage_events` 的 30 天保留期；`route_rejections` 独立清理。
- `route_rejections` 以 `(core_instance, request_id, occurred_at, reason)` 幂等；重复批次合并时 `count` 取较大值、`sampled` 取逻辑或，不得丢弃更大的聚合计数。
- 迁移只增加表/列，不回填历史行；导入历史不产生尝试或轨迹行。

## 索引

- `request_attempts`：
  - 唯一索引 `(terminal_event_id, attempt_index)`，服务请求/会话读取。
  - `(upstream_id, request_occurred_at DESC, terminal_event_id)`，服务“经过此上游”的列表与计数。
  - `occurred_at` BRIN，服务保留期扫描。
- `request_routes`：主键 `terminal_event_id`；`request_id` B-tree（辅助诊断；实时路由按 `terminal_event_id` 读取快照）；`occurred_at` BRIN。
- `route_rejections`：唯一键 `(core_instance, request_id, occurred_at, reason)` 保证幂等；另建 `(occurred_at DESC)` 与 `(reason, occurred_at DESC)`。
- 不为 `route_trace`/`candidates`/`excluded` 建 GIN；上游列表与计数不得扫描 JSONB。

## 保留期

- `request_routes` 与 `request_attempts` 默认 30 天；`route_rejections` 默认 7 天；控制面用 `USAGE_RETENTION_DAYS` / `ROUTE_REJECTION_RETENTION_DAYS` 配置。
- 保留期任务按有界批量删除；尝试/轨迹随终态事件级联删除，不得留下孤儿行。
- 关闭功能不删除已存事实；重新启用后继续可见。

## 幂等与分区

- 摄入按 `terminal_event_id`（轨迹）与 `(terminal_event_id, attempt_index)`（尝试）幂等；重复批次不产生重复行。
- 当前迁移未分区。超过 50 万请求/天或新表 50 GB 时，才以独立迁移改为按月分区并 drop 旧分区；`request_attempts` 必须按终态事件的 `request_occurred_at`（而不是 attempt 自身的 `occurred_at`）分区，保证同一请求链不跨分区；主键/唯一键需包含分区键。
- 低于阈值时允许有界删除；需要监控表/索引大小、死元组、autovacuum 延迟与 WAL 生成量。
