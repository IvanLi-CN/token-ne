# 实时事件与活跃快照契约

本文件固定 `SPEC.md` 中 SSE 与 core 活跃快照的实现接口。它是 `live/` 控制面包、`/api/events` 与 Web 实时页之间的共享契约；字段语义仍以 `../SPEC.md` 为准。

## SSE 订阅

请求：

```http
GET /api/events?topics=<base64url-json>&resume=<cursor>
Cookie: <admin session>
Accept: text/event-stream
```

`topics` 是 base64url（无 padding）编码的 JSON 数组；每一项是 `{"name":"live.summary","params":{...}}`。`params` 只允许该 topic 定义的字段；未知 topic 返回 `unavailable`，不关闭连接。

```json
[
  { "name": "live.summary", "params": { "range": "today" } },
  { "name": "live.active", "params": {} },
  { "name": "live.records", "params": { "limit": 50, "filters": {} } }
]
```

每帧：

```json
{
  "type": "snapshot | replay | live | unavailable",
  "topic": "live.summary",
  "cursor": "opaque-topic-cursor",
  "payload": {}
}
```

`unavailable` 额外带 `error_code` 与 `message`；`payload` 可以为空。服务端每 15 秒发送 `:\n\n` 注释心跳。控制面每 500ms 轮询 core，topic 刷新按 active 250ms、timeseries 1s、终态总量 5s 合并。每个 topic 独立 replay 环：60 秒、512 帧、1MB；缺口回退 `snapshot`。

## Topic 载荷

- `live.summary`：`{range, timezone, window:{from,to}, totals:{requests, success_requests, failure_requests, success_rate, total_tokens, cost_usd, cost_known_requests, cost_unknown_requests, p50_ttft_ms, p95_ttft_ms, p50_latency_ms, p95_latency_ms, avg_ttft_ms, avg_attempts, ttft_samples, latency_samples, ...token_dimensions}, rates:{tpm, spend_per_min}, active:{inflight, queued, parallel_conversations}, comparisons:{requests, success_requests, failure_requests, success_rate, total_tokens, cost_usd, tpm, spend_per_min, avg_ttft_ms, p50_ttft_ms, p95_ttft_ms, p50_latency_ms, p95_latency_ms, avg_attempts, cached_input_tokens, cache_write_tokens, inflight, queued, parallel_conversations}}`。比较值是相对前一等长窗口的变化比例；基线窗口没有数据或该 KPI 没有历史基线（在途/排队/并行会话）时为 `null`。`params` 为 `{range:"today|yesterday|24h"}`；`today`/`yesterday` 的 `window` 按 `timezone` 的本地午夜切分，`24h` 为滚动窗口。前端 MUST 直接采用服务端 `window`，MUST NOT 自行按浏览器时区重算日界。
- `live.active`：`{captured_at, overflow, instances:[{instance_id, state, weight, inflight, config_revision, heartbeat_age_ms, live_supported}], records:[ActiveRecord]}`。
- `live.records`：`{records:[RequestSummary], next_cursor}`；`params` 为 `{limit:20|50|100, filters:{model?, resolved_model?, upstream?, status?, downstream_key?, source?}}`。`status` 匹配终态 `outcome`；空字符串等于未提供该筛选项。
- `live.conversations`：`{conversations:[Conversation], has_more}`；`params` 为 `{limit, sort:"last_invocation|cost|tokens|created_at"}`。
- `live.models`：`{models:[{model, requests, tpm, streaming_requests, avg_response_ms, avg_ttft_ms, wall_clock_ms, cumulative_ms, parallelism}]}`。
- `live.errors`：`{scope, total_failures, actionable_failure_rate, attempt_count, rewritten_count, top:[{reason, count}]}`；`params` 为 `{scope:"service|client|abort|all"}`。
- `live.routing`：`{decisions:[RoutingDecision], lanes:[{model, upstream_id, upstream_name, upstream_model, decisions, successes, failures, first_at, last_at}]}`；`params` 为 `{window:"15m|1h|6h|24h", limit}`。`RoutingDecision` 额外带 `candidates:[{upstream_id, upstream_name, upstream_model, state:"available|disabled|proxy_unavailable", selected, reason}]`；候选当前按上游 ID 与上游模型 ID 稳定升序展示；亲和候选排序与当前绑定重算待实现。历史决策的排序是当前重算，不是决策时快照。`upstream_name` 来自上游目录，已删除的上游为 `null`。
- `live.egress`：`{profiles:[{id, name, runtime_state, effective_enabled, bound_upstreams, last_test:{ok,at,error_class}|null, last_error, affected_upstreams:[{id,name}], windows:{m5,h1,h24,d7}, trend:[{bucket, direct, proxy}]}], truncated:int}`；`profiles` 最多 200 条，按 degraded、bound、有效启用、其余 profile 排序；序列化结果必须留在单帧字节预算内，超出时从末尾丢弃并计入 `truncated`。`last_test` 仅存在于控制面内存，重启后为 `null`；`affected_upstreams` 在出站代理不可用时列出没有候选的上游；`trend` 覆盖最近 7 天、按 6 小时聚合。
- `live.system`：`{last_event_at, ingest_lag_ms, spool:{attached, unacked_events, bytes, oldest_unacked_at}, instances:[{instance_id, state, weight, heartbeat_age_ms, config_revision, inflight, live_supported, spool_attached}], connection:{status, last_message_at, skipped}, active_overflow}`。`attached` 为 `false` 表示有在服务的 core 未挂载 usage spool；`null` 表示尚未有实例上报该字段。
- `live.upstreams`：`{upstreams:[{id, name, enabled, egress_proxy_id, runtime_state, bound_models, windows:{m5:{requests,success,failure}, h1:{requests,success,failure}}, last_error, last_test:{ok,at,error_class}|null}]}`；计数来自完整用量聚合，`last_test` 来自控制面内存。
- `live.timeseries`：`{metric, points:[{bucket, requests, total_tokens, cost_usd, upload_bytes, download_bytes}]}`；`params` 为 `{metric:"requests|tokens|cost|network", interval:"5m|1h|1d", from, to}`。

## 共享记录

`ActiveRecord` 与 `GET /internal/v1/live` 的 `active[]` 完全一致：

```json
{
  "request_id": "req_...",
  "instance_id": "uuid",
  "downstream_key_id": "uuid|null",
  "prompt_cache_key": "string|null",
  "requested_model": "string|null",
  "resolved_model": "string|null",
  "upstream_id": "uuid|null",
  "upstream_model": "string|null",
  "phase": "queued|requesting|responding",
  "started_at": "date-time",
  "ttft_ms": 0,
  "attempt_count": 1,
  "request_bytes": 0,
  "response_bytes": 0,
  "egress_mode": "direct|proxy|null",
  "egress_proxy_id": "uuid|null",
  "error_class": "string|null"
}
```

控制面可能在消失且尚未终态的记录上加 `unknown:true`，表示 5 秒宽限期内状态未知；core 从不发送该字段。

`RequestSummary` 与现有 `GET /api/requests` 行一致，并带 `prompt_cache_key`、只读的 `upstream_name`（目录显示名；导入历史或已删除上游为 `null`）、`downstream_key_id`/`downstream_key_name`（下游 Key；Key 已删除时为 `null`）、`source`（`gateway` 表示实时上报；历史导入为 `<source-prefix>-<源标识>`）、`total_tokens`、`cost_usd`、`affinity_source`、`affinity_epoch`、`affinity_generation` 与 `affinity_upstream_id`。`prompt_cache_key` 与 **Affinity key** 使用同一归一化值（trim、空串 null、截断 256，再 trim 截断引入的尾部空白）；控制面读取边界也必须做同一归一化后聚合，可作为实时路由重算输入。`Conversation`：

```json
{
  "key": "string",
  "downstream_key_id": "uuid|null",
  "prompt_cache_key": "string",
  "models": ["string"],
  "requests": 0,
  "success_requests": 0,
  "failure_requests": 0,
  "total_tokens": 0,
  "input_tokens": 0,
  "cached_input_tokens": 0,
  "cache_write_tokens": 0,
  "output_tokens": 0,
  "reasoning_tokens": 0,
  "cost_usd": null,
  "first_at": "date-time",
  "last_at": "date-time",
  "recent": ["RequestSummary"],
  "sparkline": [{ "bucket": "date-time", "requests": 0 }]
}
```

`RoutingDecision`：

```json
{
  "at": "date-time",
  "request_id": "string",
  "model": "string|null",
  "upstream_id": "uuid|null",
  "upstream_name": "string|null",
  "upstream_model": "string|null",
  "attempt": 1,
  "retry_reason": "string|null",
  "status_rewritten_from": null,
  "egress_mode": "direct|proxy|null",
  "affinity_source": "fresh|exact|manual|fault_failover|temporary_failover|disabled|null",
  "affinity_epoch": "integer|null",
  "affinity_generation": "integer|null",
  "affinity_upstream_id": "uuid|null",
  "result": "success|upstream_error|local_error|client_disconnected|aborted"
}
```

## Core 活跃快照

`GET /internal/v1/live` 需要控制面 Token，响应：

```json
{
  "instance_id": "uuid",
  "captured_at": "date-time",
  "overflow": 0,
  "active": ["ActiveRecord"]
}
```

最多 200 条；`phase` 只允许 `queued|requesting|responding`；`overflow` 是超出上限而未返回的条数。该端点不写 spool、不持久化、不改变配置 revision。

## 约束

- SSE、快照与 demo 数据不得包含请求/响应正文、请求头、凭据或真实上游地址。
- `prompt_cache_key` 去除首尾空白、空串归一化为 `null`、超过 256 字符截断；显式键缺失时回退请求头 `x-session-id`；两者均缺失或归一化为空的请求不属于会话列表，只在在途与记录视图中出现。
- `active.parallel_conversations` 只统计归一化 `prompt_cache_key` 非空的在途会话，不把无键单请求计入。
- 所有时间使用 RFC3339 UTC；字节数为非负整数；费用/延迟未知用 `null`，不用 0。
