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
  { "name": "live.summary", "params": { "window": "24h" } },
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

`unavailable` 额外带 `error_code` 与 `message`；`payload` 可以为空。服务端每 15 秒发送 `:\n\n` 注释心跳。控制面每 500ms 轮询 core，topic 刷新按 active 250ms、timeseries 1s、终态总量 2s、亲和快照发布窗口 2s 合并；core 用量 spool 空闲上报等待不超过 500ms 或由 spool 追加唤醒。每个 topic 独立 replay 环：60 秒、512 帧、1MB；缺口回退 `snapshot`。

## Topic 载荷

所有 `window` 参数取值为 `5m | 1h | 24h | 48h | 1w | all`（payload 中统一小写 `all`，UI 显示 `All`）。窗口是相对当前时刻的滚动范围；`all` 的聚合统计读取全部保留用量 rollup 加保留分界后的原始行，脏小时由回填重算，逐条事件列表（路由/拒绝）只覆盖原始保留期。`window` 只影响统计、终态调用记录以及上游详情成员中的所选窗口部分，不影响 `live.active`、5m 准实时读数或 **Working set** 成员。

- `live.summary`：`{window, timezone, bounds:{from:date-time|null, to:date-time}, totals:{requests, success_requests, failure_requests, success_rate, total_tokens, cost_usd, cost_known_requests, cost_unknown_requests, p50_ttft_ms, p95_ttft_ms, p50_latency_ms, p95_latency_ms, avg_ttft_ms, avg_attempts, ttft_samples, latency_samples, ...token_dimensions}, rates:{tpm, spend_per_min}, active:{inflight, queued, parallel_conversations}, comparisons:{requests, success_requests, failure_requests, success_rate, total_tokens, cost_usd, tpm, spend_per_min, avg_ttft_ms, p50_ttft_ms, p95_ttft_ms, p50_latency_ms, p95_latency_ms, avg_attempts, cached_input_tokens, cache_write_tokens, inflight, queued, parallel_conversations}}`；`params` 为 `{window:"5m|1h|24h|48h|1w|all"}`。`window` 为所选窗口；`bounds` 为服务端计算的窗口边界，`all` 时 `from` 恒为 `null`（无固定下界）；`timezone` 为生效的 IANA 时区，用于 1d 分桶与时间展示。比较值是相对前一等长窗口的变化比例；`all`、基线窗口没有数据或该 KPI 没有历史基线（在途/排队/并行会话）时为 `null`。长窗口与 `all` 由用量 rollup 读取；TPM、每分钟花费、在途/排队/并行会话保持实时/1m。
- `live.active`：`{captured_at, overflow, instances:[{instance_id, state, weight, inflight, config_revision, heartbeat_age_ms, live_supported}], records:[ActiveRecord]}`。
- `live.records`：`{records:[RequestSummary], next_cursor}`；`params` 为 `{limit:20|50|100, filters:{model?:string[], resolved_model?:string, upstream?:string[], status?:string[], http_status?:number[], downstream_key?:string[], source?:string}}`。`status` 匹配终态 `outcome`（同字段 OR）；`http_status` 匹配 HTTP 状态码（同字段 OR）；不同字段为 AND；空数组/空字符串等于未提供该筛选项，旧版标量字符串与整数仍可解析。`live.records` 保留 `prompt_cache_key`（已认证管理员）：会话卡片的“复制会话键”与会话详情页的实时尾部本地匹配都依赖它；订阅侧应带 `filters.downstream_key` 缩减。
- `live.conversations`：`{captured_at, window, working_set_truncated:bool, conversations:[Conversation], has_more}`；`params` 为 `{limit, sort:"last_invocation|cost|tokens|created_at", window:"5m|1h|24h|48h|1w|all"}`。`captured_at` 是亲和摘要与工作集聚合共用的 hub tick 时间；同一 tick 发布的 `live.conversations` 与 `live.upstreams` MUST 携带相同 `captured_at`；跨 tick 帧不得混用，前端按 REQ-LIVE-026 显示“未知”或对齐后再展示。`Conversation` 的统计字段（`requests`、`success_requests`、`failure_requests`、`total_tokens`、token 分项、`cached_input_tokens_paired`、`input_tokens_paired`、`cost_usd`、`cost_known_requests`、`first_at`、`last_at`、`models`、`recent`）均按所选窗口计算；`recent` 为该窗口内最近 3 条终态 `RequestSummary`；在途行由 Web 合并 `live.active`。`affinity` 为 `null` 表示快照不可用，必须与 `[]`（无亲和信息）区分；列表成员仍只来自 5 分钟工作集。
- `live.models`：`{models:[{model, requests, tpm, streaming_requests, avg_response_ms, avg_ttft_ms, wall_clock_ms, cumulative_ms, parallelism}]}`；固定统计最近 5 分钟，不受 `window` 影响。
- `live.errors`：`{scope, total_failures, actionable_failure_rate, attempt_count, rewritten_count, top:[{reason, count}]}`；`params` 为 `{scope:"service|client|abort|all"}`；固定统计最近 5 分钟，不受 `window` 影响。
- `live.routing`：`{decisions:[RoutingDecision], lanes:[{model, upstream_id, upstream_name, upstream_model, decisions, successes, failures, first_at, last_at}]}`；`params` 为 `{window:"5m|1h|24h|48h|1w|all", limit}`（旧 `15m`/`6h` 作为兼容别名分别归一化为 `5m`/`24h`）；`all` 只覆盖原始保留期内事件（默认 30 天），不建逐条事件 rollup。`RoutingDecision` 额外带 `candidates:[{upstream_id, upstream_name, upstream_model, state:"available|disabled|proxy_unavailable|protocol_demoted", selected, reason, reason_code?}]`、`trace_source:"recorded|recomputed|missing|closed"`、`candidate_count` 与 `first_retry_error`；`routing.route_trace` 启用且决策带有记录快照时 `candidates` 来自决策时事实，`trace_source=recorded`，记录候选只有 `available`/`protocol_demoted`，排除原因在请求详情读取；功能关闭时不得读取已存轨迹事实，`trace_source=closed`，`candidates` MUST 为空数组；仅当功能启用且决策没有记录快照时才 MAY 按当前配置重算（按上游 ID 与上游模型 ID 稳定升序）并标注 `recomputed`，重算候选可带 `disabled`/`proxy_unavailable`；排除原因与尝试链不进入列表帧，按 `request_id` 从请求详情读取。`upstream_name` 来自上游目录，已删除的上游为 `null`。
- `live.egress`：`{profiles:[{id, name, runtime_state, effective_enabled, bound_upstreams, last_test:{ok,at,error_class}|null, last_error, affected_upstreams:[{id,name}], windows:{m5,h1,h24,d7}, trend:[{bucket, direct, proxy}]}], truncated:int}`；`profiles` 最多 200 条，按 degraded、bound、有效启用、其余 profile 排序；序列化结果必须留在单帧字节预算内，超出时从末尾丢弃并计入 `truncated`。`last_test` 仅存在于控制面内存，重启后为 `null`；`affected_upstreams` 在出站代理不可用时列出没有候选的上游；`trend` 覆盖最近 7 天、按 6 小时聚合。
- `live.system`：`{last_event_at, ingest_lag_ms, spool:{attached, unacked_events, bytes, oldest_unacked_at}, instances:[{instance_id, state, weight, heartbeat_age_ms, config_revision, inflight, live_supported, spool_attached}], connection:{status, last_message_at, skipped}, active_overflow}`。`attached` 为 `false` 表示有在服务的 core 未挂载 usage spool；`null` 表示尚未有实例上报该字段。
- `live.upstreams`：`{captured_at, window, working_set_truncated:bool, affinity_truncated?:bool, recent_truncated?:bool, inflight_overflow?:integer, upstreams:[{id, name, enabled, egress_proxy_id, runtime_state, bound_models, affinity_conversations:integer|null, affinity_models:[string]|null, affinity_targets:[{model, effective_upstream_id:uuid|null, effective_upstream_name:string|null, conversation_count}]|null, windows:{m5:{requests,success,failure}, h1:{requests,success,failure}}, last_error, last_test:{ok,at,error_class}|null, usage:UpstreamUsage|null, inflight:{queued, requesting, responding, unknown, total}, recent:[UpstreamRecentInvocation]}]}`；`params` 为 `{window:"5m|1h|24h|48h|1w|all"}`。`UpstreamUsage` 为 `{requests, success, failure, total_tokens, input_tokens, cached_input_tokens, cached_input_tokens_paired, input_tokens_paired, output_tokens, cost_usd:number|null, cost_known_requests, failure_cost_usd:number|null, m5_requests, m5_total_tokens, m5_cost_usd:number|null, ttft_avg_ms:number|null, ttfb_avg_ms:number|null}`；其中 `requests`/`success`/`failure`/Token/成本按所选窗口，`m5_*`、`ttft_avg_ms` 与 `ttfb_avg_ms` 固定为最近 5 分钟。`UpstreamRecentInvocation` 为 `{event_id, request_id, occurred_at, endpoint, requested_model, resolved_model, upstream_model, outcome, http_status, ttft_ms, duration_ms, prompt_cache_key, downstream_key_id, downstream_key_name, total_tokens, input_tokens, cached_input_tokens, cost_usd, error_class, error_code}`；`recent` 为所选窗口内该上游最近 4 条终态事件，按 `occurred_at DESC, event_id DESC`；在途调用行由 Web 合并 `live.active`。`inflight` 为同 tick 活跃记录阶段计数，`unknown` 不计入 `total`（REQ-LIVE-022）。`inflight_overflow` 是本 tick 活跃快照溢出（core 上报溢出加 hub 截断）而未进入记录集的活跃数；大于 0 时每张卡片可见的 `inflight` 阶段计数只是下界，消费方 MUST 标记为部分计数。`usage` 为 `null` 表示该卡片所选窗口用量不可得：既可能是聚合失败，也可能是该上游在窗口内没有任何终态调用；缺少 `recent` 或 `recent` 为空表示“不可用”或“已丢弃”，而不是“没有调用”，消费方对三者 MUST 显示“未知/不可用”，MUST NOT 显示为零或“没有调用”：为控制单帧字节预算，先丢弃尾部卡片的 `recent` 并置 `recent_truncated:true`，再丢弃亲和明细，最后才移除卡片。`affinity_conversations`、`affinity_models` 与 `affinity_targets` 来自同一 5 分钟工作集亲和快照，按会话去重且允许同一会话计入多个上游；`affinity_targets` 一行一个 `(model, effective_upstream_id)`，`effective_upstream_id` 可为 `null`（待分配），`conversation_count` 是计入本卡片且该模型有效目标等于该行的会话数；值为 `null` 表示快照不可用，必须显示“未知”，不得用 `0`/`[]` 代替。计数来自工作集快照（最多 2000 条终态事件；超出时所在载荷的 `working_set_truncated` 为 true，计数按未知呈现），不得依赖 `live.conversations` 的 `limit` 或 `sort`。`last_test` 来自控制面内存。
`affinity_truncated` 为 true 表示为了把单帧控制在字节预算内，尾部卡片的亲和明细已被丢弃：这些卡片的 `affinity_conversations`/`affinity_models`/`affinity_targets` 为 `null`（未知，不是“快照不可用”）；卡片本身只有在所有明细都已丢弃后才会被移出列表，此时同样为 true。

`live.upstreams` 的 `windows` 仍按原有 5m/1h 口径下发；实时卡片累计区使用 `usage`（所选窗口），`usage.m5_*`、`ttft_avg_ms` 与 `ttfb_avg_ms` 固定为最近 5 分钟。

- `live.upstream-detail`：`{captured_at, upstream_id, section, window, limit, next_cursor, has_more, truncated, window_truncated:bool, conversations?:[{key, downstream_key_id:uuid|null, prompt_cache_key, models:[string], requests, success_requests, failure_requests, total_tokens, cached_input_tokens, cached_input_tokens_paired, input_tokens_paired, cost_usd, cost_known_requests, first_at?, last_at?:date-time|null}], models?:[{model, requests, total_tokens, cached_input_tokens, cached_input_tokens_paired, input_tokens_paired, cost_usd, cost_known_requests, last_at?:date-time|null}], metrics?:[{scope:"conversation"|"model", key, m5:{ttft_avg_ms, ttft_p95_ms, ttfb_avg_ms, ttfb_p95_ms, duration_avg_ms, duration_p95_ms}, window:{...}}]}`；`params` 为 `{upstream_id, section:"conversations"|"models", limit:20|50|100, cursor?, window:"5m|1h|24h|48h|1w|all"}`，默认 `24h`。`truncated` 是本次指标因帧预算丢弃的行数，`window_truncated` 表示成员来源被截断（所选窗口分页超过上限，或工作集亲和快照本身被截断），两者 MUST 区分；`scope:"model"` 时 `key` 为模型名，`scope:"conversation"` 时 `key` 为 `ck:<downstream_key_id>:<prompt_cache_key>`。对话与模型列表成员由所选窗口内有落地调用的会话/模型并合并工作集内仍绑定该上游的会话组成（默认 24h），锚定该上游；行内聚合 `requests`、`success_requests`、`failure_requests`、`total_tokens`、`cached_input_tokens`、`cached_input_tokens_paired`、`input_tokens_paired`、`cost_usd`、`cost_known_requests` 与 `last_at` MUST 只统计 `usage_events.upstream_id = :upstream_id` 的调用，切换走的调用不计入；无实际调用的行显示 0 或 `null`。两者各自独立游标分页，`has_more` 与 `next_cursor` 对应所请求的 section；`metrics` 按该页行批量返回，超过单帧字节预算时从末尾丢弃并计入 `truncated`，MUST NOT 逐行查询。`metrics.m5` 固定为最近 5 分钟，读取原始事件；`metrics.window` 为所选窗口，读取完整小时用量 rollup 直方图并合并当前/脏小时与边界原始行（`5m` 读取原始行，`all` 读取全部汇总加当前/脏小时原始行，`all` 也精确到桶上界）；两者均只统计 `usage_events.upstream_id = :upstream_id` 的调用；选 `5m` 时 `m5` 与 `window` 相同，UI 只显示一列。`conversations[]` 的 `downstream_key_id` 与 `prompt_cache_key` 供页面构造会话详情 URL；`key` 是展示用的复合键 `ck:<downstream_key_id>:<prompt_cache_key>`。记录区使用 `live.records` 的 `filters.upstream` 取实时尾部并合并 `live.active` 在途行；历史分页使用 `GET /api/requests?upstream=...&cursor=...`。
- `live.timeseries`：`{metric, window?, interval, points:[{bucket, requests, total_tokens, cost_usd, upload_bytes, download_bytes}]}`；活动图 `params` 为 `{metric:"requests|tokens|cost|network", window:"5m|1h|24h|48h|1w|all"}`，服务端按 `5m→1m`、`1h→5m`、`24h/48h→1h`、`1w→6h`、`all→1d` 自动分桶；超过单帧点数上限时按连续桶合并，并在 `interval` 返回合并后的有效粒度（例如 `all` 的 `3d`）。
- `live.heatmap`：固定热图使用的独立 topic，载荷与 `live.timeseries` 相同；`params` 为 `{metric:"requests|tokens|cost|network", interval:"5m|1h", from, to?}`，不接受 `window`，不受窗口选择器影响。单帧点数上限内服务端按 `interval` 返回原始桶（默认 `5m`）；超过上限时按连续桶合并并在 `interval` 返回合并后的有效粒度（例如 7 天 5 分钟序列合并为 `10m`），前端继续在客户端将桶聚合到固定 24h×10m 与 7d×1h 网格。

## 记录视图的组合

`live.records` 的 wire 形状保持不变，只承载终态 `RequestSummary`。记录视图的「在途 + 终态」由 Web 组合两个 topic：`live.active` 的 `ActiveRecord` 作为在途行，`live.records` 的 `RequestSummary` 作为终态行；两者按 `request_id` 去重，终态优先。记录视图在仅终态筛选条件（结果分类或 HTTP 状态）下只使用 `live.records`。服务端 MUST NOT 为记录视图新增合并 topic 或改变两个 topic 的载荷；`live.active` 的 250ms 刷新与 `live.records` 的 2s 刷新保持独立。会话详情与上游详情的 scoped 尾部同样合并 `live.active` 与 `live.records`，按 REQ-LIVE-033 排序；概览的实时记录预览保持只显示终态。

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
  "error_class": "string|null",
  "affinity_source": "fresh|exact|manual|fault_failover|temporary_failover|tier_preference|disabled|null",
  "affinity_upstream_id": "uuid|null",
  "affinity_previous_upstream_id": "uuid|null"
}
```

控制面可能在消失且尚未终态的记录上加 `unknown:true`，表示进入 5 秒宽限期；UI 在前 1 秒显示“等待终态”并保留最后阶段，之后显示“状态未知”；`unknown` 不计入在途数；core 从不发送该字段。

`affinity_source`、`affinity_upstream_id` 与 `affinity_previous_upstream_id` 描述首次尝试的绑定来源与目标；未参与亲和、旧 core 或尚未尝试时为 `null`。`fault_failover` 的 `affinity_upstream_id` 为空，旧目标放在 `affinity_previous_upstream_id`。

`RequestSummary` 与现有 `GET /api/requests` 行一致，并带 `prompt_cache_key`、只读的 `upstream_name`（目录显示名；导入历史或已删除上游为 `null`）、`downstream_key_id`/`downstream_key_name`（下游 Key；Key 已删除时为 `null`）、`source`（`gateway` 表示实时上报；历史导入为 `<source-prefix>-<源标识>`）、`total_tokens`、`cost_usd`、`affinity_source`、`affinity_epoch`、`affinity_generation`、`affinity_upstream_id` 与可空 `affinity_previous_upstream_id`（仅 `fault_failover` 事件携带）。`prompt_cache_key` 与 **Affinity key** 使用同一归一化值（trim、空串 null、截断 256，再 trim 截断引入的尾部空白）；控制面读取边界也必须做同一归一化后聚合，可作为实时路由重算输入。

`live.records` 面向已认证管理员，保留 `prompt_cache_key`：会话卡片的“复制会话键”与会话详情页的实时尾部本地匹配都依赖它；详情页从自身 URL 取得同一个值，不需要服务端另行下发。

`Conversation`：

```json
{
  "key": "string",
  "downstream_key_id": "uuid|null",
  "prompt_cache_key": "string",
  "models": ["string"],
  "affinity": [
    {
      "model": "string",
      "effective_upstream_id": "uuid|null",
      "effective_upstream_name": "string|null",
      "source": "exact|manual_seed|fallback|fresh",
      "generation": 2,
      "switch": {
        "from_upstream_id": "uuid|null",
        "from_upstream_name": "string|null",
        "to_upstream_id": "uuid",
        "to_upstream_name": "string|null",
        "reason": "temporary_failover|fault_failover|tier_preference"
      }
    }
  ],
  "requests": 0,
  "success_requests": 0,
  "failure_requests": 0,
  "total_tokens": 0,
  "input_tokens": 0,
  "cached_input_tokens": 0,
  "cached_input_tokens_paired": 0,
  "input_tokens_paired": 0,
  "cache_write_tokens": 0,
  "output_tokens": 0,
  "reasoning_tokens": 0,
  "cost_usd": null,
  "cost_known_requests": 0,
  "first_at": "date-time",
  "last_at": "date-time",
  "recent": ["RequestSummary"],
  "sparkline": []
}
```

会话详情 URL 直接使用 `(downstream_key_id, prompt_cache_key)`，没有派生标识或映射表；统计窗口使用独立查询参数 `conv_window`（默认 `all`），不读写实时工作区的 `window`。`downstream_key_id` 为 `null` 的会话没有亲和键，MUST NOT 提供详情链接。

`Conversation` 的统计字段按 `live.conversations.window` 计算：`requests`/`success_requests`/`failure_requests` 只算终态，`requests = success_requests + failure_requests`；`total_tokens` 与 token 分项、`cached_input_tokens_paired`/`input_tokens_paired`、`cost_usd`/`cost_known_requests`、`first_at`/`last_at`、`models`、`recent` 均按所选窗口。`recent` 是该窗口内最近 3 条终态 `RequestSummary`；在途行由 Web 合并 `live.active`，不占终态上限。`first_at`/`last_at` 是所选窗口内首末终态时间；窗口内没有终态行时回退到工作集在途 `started_at`（仅有在途时两者分别为最早/最近开始时间），因此始终为 `date-time`。`last_at` 是所选窗口内最近终态时间（无终态时回退在途开始时间）；`sort:"last_invocation"` 使用实时最近活动（窗口 `last_at` 与在途请求 `started_at` 的较大值）排序，不改变 `last_at` 字段。`cost_usd` 为 `null` 表示窗口内没有已知成本；`cached_input_tokens_paired` 与 `input_tokens_paired` 用于计算 **Cache hit rate**，缺配对时显示 `—`。`sparkline` 为保留字段，当前恒为空数组；前端不以它计算统计。

`affinity` 可为 `null`，表示该 tick 的亲和快照不可用；此时会话卡片的亲和 chip、工具提示与上游计数必须显示“未知”，不得显示“待分配”或 `0`。`affinity` 为空数组表示快照可用但该会话没有任何模型亲和信息，此时 chip 必须显示“无亲和信息”。

`affinity[]` 每个涉及模型一项，按 `model` 升序；`source=fresh` 表示“待分配”，此时 `effective_upstream_id` 为 `null`；`source=manual_seed` 表示人工种子精确桶；`generation` 只在精确桶（`exact`/`manual_seed`）时存在，fallback/fresh 为 `null`。`effective_upstream_id` 是绑定优先的展示目标：精确桶 → fallback → `null`（待分配）；绑定目标不可路由时仍显示该目标，并另以 `switch` 或不可用标记说明本次实际去向，不得静默改写成 failover 目标。

`switch` 只在自动精确桶目标与最近一次实际尝试不一致且来源为 `temporary_failover`、`fault_failover` 或 `tier_preference` 时出现。`temporary_failover` 与 `tier_preference` 的 `from` 是本次绑定目标、`to` 是本次实际上游；`fault_failover` 的 `from` 取 `affinity_previous_upstream_id`，该列尚未捕获，因此当前为 `null`，前端按“绑定失效 → new”呈现。`temporary_failover` 在绑定不变的前提下由下一次回到精确桶目标的终态尝试结束；`tier_preference` 在绑定替换完成或下一次回到新绑定目标的终态尝试后结束；`fault_failover` 以 `affinity_previous_upstream_id` 作为 `from_upstream_id`，并在绑定替换完成或下一次回到新绑定目标的终态尝试后结束。绑定行已被覆盖时不得反推旧目标。fallback 与 `manual_seed` 是硬约束，不产生 `switch`。

## 会话详情统计

`GET /api/affinity-bindings/{downstream_key_id}/{encodedPromptCacheKey}?window=<window>` 在现有亲和详情响应上增加 `usage` 字段：`{window, requests, success_requests, failure_requests, total_tokens, input_tokens, cached_input_tokens, cached_input_tokens_paired, input_tokens_paired, cache_write_tokens, output_tokens, reasoning_tokens, cost_usd:number|null, cost_known_requests, first_at:date-time|null, last_at:date-time|null, models:[string]}`。统计按所选窗口读取用量 rollup 与原始用量，不依赖该会话是否仍在 **Working set**；`window` 缺省为 `all`。详情页统计块使用该字段，实时尾部仍使用 `live.active` + `live.records` 并按 REQ-LIVE-033 合并、按 `request_id` 去重与按调用开始时间倒序，在途行不占终态上限。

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
  "affinity_source": "fresh|exact|manual|fault_failover|temporary_failover|tier_preference|disabled|null",
  "affinity_epoch": "integer|null",
  "affinity_generation": "integer|null",
  "affinity_upstream_id": "uuid|null",
  "trace_source": "recorded|recomputed|missing|closed",
  "candidate_count": 3,
  "first_retry_error": "string|null",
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

## 路由轨迹扩展

- `routing.route_trace` 启用且决策带有记录快照时，`live.routing` 的候选 MUST 来自决策时事实，`trace_source=recorded`；功能关闭时轨迹专用读面 MUST 显示已关闭，`trace_source=closed`，MUST NOT 读取已存轨迹事实，`candidates` MUST 为空数组；仅当功能启用且决策没有记录快照（旧事件、旧 core）时才 MAY 使用按当前配置重算的候选，`trace_source=recomputed`，重算候选按上游 ID 与上游模型 ID 稳定升序，并必须标注“重算”。排除原因与尝试链不进入列表帧，按 `request_id` 从请求详情读取。
- 列表帧只增加 `trace_source`、`candidate_count` 与 `first_retry_error` 三个摘要字段；候选仍按 `live.routing` 定义携带；完整轨迹按 `request_id` 从 `GET /api/requests/{request_id}` 读取，不进入列表帧。
- `trace_source=missing` 表示功能启用、既没有记录快照、也没有执行重算；`trace_source=closed` 表示 `routing.route_trace` 关闭（不读取已存快照）；两者都要求 `candidates` MUST 为空数组，`missing` 显示“未记录”，`closed` 显示“已关闭”，MUST NOT 伪造候选。功能关闭时 `closed` 优先于 `missing`/`recomputed`，不得同时标注。
- `live.upstream-detail` 的对话/模型行可带 `touched_requests`；现有 `requests` 仍是终态命中数，Token/费用/延迟聚合不变。
- 拒绝区使用 `GET /api/route-rejections`，不进入上游归属；完整契约见 [`../../route-trace/contracts/events.md`](../../route-trace/contracts/events.md) 与 [`../../route-trace/contracts/http-apis.md`](../../route-trace/contracts/http-apis.md)。
