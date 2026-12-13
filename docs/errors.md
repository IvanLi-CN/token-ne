# 错误契约

## 下游 OpenAI 错误

`/v1/*` 错误使用官方 `ErrorResponse`：

```json
{
  "error": {
    "message": "model not found",
    "type": "not_found_error",
    "param": null,
    "code": "model_not_found"
  }
}
```

`message`、`type`、`param`、`code` 始终输出；`param` 和 `code` 未知时为 `null`。所有响应带 `x-request-id`。

| HTTP | type | code | 场景 |
| --- | --- | --- | --- |
| 400 | `invalid_request_error` | `invalid_request` | JSON、必需字段、请求体错误，或请求压缩编码不支持/解码失败 |
| 400 | `invalid_request_error` | `conversion_unsupported` | 字段或工具结果媒体无法转换为上游线协议 |
| 401 | `authentication_error` | `invalid_api_key` | 缺失、错误或禁用的下游 Key |
| 403 | `permission_error` | `model_not_allowed` | Key 的 `allowed_models` 不允许该模型 |
| 404 | `not_found_error` | `model_not_found` | 模型不存在、禁用或不可见 |
| 404 | `invalid_request_error` | `unknown_endpoint` | 未实现的 `/v1/*` 端点或错误方法，不隐式透传 |
| 406 | `invalid_request_error` | `not_acceptable` | 下游显式拒绝 identity，且响应无法以任何下游可接受的编码交付（含上游 identity 或错误体需归一化为 identity） |
| 410 | `invalid_request_error` | `endpoint_retired` | `/v1/images/variations` 已按 OpenAI 契约退役，不转发上游 |
| 413 | `invalid_request_error` | `payload_too_large` | 请求体超过上限 |
| 429 | `rate_limit_error` | `rate_limit_exceeded` | 本地并发、背压限制，或所有候选处于 **Rate-limit cooldown**；带已知 `Retry-After` |
| 502 | `server_error` | `upstream_auth_failed` | 上游 401/403；候选级可重试，终态仍 502 |
| 502 | `server_error` | `upstream_encoding_error` | 上游返回不支持或无法解码的压缩编码 |
| 502 | `server_error` | `upstream_protocol_error` | 上游响应无法按协议解析且不能透传 |
| 503 | `rate_limit_error` | `upstream_rate_limited` | 重试耗尽的 429 |
| 503 | `server_error` | `upstream_unavailable` | 重试耗尽的 5xx/网络错误 |
| 503 | `server_error` | `no_upstream_available` | 模型存在但没有启用候选 |
| 503 | `server_error` | `no_compatible_upstream` | 端点与所有候选的线协议不兼容 |
| 500 | `server_error` | `internal_error` | 核心内部错误 |

已提交后的流式转换失败不改 HTTP 状态；下游收到协议原生错误事件，用量事件记 `error_code=conversion_failed`。

错误优先级固定为：认证（401）→ 模型不存在/禁用（404）→ Key 模型权限（403）→ 候选选择（503）。`GET /v1/models/{model}` 对不可见模型统一返回 404；推理端点对存在但 Key 不允许的模型返回 403 `model_not_allowed`。

### 重试耗尽后的改写

- 可重试的 429 改写为 `503 upstream_rate_limited`；`429` 同时按 `(upstream, upstream model)` 进入 core 本地 **Rate-limit cooldown**，冷却期内该候选不参与选路。
- `401`/`403`/`1xx`/`3xx` 是候选级可重试失败：有亲和目标时原地重试一次后换渠道，无亲和时直接换候选；终态仍为 `502 upstream_auth_failed` / `502 upstream_protocol_error`，不参与状态码改写。
- 文本端点可重试的 5xx、连接、DNS、TLS、首字节/空闲超时、提交前 SSE 错误改写为 `503 upstream_unavailable`。
- 无论是否发生过重试，生图端点的终态失败都按本节规则改写：未计费失败（未收到上游响应头时的连接/DNS/TLS 失败，或状态码为 `401`/`403`/`1xx`/`3xx`，或落在快照可重试状态集合内）在同一候选内重试后仍失败时照常改写；计费不确定失败中的首字节超时、空闲超时、收到响应头后的传输中断与提交前 SSE 错误不重试，同样改写为 `503 upstream_unavailable`，并与其它可重试失败一样带 `x-token-ne-retryable: true`——网关自己不重试是计费假设的取舍，下游是否重发整张图由下游决定。`200` 但 body 是错误对象是例外：默认策略下没有规则匹配它（`upstream_status` 只允许 `408`/`429`/`5xx`，因此只有自定义 `error_class: [upstream_http_error]` 规则能匹配到它），按现有行为返回不带 `x-token-ne-retryable` 和 `Retry-After` 的 `503 upstream_unavailable`。`x-token-ne-attempts` 反映实际尝试次数。「未计费」是按失败类别作出的假设，上游是否已经扣费在本系统中不可观测。
- 返回 `Retry-After` 和 `x-token-ne-retryable: true`；`x-token-ne-upstream-status` 只在存在真实上游 HTTP 状态时附加。
- 存在真实上游 HTTP 状态且下游状态与之不同时，原始上游状态写入 usage event 的 `status_rewritten_from`；这覆盖改写规则命中、`401`/`403` 映射 `502`、编码/协议错误映射 `502`、`1xx`/`3xx` 映射 `502`。`error_class` 为 `connect_error`、`dns_error`、`tls_error`、`first_byte_timeout`、`idle_timeout`、`local_validation_error`、`aborted` 时写 `null`（即使已收到上游响应头），不得伪造 sentinel。
- 改写规则命中时，规则自身的 `code` 写入 usage event 的 `rewritten_code`；透传与固定本地映射（`upstream_auth_failed`/`upstream_encoding_error`/`upstream_protocol_error`）保持 `null`，`outcome=success` 时也必须为空。旧 Core 与导入历史为 `null`。
- 已提交的流不改写状态码。
- 本地合成的 `502 upstream_auth_failed`、`502 upstream_encoding_error`、`502 upstream_protocol_error` 在终态保持 502 和原 code，不改写为 503，也不带 `x-token-ne-retryable`；真实上游状态与之不同时由 `status_rewritten_from` 记录，相同时为空。

### 上游 4xx

- 上游 `400`、`404`、`409`、`422` 默认透传状态；OpenAI 错误体按标准形状归一化后输出：缺失的 `param`/`code` 补 `null`，未知 `type` 保留原文并记录告警。
- 上游 `401`/`403` 不向上游泄漏凭据语义，映射为 `502 upstream_auth_failed`；它们是候选级可重试失败，不是终态短路。
- 上游 4xx 体不是 JSON 或没有 `error` 对象时，不透传伪造结构，返回 `502 upstream_protocol_error`。

## 管理 API 错误

管理 API 使用内部信封：

```json
{
  "error": {
    "code": "validation_failed",
    "message": "upstream base_url must be https",
    "request_id": "req_...",
    "details": [
      { "path": "base_url", "reason": "scheme must be https" }
    ]
  }
}
```

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `malformed_request` | JSON、Content-Type、路径参数错误 |
| 401 | `unauthorized` | 未登录或会话失效 |
| 403 | `forbidden` | 同源/CSRF 校验失败 |
| 404 | `not_found` | 对象不存在 |
| 409 | `conflict` | 引用未清理、版本冲突、部署进行中、出站代理名称重复或目标实例未加入代理网络 |
| 409 | `core_feature_unavailable` | 服务中的 core 未声明写入配置所需的能力（`protocol_conversion`；生图重试的 `image_attempt_budget`，写入大于 1 时；一个上游模型服务多个系统模型的 `upstream_multi_binding`，绑定集合重复上游模型时） |
| 409 | `spool_not_drained` | prune 时实例未取得排水后的 spool 清零证明 |
| 413 | `payload_too_large` | 请求体、批量导入内容或订阅响应过大 |
| 422 | `validation_failed` | 字段、范围、引用或重复 ID 错误 |
| 422 | `upstream_name_taken` | 上游名称已被其他行占用（含已归档行；`details[].path=name`） |
| 500 | `internal_error` | 未预期错误 |
| 503 | `storage_unavailable` | PostgreSQL 或依赖不可用 |

管理 API 的 `details[].path` 必须定位到具体字段；抓取/刷新失败的稳定分类使用 `path=url`，`reason` 为不含 URL、token 或凭据的安全消息；没有字段路径的冲突使用 `details: []`。

代理订阅与批量导入使用以下稳定 code；它们仍符合上面的管理错误信封：

| HTTP | code | 场景 |
| --- | --- | --- |
| 409 | `proxy_subscription_url_exists` | 同一 URL 指纹已被任一订阅占用 |
| 409 | `proxy_subscription_bound` | 删除订阅时其任一节点仍被上游绑定 |
| 409 | `proxy_subscription_running` | 全局订阅更新租约已被计划、全局手动或任一订阅刷新占用 |
| 409 | `egress_profile_managed` | 删除活动的订阅导入出站代理 |
| 409 | `egress_profile_missing` | 试图启用 `source_state=missing` 的订阅节点 |
| 409 | `egress_profile_duplicate` | 手工出站代理的协议、服务器、端口、传输/TLS 与凭据身份已存在 |
| 409 | `egress_port_exhausted` | 首次启用或绑定时端口范围耗尽 |
| 422 | `egress_profile_read_only` | 修改订阅导入出站代理的连接字段 |
| 422 | `proxy_import_empty` | 请求中没有可导入的有效条目 |
| 422 | `proxy_import_too_many` | 预览或提交的解析条目（有效节点加逐条问题）超过 500 条 |
| 422 | `proxy_subscription_url_invalid` | 创建时 URL 缺失，或创建/更新时 URL 语法/scheme 非 http(s)，或默认 HTTPS 策略、`validate` 请求被地址策略拒绝 |
| 422 | `proxy_subscription_parse_failed` | 响应无法识别为 Raw、Base64 或 Clash |
| 422 | `proxy_subscription_empty` | 订阅解析结果为零个可用节点 |
| 422 | `proxy_subscription_too_many_nodes` | 单订阅解析结果超过 1000 个节点 |
| 422 | `unsupported_task_kind` | 对非订阅刷新任务调用手动运行 |
| 500 | `proxy_subscription_apply_failed` | 刷新结果无法在数据库事务中应用 |
| 502 | `proxy_subscription_fetch_failed` | 连接失败、TLS 失败、非 2xx 响应或存储的订阅 URL 无法读取 |
| 502 | `proxy_subscription_redirect_limit` | 重定向超过 3 次或跳到不允许的目标 |
| 504 | `proxy_subscription_fetch_timeout` | 抓取或读取响应超时 |

抓取失败、非 2xx、超时、重定向过多和响应过大必须使用稳定 code，并在 `details: [{path: "url", reason: <安全分类>}]` 中区分；`reason` 不得包含订阅 URL、token 或节点凭据。部分节点解析失败不是错误码：只要有至少一个可用节点，刷新继续并在运行摘要中报告拒绝数量；零个可用节点才使用 `proxy_subscription_empty`，格式完全无法识别时使用 `proxy_subscription_parse_failed`。

## OIDC 测试与登录错误

`POST /api/settings/auth/test` 的 discovery 成功与失败都使用 `200`，响应为 `{ok, discovery?, error?}`，不使用管理错误信封。请求格式或字段校验失败仍使用 `400`/`422`。

OIDC 登录和绑定的浏览器流程失败统一重定向到通用错误状态或返回 `401 unauthorized`；state、nonce、PKCE、issuer、subject 和 IdP 错误正文只进入审计与服务端日志，不进入浏览器响应。
