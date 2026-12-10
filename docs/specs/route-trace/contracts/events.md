# 路由轨迹事件契约

本文件固定 usage event 与 live SSE 载荷的增量。HTTP 读面见 `./http-apis.md`，存储见 `./db.md`。

## Usage event 增量

usage event v1 增加可选 `attempts[]` 与 `route_trace`，usage batch 增加可选顶层 `rejections[]`。旧 core 不发送时，控制面按 `null`/空数组处理，不得伪造；旧接收方忽略未知字段。

```json
{
  "attempts": [
    {
      "attempt_index": 1,
      "upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000004",
      "upstream_model": "gpt-5-2026-xx",
      "egress_mode": "direct",
      "egress_proxy_id": null,
      "started_at": "2026-12-08T12:00:00.120Z",
      "ttfb_ms": 380,
      "duration_ms": 5000,
      "http_status": 503,
      "error_class": "upstream_http_error",
      "error_code": "upstream_unavailable",
      "retry": false,
      "terminal": true
    }
  ],
  "route_trace": {
    "requested_model": "gpt-5-codex",
    "resolved_model": "gpt-5.1",
    "resolution": {
      "rule_id": "0193f0c2-7b1a-7c3e-9f00-000000000010",
      "scope": "global",
      "position": 3,
      "match": "glob",
      "decision": {
        "code": "affinity_exact_binding",
        "selected_candidate_order": 1,
        "selected_upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000004",
        "selected_upstream_model": "gpt-5-2026-xx",
        "tier": "primary",
        "binding_source": "automatic",
        "binding_generation": 7,
        "recent_success": true
      }
    },
    "affinity": {
      "source": "exact",
      "epoch": 4,
      "generation": 7,
      "target_upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000004",
      "binding_source": "automatic",
      "recent_upstreams": ["0193f0c2-7b1a-7c3e-9f00-000000000004"],
      "hard": false,
      "blocked": false
    },
    "candidates": [
      {
        "upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000004",
        "upstream_model": "gpt-5-2026-xx",
        "tier": "primary",
        "order": 1,
        "state": "available",
        "selected": true,
        "reason_code": "affinity_exact_binding"
      },
      {
        "upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000005",
        "upstream_model": "gpt-5-2026-xx",
        "tier": "standard",
        "order": 2,
        "state": "available",
        "selected": false,
        "reason_code": "no_affinity_binding"
      }
    ],
    "excluded": [
      {
        "upstream_id": "0193f0c2-7b1a-7c3e-9f00-000000000006",
        "upstream_model": "gpt-5-2026-xx",
        "reason": "policy_denied"
      }
    ],
    "truncated": false
  }
}
```

- `attempt_index` 从 1 开始且连续；每个请求 1–10 次。
- `started_at` 是尝试开始时间；`ttfb_ms`/`duration_ms` 未知时为 `null`。
- `http_status` 只在收到上游响应头时非空；传输失败为 `null`。
- `retry=true` 表示这次尝试之后确实发起了下一次尝试；终态尝试必须为 `false`。
- `terminal=true` 只允许出现在最后一次尝试，且其 `upstream_id`/`egress_mode`/`egress_proxy_id` 必须与终态事件一致。
- `route_trace.candidates` 是决策时候选顺序，不等同于尝试序列（尝试见 `attempts`）；`excluded` 是被资格过滤掉、从未进入尝试顺序的绑定。两者各最多 8 条；字符串最多 64 字符，`upstream_model` 最多 128。
- `resolution.decision` 记录首个候选的结构化选择依据；`selected_candidate_order` 指向 `candidates.order`。控制面 MUST 以 `code`、选中候选、规则、亲和字段、`recent_success` 与档位展示依据，MUST NOT 用自然语言段落替代这些字段。
- `candidates[].reason_code` 记录该候选相对首个候选的结构化比较代码；选中候选携带 `resolution.decision.code`，其余候选携带比较代码。
- `route_trace` 与 `attempts` 合并序列化后最多 8 KiB。`attempts` 的 1–10 条上限与各字段上限共同保证其单独不超过 8 KiB；合并超限时 core MUST 先裁剪 `candidates`、`excluded`、`resolution` 与 `affinity` 并置 `truncated=true`，必要时 MAY 丢弃 `route_trace`，但 MUST NOT 因轨迹字段拒绝终态记账行。

## 枚举

- `resolution.scope`: `upstream` | `global` | `model_id`
- `resolution.match`: `exact` | `glob` | `model_id`
- `route_trace.candidate.state`: `available` | `protocol_demoted`；记录快照只包含进入候选池的绑定，禁用、代理不可用与策略拒绝的绑定在 `excluded.reason` 中表达。`live.routing` 的重算候选仍可使用 `disabled` 与 `proxy_unavailable`。
- `resolution.decision.code`: `affinity_exact_binding` | `affinity_manual_binding` | `affinity_manual_fallback` | `affinity_fault_failover` | `affinity_last_resort_deferred` | `affinity_last_resort_excluded` | `affinity_tier_preference` | `affinity_recent_success` | `affinity_tier` | `affinity_hash` | `affinity_blocked` | `stable_order`
- `candidate.reason_code`: 选中候选为 `resolution.decision.code`；其余候选为 `no_affinity_binding` | `not_recent_success` | `lower_tier` | `hash_order` | `last_resort_deferred` | `stable_order_later` | `protocol_demoted`
- `excluded.reason`: `scope_excluded` | `policy_denied` | `binding_disabled` | `upstream_disabled` | `proxy_unavailable` | `protocol_mismatch` | `rate_limited`
- `attempt.error_class`: 与现有 usage event 的 `error_class` 同一封闭词表（`connect_error`、`dns_error`、`tls_error`、`first_byte_timeout`、`idle_timeout`、`upstream_http_error`、`upstream_stream_error`、`upstream_soft_error`、`local_validation_error`、`client_disconnected`、`aborted`、`unknown`）。`upstream_rate_limited` 是改写后的下游错误码，不是 `error_class`。
- `affinity.source`: 与现有 `affinity_source` 同一词表；没有亲和键或功能关闭时为 `null`。

## 能力与功能

- core `/meta` 的 `features` 数组增加 `route_trace`；配置快照用 `features.route_trace` 布尔键标记启用。
- 控制面功能 `routing.route_trace`：标准生命周期，显示名“路由轨迹”，默认 `true`，无依赖，无本地控件。
- 关闭时，控制面向声明能力的 core 发布 `features.route_trace=false`；core 停止上报 `attempts`/`route_trace`/拒绝事实。控制面保留已存事实，重新启用后恢复可见。
- 未声明 `route_trace` 的 core 继续服务；控制面不得要求其字段，也不得向其发布 `true`。
- 配置快照的 `usage` 增加 `rejection_budget_per_minute`（默认 60，范围 1–600）与 `rejection_burst`（默认 120，范围 1–1200）；控制面用 `REJECTION_BUDGET_PER_MINUTE` / `REJECTION_BURST` 配置，由 core 执行。

## 拒绝事实

转发前拒绝不进入 `usage_events`。core 在同一个 usage batch 的顶层 `rejections` 数组上报，控制面只写 `route_rejections`：

```json
{
  "rejections": [
    {
      "occurred_at": "2026-12-08T12:00:00.120Z",
      "request_id": "req_0193f0c2-7b1a-7c3e-9f00-000000000005",
      "downstream_key_id": "0193f0c2-7b1a-7c3e-9f00-000000000002",
      "requested_model": "gpt-5-codex",
      "endpoint": "/v1/chat/completions",
      "reason": "no_upstream_available",
      "detail": "affinity_target_unavailable",
      "http_status": 503
    }
  ]
}
```

- 每个 batch 最多 100 条拒绝；超出 `rejection_budget_per_minute` / `rejection_burst` 后，同一 `(minute, downstream_key, endpoint, http_status, reason)` 聚合为一行并置 `sampled=true`，`count` 累加；聚合桶不包含 `requested_model`，混合模型时该字段为 `null`。队列满时才丢弃。
- `reason` 使用稳定词表：`model_not_found`、`model_not_allowed`、`no_upstream_available`、`no_compatible_upstream`、`invalid_request`、`payload_too_large`、`feature_disabled`、`request_timeout`、`rate_limited`；`detail` 只放安全短文本，最多 256 字符且不得含 NUL。
- 控制面按 `(core_instance, request_id, occurred_at, reason)` 幂等；旧 core 不发送该数组，控制面不得伪造。
- 拒绝事实不进入用量、费用、请求 KPI 或上游归属。
- 例外：空候选池仍写入既有 `local_error` 终态用量行，同时写入一条拒绝事实；拒绝事实本身不进入用量、费用、请求 KPI 或上游归属。

## 实时载荷

`live.routing` 的 `RoutingDecision` 增加摘要字段：

```json
{
  "trace_source": "recorded",
  "candidate_count": 3,
  "first_retry_error": "upstream_http_error"
}
```

- `trace_source`: `recorded` | `recomputed` | `missing` | `closed`；功能关闭时 MUST 为 `closed`，优先于其他值；功能启用时，`recorded` 表示有记录快照，`recomputed` 表示无快照且已重算（旧事件、旧 core，或当前 core 因 8 KiB 上限丢弃快照），`missing` 表示无快照且未重算；`missing` 与 `closed` 都要求 `candidates` MUST 为空数组，分别显示“未记录”与“已关闭”，MUST NOT 伪造候选。`closed` 是请求级功能状态，不是字段级来源；字段级来源仍是 `recorded`/`recomputed`/`missing`。
- `first_retry_error` 是第一次触发重试的失败分类；没有重试时为 `null`。它修复现有“成功重试时 `retry_reason` 为空”的行为。
- 完整 `attempts`/`route_trace` 不在列表帧中返回，按 `request_id` 从请求详情读取。
- `live.upstream-detail` 的对话/模型行增加可选 `touched_requests`：该行涉及、至少一次尝试命中该上游的请求数；现有 `requests` 仍是终态命中数。

## 兼容

- v1 摄入忽略未知字段；新 core 先于 API 部署不会导致摄入失败。
- 旧 core 事件缺少 `attempts`/`route_trace` 时按 `null`/空数组摄入。
- 功能关闭时，core 不再发送新字段；控制面保留已存事实但轨迹专用端点返回 `403 feature_disabled`，通用请求详情返回空轨迹字段。
