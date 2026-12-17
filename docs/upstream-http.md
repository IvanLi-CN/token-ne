# 上游 HTTP 语义

本文定义 core 如何把下游请求转换为上游请求，以及哪些头部、路径和响应行为属于第一期合同。

## URL

`upstream.base_url` 是 `scheme://host[:port][/path-prefix]`，规范格式**不含隐式 `/v1` 版本段**。保存上游时，控制面会把路径末尾的 `/v1` 或 `/v1/` 规范化移除；迁移期的历史配置即使仍带这个后缀，core 也只在末尾识别并移除这一段，随后原样追加下游路径。

- `https://api.openai.com` + `/v1/chat/completions` → `https://api.openai.com/v1/chat/completions`
- `https://gateway.example.com/openai` + `/v1/embeddings` → `https://gateway.example.com/openai/v1/embeddings`
- 只自动剥离末尾完整 `/v1` 段和尾部斜杠；中间路径中的 `v1` 不改写，也不自动插入版本段。
- 保留下游查询字符串；不增加隐式 `api-version`。
- 上游声明固定 `wire_protocol` 时，core 使用该协议的规范路径（`/v1/chat/completions` 或 `/v1/responses`）替换下游路径，再追加到 `base_url`；未声明时仍使用下游路径。
- 下游 `/v1/models` 和 `/v1/models/{model}` 由控制面发布的全局 Model 配置提供，不访问上游；第二期控制面可以在管理 API 触发对上游 `/v1/models` 的独立目录同步，不能把上游响应直接透传给下游。

`base_url` 默认必须是 `https`，不能包含用户名/密码、查询或片段，不能指向 loopback、link-local、私网或云元数据地址。管理员可以在系统设置「上游连接」保存 `allow_insecure_upstreams`，覆盖部署默认值（环境变量 `ALLOW_PRIVATE_UPSTREAMS`）。开启后允许 `http` 与 RFC1918、loopback、IPv6 ULA 目标，仍拒绝 link-local、云元数据主机名、CGNAT、unspecified、multicast 与广播地址。HTTP 明文会把 API Key 和请求内容暴露给链路观察者，Web 编辑器会显示告警。

该策略随签名快照下发，只有声明 `upstream_insecure_egress` 的 core 才接收；没有保存覆盖值时 core 沿用部署环境变量。策略只作用于模型上游，代理订阅抓取仍由 `ALLOW_PRIVATE_UPSTREAMS` 控制。未绑定出站代理时，core 在每次请求前再次校验解析后的目标地址，防止 DNS rebinding。绑定 `socks5h` 出站代理时 core 只把主机名交给 Xray，Xray 不得本地解析该域名（outbound 必须使用远端 DNS 语义），最终解析发生在第三方代理侧。控制面在保存和 store 写入时校验 scheme、字面地址与主机名，严格策略下拒绝非公网目标；禁用扫描只解析未绑定代理的活跃上游；发布快照本身不解析；放宽策略下同样不解析，代理侧解析到 link-local、云元数据或 CGNAT 的地址不会被保存或发布校验拦截，也不会被逐请求复核。这是绑定代理显式接受的残余风险。

历史 `ALLOW_PRIVATE_UPSTREAMS=true` 也映射到 relaxed 策略；它不再允许 link-local、云元数据或 CGNAT 目标。使用这些地址的部署必须在升级前改地址。

## 认证

| `auth_style` | 上游请求头 |
| --- | --- |
| `bearer` | `Authorization: Bearer <api_key>` |
| `api_key` | `x-api-key: <api_key>` |

第一期不支持 Azure `api-version`、OAuth、AWS SigV4 或自定义签名。`api_key` 只表示固定请求头。

## 请求头

采用显式 denylist，保留上游扩展头。

移除：

- hop-by-hop：`Connection`、`Keep-Alive`、`Proxy-*`、`TE`、`Trailer`、`Transfer-Encoding`、`Upgrade`
- `Host`
- `Content-Length`（请求体透传时保留下游值；解码或重新编码时由 core 重算或使用 chunked）
- `Authorization`
- `Cookie`
- `x-api-key`、`api-key`、`x-goog-api-key`
- `Accept-Encoding`（下游值不透传；core 按压缩合同设置支持的响应编码）
- `Content-Encoding`（下游值不透传；core 按请求压缩合同重设）
- `Origin`、`Referer`（不把管理面或下游来源暴露给上游）
- `x-token-ne-no-status-rewrite`、`x-token-ne-probe` 等 token-ne 控制头

保留：

- `Content-Type`
- `Accept`
- `OpenAI-*`
- `Idempotency-Key`
- `x-request-id`
- `traceparent`、`tracestate`
- 其他非敏感业务头

上游认证头由 core 在 denylist 清理之后单独写入；下游传入的任何认证头都不得透传。`api_key` 不得出现在日志、错误消息或用量事件中。

## 请求体与模型改写

- 请求体先完整读取到 `max_request_body_bytes`，超过返回 413。
- JSON 请求解析 `model`，按全局模型、上游能力和映射计算有效模型名；只替换 `model`，其他字段保持原始语义。
- 重新序列化后重算 `Content-Length`；不使用下游原始长度。
- 非 JSON 请求不参与模型改写；需要模型的路由直接返回 400。
- 流式 `chat.completions` 可注入 `stream_options.include_usage=true`，除非客户端已设置或配置关闭。

## 上游兼容覆盖

上游可通过可选 `compatibility` 声明网关侧的厂商兼容规则；字段只影响发往该上游的请求，不改变下游协议。写入需要所有服务中 core 声明对应 capability，旧 core 不会收到包含不支持字段的上游。

- 应用顺序：模型改写与协议转换 → `body_defaults`（set-if-absent）→ `rewrite_ops`（按声明顺序）→ `transform_options` → `endpoint_paths` → `request_headers` → `session_header` → 认证头。认证头最后写入并始终获胜。
- `endpoint_paths` 按端点种类（`chat_completions`、`responses`、`embeddings`、`images_generations`、`images_edits`）替换默认 `/v1/...` 路径；只改变路径，不改变 host、TLS、出站代理或 SSRF 校验；路径不得含 `//`、反斜杠、`%2e`，且去掉末尾 `/` 后不得等于 `/v1/images/variations`。
- `request_headers` 只允许网关生成的静态非敏感头；认证、Cookie、Host、Content-Length、hop-by-hop、`Content-Type`、`Origin`、`Referer`、`x-request-id` 与 token-ne 控制头被拒绝。
- `body_defaults` 只对 JSON 请求体生效，采用 set-if-absent；`model`、`messages`、`input`、`stream`、`prompt_cache_key` 为保留字段，`rewrite_ops` 不能修改它们，`when.path` 也不能读取它们。
- `rewrite_ops` 支持 `set`、`set_if_absent`、`delete`、`rename`、`copy`，条件支持 `path`、`exists`、`equals`、`not_equals`；路径使用 JSON Pointer 风格；`rename` 的目标不得位于源路径的子树下。
- `transform_options` 提供 `reasoning_effort_map`、`max_tokens_field`、`response_format_downgrade`、`tool_choice_auto`、`developer_to_system`、`force_array_stop`、`merge_consecutive_tool_calls`、`user_id_normalize` 与 `request_id_fallback`。
- `session_header` 由 core 从现有会话亲和键派生；亲和键缺失时生成请求级 UUID。`hash=true` 且存在亲和键时发送 `sha256("token-ne/opencode-session/v1" + downstream_key_id + affinity_key)` 的前 32 个十六进制字符；`source=uuid` 或亲和键缺失时发送请求级 UUID 原文。下游客户端不需要发送任何厂商专用 header。

## 协议转换

上游可通过可选 `wire_protocol` 声明固定线协议；未声明时 core 继续原样追加下游路径并透传请求体。

- `openai_chat_completions`：core 将 `/v1/responses` 请求转换为 Chat Completions，并把上游 Chat 响应/SSE 转回 Responses。
- `openai_responses`：core 将 `/v1/chat/completions` 请求转换为 Responses，并把上游 Responses 响应/SSE 转回 Chat。
- 转换只覆盖 OpenAI Responses 与 Chat Completions；embeddings、images、audio 与 Anthropic/Gemini 协议不转换。端点与所有候选线协议不兼容时返回 `503 no_compatible_upstream`。
- 目标协议无法表达的字段或部件返回 `400 conversion_unsupported`，`param` 指向字段路径；有状态 Responses 字段以及音频/视频/文件工具结果不静默丢弃。
- 工具结果中的 `input_image` 外提到紧随其后的 user 消息；tool 消息保留文本或非空占位符。
- usage 始终从上游原始响应/SSE 读取，不从转换后的下游事件反推。
- 完整字段映射与验收见 [`specs/protocol-conversion/SPEC.md`](./specs/protocol-conversion/SPEC.md)。

## 压缩

压缩策略与字节计数合同见 [`specs/http-compression/SPEC.md`](./specs/http-compression/SPEC.md)。

- 请求压缩算法按上游有效策略选择 `follow`、`identity`、`gzip`、`deflate`、`zstd`；级别始终取全局默认 `fast`/`balanced`/`best`，上游不可覆盖。
- core 向上游发送 `Accept-Encoding: gzip, deflate, zstd`，接受并流式解码这些单层响应编码；编码链和 `br` 返回 502 `upstream_encoding_error`。
- 下游可接受上游编码、且无需协议转换或错误归一化时透传原始压缩字节；否则解码为 identity。若下游显式拒绝 identity 且没有可交付编码，返回 406 `not_acceptable`。SSE 始终增量扫描；透传路径不改变字节，解码路径扫描解码后的字节。
- 用量事件记录请求侧的上下游线上字节、解码后字节、实际编码、算法、模式与级别，以及响应侧的上下游线上字节、实际编码与压缩模式（无法解码时解码后字节为 `null`）。

## 重定向与 TLS

- 默认不跟随上游 3xx；3xx 一律映射为 `502 upstream_protocol_error`，不重试，不透传 `Location`。
- TLS 证书校验默认开启；第一期不支持自定义 CA 或跳过校验。
- 不使用系统代理环境变量。上游可通过 `egress_proxy_ids` 显式绑定出站代理池；core 每次尝试按 `egress_selection` 选中一个成员，使用该成员的 `socks5h` 端点经 Xray 连接，从未绑定成员的空池则直连；因成员全部退役而变空的池在快照中整条省略，不是直连。控制面的目录同步与连通性测试按稳定成员 ID 升序取池内第一个可用成员。成员不可用或全部在冷却时不得回退直连或使用池外代理。
- HTTP/2 可由客户端库自动协商；不承诺上游必须支持 HTTP/2。

## 超时

- `connect_timeout_ms`：TCP/TLS 连接。
- 绑定出站代理时，`connect_timeout_ms` 覆盖到 Xray SOCKS5 入站的 TCP 连接与 SOCKS5 握手，以及经隧道完成的上游 TLS 握手；`first_byte_timeout_ms` 从请求经隧道写出后开始计。
- `first_byte_timeout_ms`：发送请求到响应头/首字节。
- `idle_timeout_ms`：两个响应 chunk 之间。
- `request_max_duration_ms`：整个下游请求的硬上限，不是单次尝试超时；达到后不再重试。
- 连接超时（归入 `connect_error`/`dns_error`）、首字节和空闲超时在未提交下游响应时可重试；其中首字节与空闲超时只对文本端点可重试，生图端点不重试（见「响应分类」）；`request_max_duration_ms` 不可重试。

## 响应头

移除：

- hop-by-hop 头
- `Content-Length`（解码时由 core 重算或使用 chunked；透传时保留上游值）
- `Set-Cookie`
- `Server`
- `Location`
- 上游 `x-request-id`

保留：

- `Content-Type`
- `Content-Encoding`（仅透传上游压缩时保留；解码为 identity 时移除）
- `Retry-After`
- `x-ratelimit-*`
- `OpenAI-*`
- 其他非敏感业务头

core 统一附加：

- `x-request-id`（core 生成，覆盖上游值）
- `x-token-ne-attempts`
- `x-token-ne-upstream`
- 状态码改写时附加 `x-token-ne-upstream-status`、`x-token-ne-retryable`

## 响应分类

- 连接、DNS、TLS、首字节超时、空闲超时：文本端点可重试；生图端点只有未收到上游响应头时的连接/DNS/TLS 失败可重试。
- `408`、`429`、`500`、`502`、`503`、`504`：提交前可重试。
- 其他 4xx：不重试；按原状态透传或映射为明确错误。
- `3xx`：不跟随、不重试，映射为 `502 upstream_protocol_error`。
- `request_max_duration_ms` 到达：不重试，按超时终态处理。
- 流式 200 后、首个语义增量前出现 `error`、`response.failed` 或等价事件：文本端点可重试；生图端点不重试。
- 提交首个语义增量后：只透传，不再重试或改写状态码。
- 生图端点的重试集合更窄：只有未收到上游响应头时的连接/DNS/TLS 失败与上游落在快照可重试状态集合（`retry.retry_statuses`，默认 `408`、`429`、`500`、`502`、`503`、`504`）的响应可在同一候选内重试；首字节/空闲超时、收到响应头后的传输中断、提交前 SSE 错误与 `200` 但 body 是错误对象都不重试；次数由上游级生图尝试预算限制，且「未计费」是按失败类别作出的假设。

完整错误码见 [`errors.md`](./errors.md)。
