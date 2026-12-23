# 路由轨迹 HTTP API 契约

本文件固定请求详情、请求/会话/上游轨迹与拒绝事实的读面。事件与实时载荷见 `./events.md`，存储见 `./db.md`。

## 请求详情

`GET /api/requests/{request_id}` 增加：

```json
{
  "route_trace": { "…": "同 usage event" },
  "attempts": [ { "…": "同 usage event" } ],
  "trace_source": "recorded"
}
```

- 旧事件、导入历史、功能关闭或未声明能力的 core：`route_trace` 为 `null`，`attempts` 为 `[]`；`trace_source` 为 `missing` 或 `closed`。
- 失败链字段（`error_message`、`upstream_error_*`、`status_rewritten_from`、`rewritten_code`）保持不变；轨迹消费这些字段作为终态尝试的展开内容。
- `attempts` 按 `attempt_index` 升序；只有终态尝试进入用量与计费。

## 轨迹读面

`GET /api/route-traces` 读取已记录的请求尝试链。查询必须二选一：

- 会话：`downstream_key_id` 与 `prompt_cache_key` 必须同时提供。
- 上游：`upstream_id` 与 `scope=terminal|touched`；`terminal` 只匹配终态 `usage_events.upstream_id`，`touched` 匹配至少一次尝试命中该上游的请求。

`limit` 为 1–100，默认 50。分页使用 `(occurred_at, event_id)` 双降序；`before` 与 `before_event_id` 必须同时提供，缺一返回 `400`。响应：

```json
{
  "data": [
    {
      "request_id": "0193f0c2-7b1a-7c3e-9f00-000000000005",
      "event_id": "0193f0c2-7b1a-7c3e-9f00-000000000006",
      "occurred_at": "2026-12-08T12:00:00Z",
      "requested_model": "gpt-5",
      "resolved_model": "gpt-5",
      "outcome": "success",
      "upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000004",
      "upstream_name": "atlas",
      "trace_source": "recorded",
      "attempts": [
        {
          "attempt_index": 1,
          "upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000004",
          "upstream_model": "gpt-5-2026-xx",
          "egress_mode": "direct",
          "started_at": "2026-12-08T11:59:58Z",
          "retry": false,
          "terminal": true
        }
      ],
      "route_trace": { "…": "同 usage event" },
      "relation": "terminal",
      "attempts_here": 1,
      "attempts_total": 1,
      "terminal_upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000004"
    }
  ],
  "counts": { "terminal": 1, "touched": 1 }
}
```

- 上游口径的行增加 `relation`：`terminal`（终态在此，之前无其他上游尝试）、`failover_in`（终态在此，之前尝试过其他上游）、`failover_away`（在本上游尝试过，终态在别处）。本端点只返回有记录尝试的请求；没有 attempts 的旧事件/导入历史不进入上游轨迹列表，在请求详情中显示 `trace_source=missing`，因此不伪造 `relation`。
- `attempts_here`/`attempts_total` 是整数；`terminal_upstream_id` 可空。会话口径不返回 `relation`/计数。
- `counts` 只在上游口径下计算，统计当前返回页内去重后的请求数；会话口径为 `{terminal:0,touched:0}`。
- 同一请求在结果中只出现一次。`GET /api/requests` 仍只按终态 `upstream_id` 过滤，不增加 `attempt_scope`；上游“经过此上游”视图使用本端点。

## 上游名称补查

`GET /api/upstreams/names?id=<uuid>&id=<uuid>` 仅管理员会话可用。传入 1–100 个规范 UUID，重复 ID 去重；任一参数无效或查询串编码错误时，整个请求返回 `422`，不返回部分结果。响应为 `{ "data": [{ "id": "<uuid>", "name": "<当前名称>" }] }`，顺序不保证；归档和不存在的 ID 不返回，尚未归档的禁用上游仍可返回。此读面不修改路由事实。

## 拒绝事实

`GET /api/route-rejections?window=5m|15m|1h|6h|24h|48h|1w|all&reason=<reason>&limit=1..100`（`15m`/`6h` 为兼容旧客户端的别名；缺省 `1h`；`all` 使用配置的拒绝记录保留期）：

```json
{
  "data": [
    {
      "id": "0193f0c2-7b1a-7c3e-9f00-000000000020",
      "occurred_at": "2026-12-08T12:00:00Z",
      "core_instance": "0193f0c2-7b1a-7c3e-9f00-000000000002",
      "request_id": "0193f0c2-7b1a-7c3e-9f00-000000000005",
      "downstream_key_id": null,
      "requested_model": "gpt-5-typo",
      "endpoint": "/v1/chat/completions",
      "reason": "model_not_found",
      "detail": null,
      "http_status": 404,
      "count": 1,
      "sampled": false
    }
  ]
}
```

- `reason` 为已知拒绝原因：`model_not_found`、`model_not_allowed`、`no_compatible_upstream`、`no_upstream_available`、`rate_limited`、`invalid_request`、`payload_too_large`、`request_timeout`、`feature_disabled`。未知 reason 的批次在 ingest 时被拒绝。
- `requested_model` 与 `endpoint` 在请求尚未解析或路径不可用时为 `null`；这是合法的“尚未知”。
- `detail` 是可选的短文本（最多 256 字符）；当前 core 不产生细化值，旧事件可为 `null`。
- 预算内单条行 `count=1`、`sampled=false`；超出预算的同一 `(minute, downstream_key, endpoint, http_status, reason)` 聚合为一行，`count>1` 且 `sampled=true`；聚合桶不包含 `requested_model`，混合模型时该字段为 `null`。
- 拒绝事实没有 Token、费用、上游 ID 或尝试序号；不得出现在 `GET /api/requests` 或任何用量聚合中。

## 功能关闭

- 功能关闭时，`GET /api/route-traces` 与 `GET /api/route-rejections` 返回 `403 feature_disabled`。
- `GET /api/requests/{request_id}` 保持可用；`route_trace` 为 `null`，`attempts` 为 `[]`，`trace_source` 为 `closed`。
- 已存事实不删除；重新启用后恢复读取。
