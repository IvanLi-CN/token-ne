# 路由轨迹 HTTP API 契约

本文件固定请求详情、请求列表上游口径与拒绝事实的读面。事件与实时载荷见 `./events.md`，存储见 `./db.md`。

## 请求详情

`GET /api/requests/{request_id}` 增加：

```json
{
  "route_trace": { "…": "同 usage event" },
  "attempts": [ { "…": "同 usage event" } ]
}
```

- 旧事件、导入历史、功能关闭或未声明能力的 core：`route_trace` 为 `null`，`attempts` 为 `[]`。
- 失败链字段（`error_message`、`upstream_error_*`、`status_rewritten_from`、`rewritten_code`）保持不变；轨迹消费这些字段作为终态尝试的展开内容。

## 请求列表的上游口径

`GET /api/requests` 增加可选 `attempt_scope`：

- `attempt_scope=terminal`（默认）：沿用现有 `upstream` 过滤，只匹配终态 `usage_events.upstream_id`。
- `attempt_scope=any`：匹配至少一次尝试命中 `upstream` 的请求，按请求去重；行增加：

```json
{
  "relation": "terminal",
  "attempts_here": 1,
  "attempts_total": 2,
  "terminal_upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000004"
}
```

- `relation`：`terminal`（终态在此，之前无其他上游尝试）、`failover_in`（终态在此，之前尝试过其他上游）、`failover_away`（在本上游尝试过，终态在别处）。
- `attempts_here`/`attempts_total` 是整数；`terminal_upstream_id` 可空。
- `attempt_scope=any` 必须使用 `(upstream_id, request_occurred_at DESC)` 索引路径，不得扫描 `route_trace` JSONB。
- 分页游标与排序沿用现有 `(occurred_at, event_id)` 双降序；同一请求只出现一次。

## 拒绝事实

`GET /api/route-rejections?window=15m|1h|6h|24h&reason=<reason>&limit=20|50|100&cursor=<opaque>`：

```json
{
  "records": [
    {
      "id": "0193f0c2-7b1a-7c3e-9f00-000000000020",
      "occurred_at": "2026-12-08T12:00:00Z",
      "core_instance": "0193f0c2-7b1a-7c3e-9f00-000000000002",
      "request_id": "0193f0c2-7b1a-7c3e-9f00-000000000005",
      "downstream_key_id": null,
      "requested_model": "gpt-5-typo",
      "endpoint": "/v1/chat/completions",
      "reason": "model_not_found",
      "detail": "unknown_name",
      "http_status": 404,
      "count": 1,
      "sampled": false
    }
  ],
  "next_cursor": null
}
```

- `reason`: `model_not_found` | `model_not_allowed` | `no_compatible_upstream`
- `detail`:
  - `model_not_found`: `route_table_absent` | `unknown_name` | `target_disabled` | `name_too_long`
  - `model_not_allowed`: `key_whitelist`
  - `no_compatible_upstream`: `protocol_mismatch`
- 聚合行 `count > 1` 且 `sampled=true`；单条行 `count=1`、`sampled=false`。
- 拒绝事实没有 Token、费用、上游 ID 或尝试序号；不得出现在 `GET /api/requests` 或任何用量聚合中。

## 功能关闭

- 功能关闭时，`GET /api/route-rejections` 与 `attempt_scope=any` 返回 `403 feature_disabled`。
- `GET /api/requests/{request_id}` 保持可用；`route_trace` 为 `null`，`attempts` 为 `[]`。
- 已存事实不删除；重新启用后恢复读取。
