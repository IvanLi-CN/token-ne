# 核心与控制面通信协议 v1

## 范围

本文定义 Rust 转发核心与 Go 控制面之间的内部 HTTP/JSON 协议。核心是配置、用量和心跳的主要发起方；控制面是这些请求的服务方。`/healthz` 和 `/readyz` 保持无版本路径，供 Caddy 和 Docker 健康检查使用。

协议不经过 Caddy 入口；`/internal/*` 在 Caddy 层直接拒绝。

## 版本模型

协议有两个独立版本：

| 版本 | 作用 | 当前值 |
| --- | --- | --- |
| `protocol_version` | 线协议、端点、信封、错误格式 | `1` |
| `config_schema_version` | 配置快照字段和语义 | `3` |

`config_schema_version` 为 `3`：v2 用 `position` 取代了 `model_routes[]` 的 `priority`，并把 `upstream_models[]` 改成必需的 `upstream_model_id`；v3 增加 `upstreams[].tier`，并把快照的 `upstreams[].enabled` 固定为该档位是否可路由。

控制面同时支持 `[1, 3]`：它按每个实例声明的 `config_schema_min/max` 渲染，取双方都懂的最新一版（`docs/adr/0006` 的「schema 有交集」）。schema 2 核心只在部署中所有上游都是 `standard`/`disabled` 时接收等价快照；否则该实例保持权重 0，避免把 `last_resort` 当普通候选或忽略 `blocked`。

对声明范围为 `1` 的核心，控制面渲染旧字段形状，并**不发送 `model_routes[]`**。两代核心对同一组规则的解析方式不同（`1` 用「精确优先于 Glob + `priority` + 上游只缩小候选」，`2` 用「作用域优先 + 顺序首命中 + 锁定上游」），翻译过去会让同一请求在混编期内落到不同模型上。改为不发送后，未命中的请求名在旧核心上返回 `404`——这是可见且可回滚的失败，而不是静默的错误路由。该实例升级到 `2` 或 `3` 后路由立即生效。

`upstream_policies[]` 在两代之间**原样发送**：字段集相同，`policy_allows` 的实现一行未改，语义一致。删掉它只会让策略静默失效，把原本被拒绝的上游模型重新暴露给请求——这是安全回退，不属于兼容协商的范围。旧核心需要 `features.upstream_model_policy` 为 `true` 才能携带该数组，控制面据此渲染。

没有支持的形状可用（`config_schema_max < 1` 或 `config_schema_min > 2`）的核心仍被登记、部署与推送三处拒绝。

核心还声明：

- `features`：固定能力列表：`chat_completions`、`responses`、`embeddings`、`stream_usage_injection`、`status_rewrite`。
  第二期新增 `model_name_routing`、`upstream_model_policy`、`egress_proxy`、`egress_proxy_pool` 和 `protocol_conversion`；`http_compression`、生图 `images`、生图重试的 `image_attempt_budget`、会话亲和 `conversation_affinity`、路由轨迹 `route_trace` 与一个上游模型服务多个系统模型的 `upstream_multi_binding` 都是可选能力，未声明的旧核心继续以 identity + balanced 服务。未声明这些能力的核心不能接收依赖对应语义的配置。价格源、价格报价、价格修订和第三方代理凭据属于控制面。
  实时能力新增 `live_snapshot`；未声明的旧核心继续服务，但控制面不请求其活跃快照。
- `build`：版本、commit、构建时间。
- `config_schema_min` / `config_schema_max`：支持的配置 schema 范围。

控制面在登记核心版本时保存这些值。只有协议主版本兼容、配置 schema 有交集、所需能力齐全的核心才能接流量。

### 版本路径

- 线协议路径带主版本：`/internal/v1/...`。
- 不兼容变更使用 `/internal/v2/...`；控制面可以在迁移期同时提供 v1 和 v2。
- 同一主版本内只做向后兼容的增量变更。
- `GET /internal/v1/meta` 是稳定发现端点，所有主版本的核心都必须实现；响应中的 `protocol_version` 是核心支持的最高主版本，不要求等于路径主版本。控制面必须先读该端点，再决定使用 `/internal/v1/...` 还是 `/internal/v2/...`。
- 心跳和业务信封中的 `protocol_version` 仍必须等于对应路径主版本。

### 兼容矩阵

| 控制面 | 核心 | 结果 |
| --- | --- | --- |
| v1 | v1 | 支持 |
| v2 | v1 | 控制面必须继续提供 v1，或拒绝该核心；不能把 v1 核心路由到只支持 v2 的路径 |
| v1 | v2 | 核心通过稳定 meta 报告 v2；控制面拒绝接流量，等待控制面升级 |
| v1 | v1，配置 schema 无交集 | 拒绝接流量，返回 `409 incompatible_version` |
| v1 | v1，缺少所需 feature | 拒绝接流量，返回 `409 unsupported_feature` |

## 传输与安全

- HTTP/1.1 或 HTTP/2，JSON UTF-8。
- 内部 Compose 网络；不发布宿主端口。
- `Authorization: Bearer <CORE_CONTROL_TOKEN>`；常量时间比较。
- `X-Token-Ne-Protocol-Version: 1` 必填。
- `X-Token-Ne-Request-Id` 必填；UUIDv7，重试时保持不变。
- 请求体上限：
  - 配置：8 MiB。
  - 用量批次：4 MiB，最多 1000 条事件。
  - 心跳：64 KiB。
  - 会话亲和 resolve/observe：8 KiB；invalidate：64 KiB。
- 超时：
  - 控制面到核心配置推送：5 秒。
  - 核心拉取配置：5 秒。
  - 核心上报用量：10 秒。
  - 心跳：5 秒。
  - 会话亲和 resolve：core 端 500 毫秒；observe：2 秒；snapshot 预热总预算：5 秒、单页传输超时 2 秒；invalidate：2 秒。
- 不记录 Token、上游密钥、代理凭据、下游 Key 明文。

## 通用信封

用量和心跳使用统一信封；配置接口使用配置对象本身，避免无意义嵌套。

```json
{
  "protocol_version": 1,
  "message_id": "0193f0c2-7b1a-7c3e-9f00-000000000006",
  "sent_at": "2026-11-21T10:00:00.123Z",
  "type": "usage_batch",
  "payload": {}
}
```

字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `protocol_version` | 是 | 必须等于路径主版本 |
| `message_id` | 是 | 唯一消息 ID；重试时保持不变 |
| `sent_at` | 是 | UTC RFC3339；允许未来 5 分钟内的时钟偏差 |
| `type` | 是 | `usage_batch`、`heartbeat` |
| `payload` | 是 | 类型对应对象 |

未知顶层字段忽略；类型错误的已知字段直接拒绝。

## 端点

### `GET /internal/v1/meta`

核心与控制面都可以提供自己的元信息。核心实现：

```json
{
  "protocol_version": 1,
  "config_schema_min": 2,
  "config_schema_max": 2,
  "features": ["chat_completions", "responses", "embeddings", "stream_usage_injection", "status_rewrite", "http_compression", "egress_proxy", "egress_proxy_pool", "live_snapshot", "images", "conversation_affinity", "route_trace", "upstream_multi_binding"],
  "version": "0.2.0",
  "build": {
    "commit": "abc123",
    "built_at": "2026-11-21T08:00:00Z"
  }
}
```

`/meta` 的 `features` 是能力名数组。配置快照用同名布尔键标记启用的能力。控制面根据核心声明和 schema 范围选择可发布的配置，缺少所需能力时返回 `409 unsupported_feature`。价格源、报价、摄入时选定的 `price_revision_id`、第三方代理协议、代理服务器地址和代理凭据由控制面持有。

### `GET /internal/v1/config?instance_id=<id>`

请求头：

```http
Authorization: Bearer <CORE_CONTROL_TOKEN>
X-Token-Ne-Protocol-Version: 1
X-Token-Ne-Request-Id: 0193f0c2-7b1a-7c3e-9f00-000000000006
If-None-Match: "42"
```

响应：

- `200`：配置对象 + `ETag: "43"` + 可选 `X-Token-Ne-Config-Signature`。
- `304`：revision 未变。
- `404`：控制面不认识该实例；核心不得用缓存伪装成已控制。
- `409`：协议或配置 schema 不兼容。
- `400`：实例 ID 在路径/请求头/请求体之间不一致。
- `422`：配置语义错误。

### `PUT /internal/v1/config`

控制面推送配置到核心。

```http
PUT /internal/v1/config
Authorization: Bearer <CORE_CONTROL_TOKEN>
Content-Type: application/json
X-Token-Ne-Protocol-Version: 1
X-Token-Ne-Request-Id: 0193f0c2-7b1a-7c3e-9f00-000000000006
X-Token-Ne-Instance-Id: 0193f0c2-7b1a-7c3e-9f00-000000000002
X-Token-Ne-Config-Revision: 43
X-Token-Ne-Config-Signature: <optional hmac>
```

核心校验通过后原子切换，返回：

```json
{
  "protocol_version": 1,
  "instance_id": "0193f0c2-7b1a-7c3e-9f00-000000000002",
  "applied_revision": 43,
  "config_schema_version": 3,
  "signature_state": "valid"
}
```

- `200`：revision 大于已应用值；或 revision 等于已应用值且请求体字节与已应用版本完全一致，返回原先的 `applied_revision`，不重复应用。签名单独校验，不作为相等性依据。
- `409`：revision 低于已应用值，或 revision 等于已应用值但内容不同（`stale_revision`）；协议或配置 schema 不兼容（`incompatible_version`）；手动 override 存在时返回 `override_active`。override 存在期间控制面不得认为配置已替换。
- `422`：语义校验失败，返回字段路径。
- `enforce` 签名模式下无效签名返回 `422`；`warn` 模式只记录 `signature_state=invalid`。

`X-Token-Ne-Config-Signature` 的值为 `sha256=<lowercase hex>`，其中摘要为 HMAC-SHA256(`CORE_CONFIG_SIGNING_KEY`, 配置 JSON 的原始 UTF-8 字节)。GET 响应和 PUT 请求使用同一规则；发送方不得重新序列化已签名字节。`signature_state` 只允许 `valid`、`invalid`、`missing`、`off`；`config_source` 只允许 `control_plane`、`cache`、`manual_override`。

### `POST /internal/v1/usage/batch`

核心向控制面上报用量。

```http
POST /internal/v1/usage/batch
Authorization: Bearer <CORE_CONTROL_TOKEN>
Content-Type: application/json
X-Token-Ne-Protocol-Version: 1
X-Token-Ne-Request-Id: 0193f0c2-7b1a-7c3e-9f00-000000000006
Idempotency-Key: <batch_id>
```

请求：

```json
{
  "protocol_version": 1,
  "message_id": "0193f0c2-7b1a-7c3e-9f00-000000000006",
  "sent_at": "2026-11-21T10:00:00Z",
  "type": "usage_batch",
  "payload": {
    "batch_id": "0193f0c2-7b1a-7c3e-9f00-000000000007",
    "core_instance_id": "0193f0c2-7b1a-7c3e-9f00-000000000002",
    "events": [
      {
        "event_id": "0193f0c2-7b1a-7c3e-9f00-000000000001",
        "request_id": "req_0193f0c2-7b1a-7c3e-9f00-000000000005",
        "occurred_at": "2026-11-21T09:59:59Z",
        "core_version": "0.2.0",
        "core_instance": "0193f0c2-7b1a-7c3e-9f00-000000000002",
        "downstream_key_id": "0193f0c2-7b1a-7c3e-9f00-000000000003",
        "upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000004",
        "egress_mode": "proxy",
        "egress_proxy_id": "0193f0c2-7b1a-7c3e-9f00-000000000008",
        "endpoint": "/v1/chat/completions",
        "requested_model": "gpt-5",
        "resolved_model": "gpt-5",
        "upstream_model": "gpt-5-2026-xx",
        "stream": true,
        "http_status": 200,
        "outcome": "success",
        "error_class": null,
        "error_code": null,
        "error_message": null,
        "attempt_count": 1,
        "request_bytes": 2048,
        "response_bytes": 4096,
        "request_bytes_downstream": 2048,
        "request_bytes_decoded": 6144,
        "request_bytes_upstream": 2048,
        "request_content_encoding_downstream": "gzip",
        "request_content_encoding_upstream": "gzip",
        "request_compression_algorithm": "gzip",
        "request_compression_mode": "passthrough",
        "request_compression_level": null,
        "request_body_rewritten": false,
        "response_bytes_upstream": 4096,
        "response_bytes_decoded": 8192,
        "response_bytes_downstream": 4096,
        "response_content_encoding_upstream": "gzip",
        "response_content_encoding_downstream": "gzip",
        "response_compression_mode": "passthrough",
        "input_tokens": 1200,
        "cached_input_tokens": 800,
        "cache_write_tokens": 0,
        "audio_input_tokens": null,
        "audio_output_tokens": null,
        "output_tokens": 350,
        "reasoning_tokens": 120,
        "total_tokens": 1550,
        "ttft_ms": 420,
        "attempt_ttfb_ms": 380,
        "attempt_duration_ms": 5000,
        "upstream_ttfb_ms": 380,
        "duration_ms": 5300,
        "upstream_duration_ms": 5000,
        "status_rewritten_from": null
      }
    ]
  }
}
```

响应：

- `202 {"accepted": 1, "duplicates": 0}`：事件已持久写入控制面的摄入存储（PostgreSQL 事务已提交），崩溃后可重放；控制面不得丢弃已返回 `202` 的事件。核心只在收到 `202` 后推进确认位点。
- `400 malformed_request`：JSON、字段类型、信封结构或 Content-Type 错误。
- `401`：Token 无效。
- `404`：实例未登记。
- `413 payload_too_large`：超过请求体上限或 1000 条事件上限。
- `422 validation_failed`：语义、范围、引用或重复 ID 错误；`details[].path` 必须定位到 `events[<index>].<field>`。核心必须隔离/丢弃单条无效事件，重新组批发送剩余事件，推进连续确认位点，并增加 `usage_send_total{result="dropped"}` 和告警；不得让一个永久失败的批次阻塞 spool。无法定位到单条事件时返回 `400`，核心不得推进位点。
- `429` / `503`：背压或存储不可用，带 `Retry-After`；核心保留 spool 并重试。
- `prompt_cache_key` 是可选元数据；核心在显式 `prompt_cache_key`/`sticky_key` 来源均无有效值时 MUST 回退请求头 `x-session-id`。核心与控制面 MUST 在 schema 校验前去除首尾空白、把空串归一化为 `null`、把超过 256 字符的值截断到 256 字符；该归一化值同时用于实时会话与亲和键。控制面 MUST NOT 仅因该字段拒绝整条事件，也 MUST NOT 让它参与费用或权限计算。

#### 路由轨迹扩展

- `events[]` MAY 增加 `attempts[]`（最多 10 条）与 `route_trace`（可空）。`attempts[]` 记录每次上游发送的 `attempt_index`、`upstream_id`、`upstream_model`、`egress_mode`、`egress_proxy_id`、`started_at`、`ttfb_ms`、`duration_ms`、`http_status`、`error_class`、`error_code`、`retry` 与 `terminal`；只有最后一条 `terminal=true`，且其上游/出口必须与终态事件一致。
- `route_trace` 记录 `requested_model`、`resolved_model`、`resolution`、`affinity`、`candidates[]`（最多 8 条）、`excluded[]`（最多 8 条）与 `truncated`。`candidates[]` 与 `excluded[]` 中的 `upstream_model` 最多 128 字符，其余字符串最多 64 字符；请求/解析模型最多 256 字符。`route_trace` 与 `attempts` 合并序列化后不得超过 8 KiB，core 必须裁剪可选字段并置 `truncated=true`；不得因轨迹字段让终态记账事件失败。
- `payload` MAY 增加顶层 `rejections[]`（最多 100 条），记录转发前拒绝的 `occurred_at`、`request_id`、`downstream_key_id`、`requested_model`、`endpoint`、`reason`、`detail`、`http_status`、`count` 与 `sampled`。拒绝事实不进入 `usage_events`，控制面按 `(core_instance, request_id, occurred_at, reason)` 幂等写入 `route_rejections`。
- 未声明 `route_trace` 能力的旧 core 不发送上述字段；控制面必须接受并保持旧行为。

### `PUT /internal/v1/cores/{instance_id}/heartbeat`

```json
{
  "protocol_version": 1,
  "message_id": "0193f0c2-7b1a-7c3e-9f00-000000000006",
  "sent_at": "2026-11-21T10:00:00Z",
  "type": "heartbeat",
  "payload": {
    "instance_id": "0193f0c2-7b1a-7c3e-9f00-000000000002",
    "version": "0.2.0",
    "config": {
      "revision": 43,
      "hash": "sha256:...",
      "schema_version": 1,
      "source": "control_plane",
      "signature_state": "valid",
      "override_active": false
    },
    "status_rewrite_policy": {
      "source": "file",
      "schema_version": 1,
      "hash": "sha256:..."
    },
    "last_controlled_at": "2026-11-21T09:00:00Z",
    "inflight": 7,
    "requests_total": 128,
    "spool": {
      "attached": true,
      "bytes": 104857600,
      "unacked_events": 1200,
      "oldest_unacked_at": "2026-11-21T09:50:00Z",
      "last_ack_seq": 88100,
      "dropped_total": 0
    },
    "draining": false,
    "started_at": "2026-11-21T09:00:00Z",
    "features": ["chat_completions", "responses", "embeddings", "stream_usage_injection", "status_rewrite", "http_compression", "egress_proxy", "egress_proxy_pool", "live_snapshot", "images", "conversation_affinity", "route_trace", "upstream_multi_binding"]
  }
}
```

`GET /internal/v1/status` 返回与心跳 `payload` 完全相同的字段集合。心跳间隔为 10 秒；连续 3 次未收到心跳视为超时并告警，但不得自动删除状态目录。控制面排水时轮询 `inflight` 和 `spool.unacked_events`。

`spool.attached` 表示实例已打开私有 spool 并挂载用量观察者；未挂载的实例不得接流量。滚动升级中旧 core 不发送该字段，控制面必须容忍缺失。

`requests_total` 是实例启动以来处理的数据面请求数；旧 core 同样可以缺失。控制面从该字段导出逐实例请求计数，供“有流量但未入库”类告警使用。

### `GET /internal/v1/status`

核心提供给控制面的状态接口，返回与心跳 payload 完全相同的字段集合。控制面排水时轮询 `inflight` 和 `spool.unacked_events`。

### `GET /internal/v1/live`

核心提供给控制面的只读活跃快照，使用控制面 Token 认证。响应包含最多 200 条在途记录（`active`）、溢出计数（`overflow`）与采集时间（`captured_at`）；每条记录至少含 `request_id`、`instance_id`、`downstream_key_id`、可选 `prompt_cache_key`、`requested_model`、`resolved_model`、`upstream_id`、`upstream_model`、`phase`、`started_at`、`ttft_ms`、`attempt_count`、`request_bytes`、`response_bytes`、`request_bytes_downstream`、`request_bytes_decoded`、`request_bytes_upstream`、`request_content_encoding_downstream`、`request_content_encoding_upstream`、`request_compression_algorithm`、`request_compression_mode`、`request_compression_level`、`request_body_rewritten`、`response_bytes_upstream`、`response_bytes_decoded`、`response_bytes_downstream`、`response_content_encoding_upstream`、`response_content_encoding_downstream`、`response_compression_mode`、`egress_mode`、`egress_proxy_id` 与 `error_class`。`phase` 只允许 `queued`、`requesting`、`responding`；`request_bytes`/`response_bytes` 是当前观测值，可能继续增长。

```json
{
  "instance_id": "0193f0c2-7b1a-7c3e-9f00-000000000002",
  "captured_at": "2026-11-21T10:00:00Z",
  "overflow": 0,
  "active": [
    {
      "request_id": "req_0193f0c2-7b1a-7c3e-9f00-000000000005",
      "instance_id": "0193f0c2-7b1a-7c3e-9f00-000000000002",
      "downstream_key_id": "0193f0c2-7b1a-7c3e-9f00-000000000003",
      "prompt_cache_key": null,
      "requested_model": "gpt-5",
      "resolved_model": "gpt-5",
      "upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000004",
      "upstream_model": "gpt-5-2026-xx",
      "phase": "responding",
      "started_at": "2026-11-21T09:59:59Z",
      "ttft_ms": 420,
      "attempt_count": 1,
      "request_bytes": 2048,
      "response_bytes": 0,
      "request_bytes_downstream": 2048,
      "request_bytes_decoded": 6144,
      "request_bytes_upstream": 2048,
      "request_content_encoding_downstream": "gzip",
      "request_content_encoding_upstream": "gzip",
      "request_compression_algorithm": "gzip",
      "request_compression_mode": "passthrough",
      "request_compression_level": null,
      "request_body_rewritten": false,
      "response_bytes_upstream": null,
      "response_bytes_decoded": null,
      "response_bytes_downstream": 0,
      "response_content_encoding_upstream": null,
      "response_content_encoding_downstream": null,
      "response_compression_mode": null,
      "egress_mode": "direct",
      "egress_proxy_id": null,
      "error_class": null
    }
  ]
}
```

该端点不写 spool、不持久化、不改变配置 revision 或用量终态合同；超出上限时保留最近 200 条并递增 `overflow`。控制面每 500ms 拉取每个声明 `live_snapshot` 的实例，按 `request_id` 做差量后广播；快照中消失且没有终态事件的记录标记为未知并在 5 秒后移除。

### 会话亲和内部端点

只有声明 `conversation_affinity` 的核心参与下列端点；完整字段、CAS 规则与存储见 [`specs/conversation-affinity/contracts/affinity.md`](./specs/conversation-affinity/contracts/affinity.md)。

- `POST /internal/v1/affinity/resolve`：只读查询一个原始 `(downstream_key_id, prompt_cache_key, resolved_model_id)` 的 fallback 与精确桶。请求/响应上限 8 KiB，core 端超时默认 500ms。
- `POST /internal/v1/affinity/observe`：上报一次完整终态成功。控制面按 `(epoch, generation)` CAS；拒绝时返回当前快照供 core 覆盖缓存。observe 的 `request_id` 是 core 为本次 observation 生成的幂等标识，不得复用下游客户端 `x-request-id`；控制面可接受 1–128 字符并派生内部存储键。core 必须以有界异步队列发送（默认 4,096 条/4 MiB），不得阻塞请求；失败或队列满时丢弃并计数，不做无限重试。
- `GET /internal/v1/affinity/snapshot?cursor=&limit=`：预热只读快照；每页最多 1,000 个亲和键、响应最多 16 MiB；人工 fallback 优先，自动桶按 `last_used_at` 降序。预热只填充带精确桶的会话-模型条目，纯 fallback 保持惰性；总预算 5 秒、单页传输超时 2 秒，失败按指数退避重试并在恢复后继续，不阻塞 readiness。
- `PUT /internal/v1/affinity/invalidate`：控制面只向正在服务且声明 `conversation_affinity` 的实例推送部分键或 `clear_all` 失效；请求体最多 64 KiB，超时 2 秒，最多尝试 3 次（2 次重试）；core 在配置 `affinity_manual_epoch` 变化时也必须清空缓存。

控制面只对声明该能力的实例下发 `features.conversation_affinity=true`；未声明的实例收到 `false`，继续按原有稳定候选顺序服务。功能关闭时 core 保留缓存但停止使用/更新、预热与亲和 observe；chat/responses 用量事件仍记录 `affinity_source=disabled`，不参与亲和的 images/embeddings 保持 `null`。

### 无版本健康检查

- `GET /healthz`：进程存活；排水中仍返回 200。
- `GET /readyz`：配置已加载且未排水。

## 配置对象

```json
{
  "protocol_version": 1,
  "config_schema_version": 3,
  "instance_id": "0193f0c2-7b1a-7c3e-9f00-000000000002",
  "revision": 43,
  "issued_at": "2026-11-21T09:00:00Z",
  "features": {
    "chat_completions": true,
    "responses": true,
    "embeddings": true,
    "status_rewrite": true,
    "stream_usage_injection": true,
    "http_compression": true,
    "egress_proxy": false,
    "images": false,
    "conversation_affinity": true
  },
  "affinity_manual_epoch": 7,
  "downstream_keys": [],
  "models": [],
  "upstreams": [],
  "egress_proxies": [],
  "upstream_models": [],
  "retry": {},
  "status_rewrite": {
    "schema_version": 1,
    "policy_source": "file",
    "policy_hash": "sha256:...",
    "enabled": true,
    "rules": [],
    "never_rewrite": { "statuses": [400, 401, 403, 404, 409, 422], "after_commit": true }
  },
  "usage": {},
  "limits": {}
}
```

### HTTP 压缩字段

声明 `features.http_compression=true` 的核心才会收到以下字段。`request_compression_level` 是全局默认级别；`upstreams[].request_compression_algorithm` 是控制面为每个上游解析后的有效算法，缺失表示按 `identity` 处理。快照不携带下游覆盖或全局算法行。

```json
{
  "features": { "http_compression": true },
  "request_compression_level": "balanced",
  "upstreams": [
    { "id": "0193f0c2-7b1a-7c3e-9f00-000000000004", "request_compression_algorithm": "gzip" }
  ]
}
```

完整字段和默认值以 [`schemas/config.schema.json`](./schemas/config.schema.json) 为准。`models` 是全局模型；`upstream_models` 是显式能力关系；第二期配置可以增加 `model_routes`、`upstream_policies` 和 `egress_proxies`；上游目录、报价批次、价格修订、第三方代理协议、代理服务器地址和代理凭据不进入 core 配置。`upstreams[].base_url` 的规范格式不含隐式版本段。历史配置末尾带 `/v1` 时，core 只规范化末尾版本段后再按 [`upstream-http.md`](./upstream-http.md) 追加下游路径。

### 上游出站策略字段

管理员保存过覆盖值（`allow_insecure` 为 `true` 或 `false`）时，快照携带可选对象 `upstream_egress`；缺失表示 core 沿用部署环境变量 `CORE_ALLOW_PRIVATE_UPSTREAMS`。`allow_insecure=false` 用于在部署环境变量为 `true` 时强制严格策略。对象存在时 `features.upstream_insecure_egress` 必须为 `true`，控制面只向声明该能力的 core 发布。

```json
{
  "features": { "upstream_insecure_egress": true },
  "upstream_egress": { "allow_insecure": true }
}
```

`allow_insecure=true` 允许 `http` 与 RFC1918、loopback、IPv6 ULA 目标，仍拒绝 link-local、云元数据、CGNAT、unspecified、multicast 与广播地址。策略只作用于模型上游，不改变代理订阅抓取。

### 出站代理字段（第二期）

启用出站代理时，配置快照只包含内部 SOCKS5 端点、出站代理 ID、启用状态与上游侧的选择策略；core 只持有 `egress_proxies[].endpoint`，不持有第三方代理协议、服务器地址或凭据。控制面必须保证 `endpoint` 指向本项目 Xray 单例的 SOCKS5 入站。

```json
{
  "features": { "egress_proxy": true, "egress_proxy_pool": true },
  "egress_proxies": [
    { "id": "0193f0c2-7b1a-7c3e-9f00-000000000008", "endpoint": "socks5h://xray:15001", "enabled": true },
    { "id": "0193f0c2-7b1a-7c3e-9f00-000000000009", "endpoint": "socks5h://xray:15002", "enabled": true }
  ],
  "upstreams": [
    { "id": "0193f0c2-7b1a-7c3e-9f00-000000000004", "wire_protocol": "openai_chat_completions", "egress_proxy_ids": ["0193f0c2-7b1a-7c3e-9f00-000000000008", "0193f0c2-7b1a-7c3e-9f00-000000000009"], "egress_selection": "load_balance" }
  ]
}
```

`upstreams[].wire_protocol` 为空或缺失表示沿用下游端点协议；非空时必须是 `openai_chat_completions` 或 `openai_responses`，并要求快照 `features.protocol_conversion` 为 `true`。控制面不得向未声明该能力的核心发送非空值。

`upstreams[].egress_proxy_ids` 为空或缺失，表示该上游从未绑定成员、按直连发送；因成员全部退役而变空的池不是直连，也不得发布为空数组，发布前必须整条省略（见下一条）。非空时每一项必须引用同一快照中的 `egress_proxies[]`。`upstreams[].egress_selection` 取 `sticky`、`lru`、`load_balance`，缺省 `sticky`：`sticky` 以上游为作用域，选定后保持，直到该成员连续 2 次代理侧失败或该成员不再可用；`lru` 以上游为作用域，每条请求取最久未用的可用且不在冷却的成员；`load_balance` 以 `(上游, 亲和键)` 为作用域，该键尚无选择时取最久未用的可用且不在冷却的成员，之后保持，直到该成员连续 2 次代理侧失败或该成员不再可用；三者都按成员最近使用时间挑起点，并列按稳定 ID 兜底，不允许权重、手工顺序或评分；`egress_proxy_ids` 是无序集合，core 不得把数组顺序当作优先级。池内没有任何启用成员时，上游不进入候选；成员全部在冷却时，该上游仍对 `/v1/models` 可见，但转发前门控会以 `proxy_cooling` 排除它，若因此没有任何候选则返回 `503 no_upstream_available`；core 不得回退直连或改用池外代理。未声明 `egress_proxy_pool` 的核心接收的是单值等价形状 `upstreams[].egress_proxy_id`，只在池大小为 1 时可用。

配置中的未知字段必须忽略；但核心声明为安全或路由语义的字段不能被静默忽略。缺失的可选字段使用文档默认值。未知的必填枚举值、未知的认证方式、未知的路由匹配类型、引用不存在的上游、重复 ID、非法 URL、负数 token/超时都必须拒绝。

## 严格校验规则

控制面和核心都执行下列校验。JSON 解析、字段类型、信封结构和 Content-Type 错误返回 `400 malformed_request`；字段语义、范围、引用完整性和重复 ID 错误返回 `422 validation_failed` 并带字段路径；超过请求体上限或批次条数上限返回 `413 payload_too_large`。

### 信封与通用

- JSON 必须是对象；`protocol_version` 必须匹配路径主版本。
- `message_id`、`event_id` 必须是 UUIDv7；`request_id` 是 1 到 128 字符的关联字符串，允许客户端复用；`instance_id`、`downstream_key_id`、`upstream_id` 必须是配置中的规范 UUID。不得使用 `key_...`/`up_...` 等展示前缀作为线上 ID。
- 同一标识在路径、请求头和请求体中出现时，必须逐字节一致：`instance_id`（路径/`X-Token-Ne-Instance-Id`/body）、`revision`（`X-Token-Ne-Config-Revision`/body）、`batch_id`（`Idempotency-Key`/payload）。不一致返回 `400`，不得应用配置或去重。
- `sent_at`、`occurred_at` 必须是 UTC RFC3339；未来时间超过 5 分钟拒绝。
- 字符串长度：模型名 256、端点 256、错误消息 1024、名称 128、`prompt_cache_key` 256（由生产方去除首尾空白、空串归一化、截断）。
- 数值：token 非负且不超过 `i64`；耗时非负且不超过 24 小时；权重 0 到 10000。
- 重复 ID：同一批次内重复 `event_id` 拒绝；配置内重复 Key/上游 UUID/`model_id`/能力关系拒绝。

### 配置

- `instance_id` 必须与路径、`X-Token-Ne-Instance-Id` 和请求体中的值逐字节一致。
- `revision` 必须大于已应用 revision；相同且请求体字节与已应用版本完全一致返回 `200`（幂等重放），相同但内容不同返回 `409 stale_revision`，更低返回 `409 stale_revision`。比较不依赖可选签名；核心保留已应用 revision 的原始字节或 SHA-256。
- `config_schema_version` 必须在核心声明的范围内。
- `features.status_rewrite` 必须与 `status_rewrite.enabled` 一致，冲突时返回 `422`。其余能力标记中只有 `model_name_routing`、`upstream_model_policy`、`egress_proxy`、`egress_proxy_pool`、`images`、`http_compression`、`image_attempt_budget`、`conversation_affinity` 和 `upstream_insecure_egress` 与配置字段或核心能力绑定对应关系，见下几条；`chat_completions`、`responses`、`embeddings`、`stream_usage_injection` 不与配置字段绑定对应关系。`http_compression` 为 false 时快照不得携带 `request_compression_level` 或任一 `upstreams[].request_compression_algorithm`。控制面不得向未声明能力的核心发送依赖该能力的配置。
- 第二期配置用 `features.model_name_routing` 标记 `model_routes`，用 `features.upstream_model_policy` 标记 `upstream_policies`。`upstream_models[]` 出现重复 `(upstream_id, upstream_model_id)` 时，快照只能发布给在 `/meta` 声明 `upstream_multi_binding` 的核心；控制面在发布前拒绝未声明该能力的核心。对应数组非空时 feature 必须为 `true`；feature 缺失或为 `false` 时数组必须缺失或为空。标记和配置不符返回 `422`。JSON Schema 之后的语义校验还必须检查 policy 的 `upstream_id` 唯一性、全部引用存在性，以及路由 `glob` 模式和 policy 两个列表的受限 Glob 语法；Glob 仅允许 `*` 与 `?` 作为通配符，区分大小写，拒绝方括号、花括号、反斜线和控制字符。路由与策略对象拒绝未知字段。
- 第二期配置用 `features.egress_proxy` 标记 `egress_proxies` 与上游绑定，用 `features.egress_proxy_pool` 标记池形状。`egress_proxies` 非空或任一上游绑定非空代理时 `egress_proxy` 必须为 `true`；`upstreams[].egress_proxy_ids` 非空时还必须把 `egress_proxy_pool` 置为 `true`。feature 缺失或为 `false` 时对应字段必须缺失、为空或为 `null`：没有 `egress_proxy_pool` 的实例，`egress_proxy_ids` 必须缺失或为空数组，且不得携带 `egress_selection`（必须缺失，不接受 `null`）。`upstreams[].egress_selection` 非空时要求 `egress_proxy` 与 `egress_proxy_pool` 都为 `true` 且该上游 `egress_proxy_ids` 非空；空池、单值形状携带策略同样非法。快照内部 feature 与字段不一致由核心返回 `422 validation_failed`，路径指向 `egress_proxies`、`upstreams[<index>].egress_proxy_id`、`upstreams[<index>].egress_proxy_ids` 或 `upstreams[<index>].egress_selection`。
- `upstream_egress` 是增量可选对象，只允许 `allow_insecure` 布尔值并拒绝未知字段；存在时 `features.upstream_insecure_egress` 必须为 `true`。缺失时 core 使用部署环境变量；控制面不得向未声明该能力的核心发布该字段。
- 控制面不得向未在 `/meta` 声明 `egress_proxy` 的核心发送含代理绑定的快照：绑定代理的上游必须连同其 `upstream_models`、`model_routes` 与 `upstream_policies` 关系从该实例的快照中省略，不能把绑定置空后保留该上游。未声明 `egress_proxy_pool` 的实例只接收池大小为 1 的等价单值形状 `upstreams[].egress_proxy_id`；池大小大于 1 的上游必须整条省略，不能降级为单代理或直连。只要部署中存在绑定代理的上游，该核心就不能获得正权重并记录原因。控制面在发布前断言未声明 `egress_proxy` 的实例快照中 `egress_proxies` 为空、所有 `upstreams[].egress_proxy_id` 与 `upstreams[].egress_proxy_ids` 为空且不携带 `egress_selection`，违反时以 `409 unsupported_feature` 拒绝发布；旧核心不认识该字段，不能依赖它自行拒绝或回退直连。
- `features.conversation_affinity=true` 只允许用于在 `/meta` 声明 `conversation_affinity` 的实例；未声明能力的实例必须收到 `false`。`affinity_manual_epoch` 为非负整数，缺失按 `0`；它只在人工绑定、清除 fallback 与完整 reset 时推进，自动绑定不得改变它。`affinity_preferences` 是增量可选对象，包含 `last_resort_max_context_tokens` 与 `standard_max_context_tokens`，均为 10000–10000000 的整数，只在 `features.conversation_affinity=true` 时携带；缺失时核心保持功能引入前的行为（兜底总是让位、普通不升主力）。这些字段都是增量可选字段，不改变 `config_schema_version`；旧核心忽略它们。
- `egress_proxies[].id` 必须唯一，且 schema 与语义校验都要求规范小写 UUID（`format` 在此仅作注解，因此必须带 pattern）；`endpoint` 只允许 `socks5h://<host>:<port>`，主机部分为 DNS 名或带方括号的 IP 字面量，不能包含用户名、密码、路径、查询或片段；对象拒绝未知字段。出站代理总数只由控制面分配的入站端口范围约束，schema 不设固定上限。核心必须以远端 DNS 语义连接该 SOCKS5 端点，不能预先解析上游域名。`enabled` 是控制面计算后的有效路由资格：管理员启用、`source_state=active`，且运行态为 `ready`，或处于 `swapping` 且路由指向已存在出站时为 `true`；`pending`、`degraded`、`missing` 或禁用时为 `false`。控制面应保留仍被上游引用的非退役不可用出站代理项，避免悬空引用；运行态恢复后通过新 revision 将 `enabled` 置回 `true`。退役成员不入快照，见下一条。
- `upstreams[].egress_proxy_ids` 非空时必须逐项引用同一快照中的 `egress_proxies[]`，否则返回 `422`；`upstreams[].egress_proxy_id` 非空时也必须引用同一快照中的 `egress_proxies[]`，否则返回 `422`；`egress_proxy_ids` 非空时不得同时携带非空 `egress_proxy_id`，两种形状互斥，违反时返回 `422` 并指向 `upstreams[<index>]`。池内成员全部禁用或不可用的上游可以留在配置中，但不得进入候选；core 不得把缺失、禁用或不可用的成员降级为直连，也不得改用池外代理。`egress_proxies` 是快照的完整函数，省略某项表示当前没有上游绑定该代理，不能沿用上一份快照；仍被绑定的不可用出站代理必须保留并设置 `enabled=false`。已退役的成员是例外：它释放了入站端口，发布前 MUST 从每个池中摘除，不得保留为 `enabled=false`；摘除后池为空的上游 MUST 连同 `upstream_models`、`model_routes` 与 `upstream_policies` 整条省略，空池不得解释为直连。
- `upstreams[]` 继续允许未知字段以保持前向兼容，因此 `egressProxyIds` 之类的拼写错误不会被 JSON Schema 拒绝，而会被当作直连语义。控制面在生成快照前必须按封闭字段集校验上游对象并拒绝这类键；core 只承认 `egress_proxy_id`（单值形状）、`egress_proxy_ids` 与 `egress_selection`（池形状）。
- `upstreams[].tier` 在 schema 3 必填，只允许 `primary`、`standard`、`last_resort`、`blocked`、`disabled`；快照的 `upstreams[].enabled` 必须等于该档位是否可路由（`primary`/`standard`/`last_resort` 为 `true`，`blocked`/`disabled` 为 `false`）。schema 2 快照不得携带 `tier`；控制面只在全部上游为 `standard`/`disabled` 时向 schema 2 核心发布等价快照，否则该核心保持权重 0。
- `upstreams[].wire_protocol` 只允许 `openai_chat_completions` 或 `openai_responses`；非空时 `features.protocol_conversion` 必须为 `true`。未声明该能力的核心不得收到非空值。
- `upstreams[].image_max_attempts` 只影响图像端点：图像请求用它替代 `retry.max_attempts` 作为同一候选的尝试上限，并沿用同一快照的 `retry.retry_statuses` 作为可重试状态判定。只有声明 `image_attempt_budget` 的实例才能收到大于 `1` 的值（`features.image_attempt_budget=true`）；能力缺失或为 `false` 时快照必须把该值置为 `1` 或不携带，快照内 feature 与字段不一致由核心返回 `422 validation_failed`，路径指向 `upstreams[<index>].image_max_attempts`。存在未声明该能力的服务中实例时，控制面拒绝写入大于 `1` 的值（管理 API 返回 `409 core_feature_unavailable`）；管理 API 的更新不保留旧值，省略或为 `null` 返回 `422 validation_failed`，创建时省略按 `1`。该字段是不改变 `config_schema_version` 的增量可选字段。
- `upstreams[].base_url` 默认必须是 `https`，规范格式不含隐式版本段，不能包含用户名/密码、查询或片段；严格策略拒绝 loopback、link-local、私网、云元数据、CGNAT、unspecified、multicast 与广播地址。`upstream_egress.allow_insecure=true` 时允许 `http` 与 RFC1918、loopback、IPv6 ULA，仍拒绝 link-local、云元数据、CGNAT、unspecified、multicast 与广播地址。`config.schema.json` 只在显式 `allow_insecure=false` 时收紧 `https`；缺失字段的严格性由 core 按部署默认值校验。历史末尾 `/v1` 后缀由 core 兼容剥离。
- `upstreams[].auth_style` 只允许 `bearer`、`api_key`；未知值拒绝。
- `models[].model_id` 非空且全局唯一；不接受任何上游命名或映射字段；`kind` 可选，只允许 `chat` 或 `image`，缺省按 `chat` 处理，只用于端点适配、`/v1/models` 过滤与能力判断；计费字段为非负数或 `null`；`shutdown_date` 为 `date` 或 `null`；`created_at` 为 Unix 秒整数或 `null`，用于 `/v1/models` 的 `created`。
- `upstream_models[]` 的 `(upstream_id, model_id)` 必须唯一，`(upstream_id, upstream_model_id)` 可被多条绑定复用；引用必须存在；`upstream_model_id` 非空且不超过 256 字符。
- `model_routes[]` 的 `match_type` 为 `exact` 或 `glob`，目标和上游引用必须存在。`glob` 的 `pattern` 使用与承接策略相同的受限 Glob（`*`、`?` 通配，区分大小写，方括号、花括号、反斜线和控制字符拒绝）。每条规则带作用域与作用域内顺序 `position`：核先按 `upstream_id` 升序逐个尝试上游作用域（各自按 `position`，第一条命中即锁定该上游），全部未命中再按全局作用域顺序尝试，最后按系统模型 ID 兜底；第一条命中即生效。不设 `pattern` 唯一性或重叠约束，重复规则由顺序决定；`pattern` 等于系统模型 ID 也不算冲突。同一作用域内的 `position` 必须唯一。
- `upstream_policies[]` 按 `upstream_id` 唯一，`default_action` 取 `allow` 或 `deny`。两个列表分别校验受限 Glob 语法及去重。发布方必须为每个存在策略行的上游导出一条策略；快照是控制面当前状态的完整函数，省略某个上游的策略表示该上游当前没有策略，核心不得沿用上一份快照中的策略，也不得继续沿用已清空的黑名单。没有策略行的上游等价于 `default_action=allow` 且两个列表为空。
- 模型启用不代表有候选；候选只来自启用的 `upstream_models`。
- `downstream_keys[].sha256` 必须是 64 位十六进制；同一个哈希不能重复；`allowed_models` 为空表示无模型，`["*"]` 表示全部。
- `retry.max_attempts` 1 到 10；`retry.retry_statuses` 只允许已知 HTTP 状态。
- `upstreams[].image_max_attempts` 1 到 10；缺失按 `1`。
- `status_rewrite.schema_version` 必须是控制面支持的策略版本。
- `status_rewrite.rules[].match` 至少包含 `upstream_status` 或 `error_class` 之一；`upstream_status` 只允许 `408`、`429` 和 `5xx`；`error_class` 只允许协议定义的错误分类，但 `upstream_soft_error` 在响应结束后才结算，不得用于状态码改写匹配；`committed` 必须为 `false`，`retry_exhausted` 必须为 `true`。
- `status_rewrite.rules[].id` 必须唯一；`response.status` 只允许 5xx。若它出现在同一规则的 `match.upstream_status` 中，只允许完全相同的 5xx identity mapping（例如 `503 -> 503`），用于附加 `retryable`/`Retry-After` 元数据；其他重叠或跨状态映射拒绝。`response.code`、`message`、`preserve_retry_after`、`default_retry_after_seconds` 必须通过类型和范围校验。
- `status_rewrite.never_rewrite.after_commit` 必须为 `true`；`never_rewrite.statuses` 必须包含 `[400, 401, 403, 404, 409, 422]`；它匹配上游状态并只约束规则，不覆盖 401/403→502 等固定映射。规则不能覆盖这两项，不满足返回 `422`。
- `status_rewrite.policy_source` 只允许 `file`、`db`、`default`；`policy_hash` 用于追踪策略版本。
- `usage.spool.max_bytes`、`segment_bytes`、`max_age_hours` 在安全范围内；`max_bytes >= segment_bytes`。

### 用量事件

- `event_id` 唯一；`request_id` 只用于关联，同一 `request_id` 可以对应多个 `event_id`（客户端复用 `x-request-id` 时）。控制面不得因 `request_id` 冲突丢弃事件；`request_id` 上只建普通索引。
- `payload.core_instance_id` 必须与每条事件的 `core_instance` 逐字节一致；不一致返回 `422` 并定位到 `events[<index>].core_instance`。
- `outcome` 只允许 `success`、`upstream_error`、`local_error`、`client_disconnected`、`aborted`。
- `client_disconnected` 只表示客户端在上游终态事件（chat 的最终 usage 块或 `[DONE]`、responses 的 `response.completed`/`response.incomplete`；images 不判定终态）之前断开；终态事件之后的下游关闭按 `success` 记录；若请求或注入了 `stream_options.include_usage` 的 Chat 流式上游已出现至少一个 SSE `data:` 事件并正常结束，但仍未返回 usage，则记 `upstream_soft_error`。Responses 上游和未出现 SSE 事件的 2xx 响应不触发该判定。
- `attempt_count` 0 到 10；`outcome=local_error` 且未发起任何上游尝试时允许 0，其余情况至少为 1。`error_message` 最多 1024 字符，仅错误结果非空。
- `error_class` 只允许 `connect_error`、`dns_error`、`tls_error`、`first_byte_timeout`、`idle_timeout`、`upstream_http_error`、`upstream_stream_error`、`upstream_soft_error`、`local_validation_error`、`client_disconnected`、`aborted`、`unknown`，或空值。
- `http_status` 100 到 599 或空。
- `resolved_model` 可空但非空时至少包含一个字符；存在时表示名称路由后的全局 Model ID，由生产该事件的核心按自己应用的快照写入。第一期和本地模型错误事件可以省略；第二期成功解析且选中上游的事件必须记录 `requested_model`、`resolved_model`、`upstream_model` 和 `upstream_id`。控制面不得因 `resolved_model` 不是当前配置中的 Model ID 而拒绝或丢弃事件：控制面不对当前配置重新解析；未知 ID 若仍有价格时间轴覆盖该事件时刻则照常计价，只有时间轴缺失或该时刻落在空洞时才记录告警；费用在时间轴缺失、该时刻落在空洞，或覆盖区段缺少必需费率时保持为 `null`。`resolved_model` 非空时费用模型归属仍只认它，只有为空才使用 `requested_model`。
- `egress_mode` 只允许 `direct` 或 `proxy`。第二期成功路由并选中上游的事件必须记录 `egress_mode`（`proxy` 时同时记录 `egress_proxy_id`）；schema 与摄入只对第一期事件和未发起任何尝试的本地错误事件容忍省略。`egress_mode=proxy` 时 `egress_proxy_id` 必须为非空 UUID；`direct` 时必须缺失或为 `null`；`egress_proxy_id` 非空时 `egress_mode` 必须为 `proxy`。该对字段记录产生终态的那次尝试的出口：同一请求跨直连与代理候选重试时只记录终态尝试的出口，控制面不得据此推断所有尝试都未经直连。`attempt_count=0` 且未发起任何上游尝试的本地错误事件必须同时省略这两个字段；schema 与摄入校验都拒绝这类事件携带出站归因。出站代理 ID 是历史归因，不要求仍存在于当前配置；删除出站代理或改绑不重写历史事件。控制面不得因未知 `egress_proxy_id` 拒绝或丢弃事件，只记录告警。
- `affinity_source` 可空，非空时只允许 `fresh`、`exact`、`manual`、`fault_failover`、`temporary_failover`、`tier_preference`、`disabled`。`affinity_epoch` 是可空非负整数，`affinity_generation` 是可空正整数；`affinity_generation` 非空时 `affinity_epoch` 必须非空，且 `affinity_source` 必须为 `exact`、`manual`、`fault_failover`、`temporary_failover` 或 `tier_preference`。`disabled` 时 `affinity_epoch` 与 `affinity_generation` 必须为空；`fresh` 时 `affinity_generation` 必须为空，但可携带 `affinity_epoch` 作为观察令牌。`affinity_upstream_id` 可空 UUID，表示首次尝试的绑定目标；非空时 `affinity_source` 必须为 `exact`、`manual` 或 `temporary_failover`，`fresh`、`fault_failover`、`tier_preference` 与 `disabled` 时必须为空；`attempt_count > 0` 且来源为 `exact`、`manual` 或 `temporary_failover` 时必须非空。亲和字段缺失或旧核心未产生时为空。
- `input_tokens + output_tokens` 与 `total_tokens` 不一致时，以明细为准并记录告警。
- `cached_input_tokens`、`cache_write_tokens`、`audio_input_tokens` 是输入明细：包含在 `input_tokens` 内时按子集计费；三者之和大于 `input_tokens` 时视为独立计数（部分 OpenAI 兼容网关按上游原语义上报），控制面按总和计费并记录告警，不因此拒绝事件。核心必须先把 Anthropic 形状的 `input_tokens`（不含 `cache_read_input_tokens`/`cache_creation_input_tokens`）归一化为包含这些明细的总量，再上报。`audio_output_tokens`、`reasoning_tokens` 与 `output_tokens` 同理。
- `ttft_ms` 由核心保证：`stream=false` 时必须为空；`stream=true` 时可为空（未观测到语义增量）。控制面只校验此可观察约束。
- `duration_ms`、`ttft_ms`、`attempt_ttfb_ms`、`attempt_duration_ms` 是两组测量区间，不是“上游/下游”两侧的对应物：无前缀字段从请求进入网关起算，带 `attempt_` 前缀的两个延迟字段从产生终态的那次上游尝试起算。`ttft_ms` 止于下游收到首个语义增量，`attempt_ttfb_ms` 止于上游首字节。`attempt_ttfb_ms` 为空表示终态尝试在收到上游响应头前失败（连接、DNS、TLS、首字节超时或请求整体 deadline 中止），或事件根本没有发起上游尝试（`attempt_count=0`）；非流式请求也可以有值。
- `upstream_ttfb_ms` 与 `upstream_duration_ms` 是 `attempt_ttfb_ms` 与 `attempt_duration_ms` 的兼容别名。核心在同一事件中双写两套字段且值相等；控制面优先 `attempt_*`，只收到旧字段时按旧字段摄入，两者同时存在且不相等返回 `422`。旧字段在主版本提升时删除。
- `rewritten_code` 可空，非空时不超过 128 个字符，记录状态改写规则产出的下游错误码；透传响应、固定本地映射与旧 Core 为 `null`，`outcome=success` 时必须为空。
- `reasoning_effort` 可空，非空时不超过 64 个字符，记录客户端请求的思考等级；旧 Core 与未声明该字段的请求为 `null`。
- `status_rewritten_from` 在存在真实上游 HTTP 状态且该状态与 `http_status` 不同时非空，覆盖改写规则命中以及 `401`/`403`、编码/协议错误、`1xx`/`3xx` 映射为 `502` 的本地合成状态；非空时 `http_status` 必须与它不同且在 100 到 599 之间。`error_class` 为 `connect_error`、`dns_error`、`tls_error`、`first_byte_timeout`、`idle_timeout`、`local_validation_error`、`aborted` 时必须为 `null`；控制面不重新执行改写策略。

## 兼容规则

同一主版本内：

- 只允许新增可选字段、非安全枚举值和能力标记；安全、路由、认证枚举的新值必须由能力标记显式协商，控制面不得向未声明该能力的核心发送。
- 不删除、不重命名、不改变字段类型、不复用字段含义。
- 消费方必须忽略未知对象字段；未知数组元素类型按 `422` 拒绝，避免静默跳过路由。
- 未知枚举值：
  - 行为/展示类字段：映射为 `unknown` 并告警。
  - 认证、路由、安全、状态码改写类字段：拒绝，避免按错误语义运行。
- 新增 `error_class` 值必须由控制面先接受、核心后发送：控制面对未知 `error_class` 返回 `422`，核心把可隔离的 `422` 视为永久丢弃，旧控制面配新核心会丢掉相关用量事件。
- 新增字段必须有安全默认值，旧核心不配置时行为不变。
- 路由、策略和出站代理字段没有安全的“忽略”默认，因此必须由能力协商保护。
- 不支持 `egress_proxy` 的核心不得接收 `egress_proxies` 或非空绑定；不支持 `egress_proxy_pool` 的核心只接收池大小为 1 的单值等价形状，不得接收非空 `egress_proxy_ids` 或 `egress_selection`。当部署中存在绑定代理的上游时，该核心不能获得正权重。
- 控制面可以给旧核心发送新配置，但必须去掉旧核心不支持的字段或保持默认；不能依赖旧核心理解新语义。
- 核心不能假设控制面一定发送最新字段；缺失字段按默认值处理。

版本升级：

- 破坏性变更提升 `protocol_version` 主版本，新增 `/internal/v2/...`。
- 控制面在迁移期同时服务 v1 和 v2，直到所有核心升级。
- 核心启动时通过 `/internal/v1/meta` 声明能力和 schema 范围；控制面拒绝不兼容实例。
- 配置 schema 与协议版本独立；新增配置字段只提升 schema 次版本或保持同一主版本，按上述增量规则处理。
- 废弃字段先在文档标记，再保持至少一个发布周期的兼容读取；第一期不做删除。

## 错误格式

```json
{
  "protocol_version": 1,
  "error": {
    "code": "validation_failed",
    "message": "upstreams[0].base_url must be https",
    "request_id": "req_0193f0c2-7b1a-7c3e-9f00-000000000005",
    "retryable": false,
    "details": [
      { "path": "upstreams[0].base_url", "reason": "scheme must be https" }
    ]
  }
}
```

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `malformed_request` | JSON/信封/Content-Type 错误 |
| 401 | `unauthorized` | Token 缺失或错误 |
| 404 | `unknown_instance` | 实例未登记 |
| 409 | `incompatible_version` / `stale_revision` | 协议/schema/revision 冲突 |
| 409 | `override_active` | 手动 override 存在，配置推送未应用 |
| 409 | `unsupported_feature` | 核心缺少控制面要求的能力 |
| 413 | `payload_too_large` | 超过请求体上限或批次条数上限 |
| 422 | `validation_failed` | 字段或语义校验失败 |
| 429 | `backpressure` | 并发或背压限制；带 `Retry-After` |
| 500 | `internal_error` | 控制面内部错误 |
| 503 | `storage_unavailable` | 控制面摄入存储不可用；核心保留 spool 并重试 |

## 重试与幂等

- 配置拉取：`ETag`/`If-None-Match`；revision 不前进不重复应用。
- 配置推送：控制面按 revision 幂等；超时重试同一 revision 且内容一致时，核心返回 `200` 和已应用 revision；内容不同返回 `409 stale_revision`。
- 用量：`event_id` 是唯一幂等键；`batch_id` 用于批次重试；`202` 表示事件已持久写入控制面摄入存储（PostgreSQL 已提交），不是内存接受。
- 心跳：幂等覆盖，不累积状态。
- 核心对 `429`/`503` 保留 spool 并按 `Retry-After` 退避；`413` 缩小批次后重试；`422` 按 `details[].path` 隔离单条无效事件并推进处理位点；`400`/`401`/`404` 不推进位点并告警，`401`/`404` 同时使实例 readiness 失败。
- 控制面对核心 5xx/超时重试 3 次，指数退避 1s、2s、4s；仍失败则标记实例不可用并阻止切换。

## 观测

- 控制面指标：`token_ne_protocol_requests_total{role="control",endpoint,code}`、`token_ne_protocol_validation_failures_total{field}`、`token_ne_protocol_version_skew_total{core_version,control_version}`、`token_ne_protocol_retries_total{endpoint,reason}`。
- 核心指标：`token_ne_protocol_requests_total{role="core",endpoint,code}`、`token_ne_core_config_apply_total{result}`、`token_ne_usage_send_total{result}`。
- 日志带 `request_id`、`instance_id`、`protocol_version`、`config_revision`；不记录 Token 和密钥。

## 测试

- Golden fixtures：v1 配置、用量批次、心跳、错误响应。
- 第二期 fixtures 增加包含模型路由、上游策略、出站代理和 `resolved_model` 的配置/用量样例，以及旧核心缺少能力时的 `unsupported_feature` 错误。价格修订归因由控制面摄入测试覆盖。
- 出站代理负例：feature 与字段不一致、重复代理 ID、池内重复成员、悬空成员引用、同一上游同时携带非空 `egress_proxy_id` 与非空 `egress_proxy_ids`、未声明 `egress_proxy_pool` 的实例收到池字段或多成员上游、带凭据/路径/非法端口的 endpoint、旧核心收到代理配置。单个成员禁用是合法配置，其断言是“其余成员继续产生候选且不回退直连”；池内成员全部禁用或不可用时上游不进入候选且不回退直连。
- 兼容测试：v1 控制面 × v1 核心；v1 控制面 × v2 核心；v2 控制面 × v1 核心。
- 校验负例：未知安全枚举、重复 ID、非法 URL、负数 token、超时范围、schema 不匹配。
- 模糊测试：未知字段、未知可选枚举、截断 JSON、超大字符串。
- 幂等测试：重复批次、重复配置 revision、控制面重启后由核心重放。
- 升级测试：v1/v2 同时在线，Caddy 只路由兼容实例。
