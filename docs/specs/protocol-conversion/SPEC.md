# 协议转换

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: 下游可能使用 OpenAI Responses，上游可能只实现 Chat Completions，反向亦然。当前 core 只替换 `model` 并把下游路径追加到上游 `base_url`，协议不匹配时只能透传上游错误（例如 `function_call_output only supports text content parts`）。
- In scope: 可选的上游线协议声明；OpenAI Responses 与 Chat Completions 的请求、非流式响应与 SSE 双向转换；候选分组；工具调用、reasoning 与工具结果媒体；错误与用量归因；配置与能力门禁。
- Out of scope: Anthropic Messages、Gemini generateContent、Bedrock Converse；有状态 Responses；embeddings、images、audio 的跨协议转换；工具结果中的 audio/video/file；自动探测上游协议；多跳转换。

## Terms and Interfaces

- `Upstream wire protocol`: 上游期望的请求与响应线格式；未声明表示沿用 **Downstream protocol** 与下游路径，`openai_chat_completions` 与 `openai_responses` 表示固定线格式。
- `Downstream protocol`: token-ne 对外端点要求的线格式；`/v1/responses` 与 `/v1/chat/completions` 各自对应一种协议。
- `Protocol conversion`: 在 **Downstream protocol** 与 **Upstream wire protocol** 之间转换请求、响应和流式事件的过程；下游看到的协议不变。
- `Converter`: 执行 **Protocol conversion** 的组件；按一对下游协议与 **Upstream wire protocol** 选择。
- `Conversion loss`: 目标 **Upstream wire protocol** 无法表达的请求语义；必须显式失败，而不是静默丢弃。
- `Candidate`: 某个系统模型在一次请求中可以尝试的一条上游与上游模型绑定组合。
- `Protocol-matched candidate`: 无需 **Protocol conversion** 的 **Candidate**：未声明 `wire_protocol`，或声明的线协议与 **Downstream protocol** 一致。
- `Conversion-required candidate`: 需要 **Protocol conversion** 的 **Candidate**：声明了与 **Downstream protocol** 不同的 `wire_protocol`。
- `Tool-result media`: 工具结果中携带的媒体部分，例如 Responses `function_call_output.output[]` 里的 `input_image`。
- `Hoisted tool media`: 从工具结果移到其后续 user 消息中的 **Tool-result media**；工具消息本身的文本保持不变。
- Interface: 上游 API 与管理表单的可选 `wire_protocol`；core 能力 `protocol_conversion`；响应头 `x-token-ne-converter`；用量字段 `conversion`。

## Requirements

### REQ-CONV-001

- 第一版 MUST 只支持 OpenAI Responses 与 Chat Completions 的双向转换，端点为 `/v1/responses` 与 `/v1/chat/completions`。
- 转换 MUST 保持下游端点协议不变；下游请求与响应形状不得因上游协议而改变。
- 第一版 MUST NOT 转换 Anthropic Messages、Gemini generateContent、Bedrock Converse、embeddings、images、audio 或工具结果中的 audio/video/file。
- Inputs: `/v1/*` 路径、`wire_protocol`、请求体。
- Outputs: 与下游端点一致的响应或明确的错误。

### REQ-CONV-002

- 每个上游 MUST 支持可选 `wire_protocol` 字段，取值为 `openai_chat_completions` 或 `openai_responses`；缺失或 `null` 表示沿用下游端点协议与路径。
- `wire_protocol` MUST 属于上游，不支持按上游模型绑定覆盖。
- 控制面 MUST 只把非空 `wire_protocol` 发布给在 `/internal/v1/meta` 声明 `protocol_conversion` 能力的 core。
- 只要存在未声明该能力的服务中 core，管理 API MUST 拒绝创建或更新带非空 `wire_protocol` 的上游，返回 `409 core_feature_unavailable`；已配置的此类上游 MUST 不获得正权重。
- `wire_protocol` MUST NOT 改变 `base_url` 的规范化、认证方式、超时或出站代理语义。
- Inputs: 上游创建/更新请求、core 能力声明。
- Outputs: 持久化的上游线协议、受门禁的配置快照。

### REQ-CONV-003

- 候选 MUST 先按协议匹配分组：**Protocol-matched candidate** 在前，**Conversion-required candidate** 在后；组内保持 `upstream_id`、`upstream_model_id` 升序。
- 每次尝试 MUST 针对该候选的 `wire_protocol` 选择 **Converter**；`model` 仍 MUST 改写为绑定的 `upstream_model_id`。
- `wire_protocol` 缺失的候选 MUST 继续按当前透传路径参与，不因转换能力改变排序。
- 当端点无法由任何候选的线协议承接时，core MUST 返回 `503 no_compatible_upstream`，MUST NOT 猜测或降级到不兼容候选。
- Inputs: 下游端点、候选集合、绑定。
- Outputs: 有序候选、每次尝试的上游协议、明确的不可承接错误。

### REQ-CONV-004

- Responses→Chat 请求转换 MUST 映射：`instructions`→system 消息；`input[]` 的 message、function_call、function_call_output → Chat messages/tool_calls/tool messages；message 内的 `input_text`/`input_image` → Chat text/image_url parts，`input_file`/`input_audio` MUST 返回 400；`reasoning` item 的 `content[].reasoning_text` MUST 附着到紧随其后的 assistant 消息或 function_call 分组，成为 `reasoning_content`；`max_output_tokens`→`max_tokens`；`text.format`→`response_format`；`reasoning.effort`→`reasoning_effort`；`tools` 仅 function、`tool_choice`、`parallel_tool_calls`、`temperature`、`top_p`、`metadata`、`user`、`stream` 按语义映射。
- `stream=true` 时 MUST 为 Chat 上游注入 `stream_options.include_usage=true`，除非客户端已设置或 `stream_usage_injection` 关闭。
- `store=false`、`include`、`reasoning.summary`、`prompt_cache_key` MUST 被安全忽略：不进入上游请求，也不产生 400；`prompt_cache_key` 仍 MUST 用于网关用量与实时会话。
- `input[]` 中的未知 item 类型、未知顶层字段以及无法映射的字段 MUST 返回 `400 conversion_unsupported`，`param` 指向具体 JSON 路径。
- Inputs: Responses 请求、`wire_protocol=openai_chat_completions`。
- Outputs: Chat Completions 请求。

### REQ-CONV-005

- 当 `function_call_output.output[]` 含媒体 part 时，转换 MUST 检测并保留，MUST NOT 把媒体对象或 base64 字符串化进文本。
- `input_image` MUST 转换为 **Hoisted tool media**：tool 消息保留文本；没有文本时 MUST 使用非空占位文本；图片 MUST 放入紧随该 tool 消息之后的合成 user 消息，并带有引用 `call_id` 的文本标签。
- 同一条工具结果中的多个媒体 part MUST 保持原始顺序；不同工具结果的合成消息 MUST 各自紧随对应 tool 消息。
- 工具结果中的 `input_audio`、`input_video`、`input_file` MUST 返回 `400 conversion_unsupported`，第一版不提供内联或替代语义。
- 第一版 MUST NOT 提供“内联到 tool 消息”的模式；需要该行为时新增独立需求。
- Inputs: `function_call_output`、上游模型能力未知。
- Outputs: 文本 tool 消息、紧随的合成 user 消息，或明确 400。

### REQ-CONV-006

- 以下 Responses 字段 MUST 返回 `400 conversion_unsupported`：`previous_response_id`、`conversation`、`prompt`、`store=true`、`background=true`、非空 `truncation`，以及非 function 的 `tools` 类型。
- 其他未在 REQ-CONV-004 映射或安全忽略中列出的字段 MUST 按未知字段处理并返回 400。
- 有状态字段 MUST NOT 通过会话重放、持久化或伪造 ID 假装支持。
- Inputs: Responses 请求、`wire_protocol=openai_chat_completions`。
- Outputs: 明确错误或成功转换。

### REQ-CONV-007

- Chat→Responses 请求转换 MUST 映射：`messages`→`input` items；`system`/`developer` 消息→`instructions` 或 system message；assistant `tool_calls`→`function_call` items；`tool` 消息→`function_call_output`；message 内的 text/image_url parts → `input_text`/`input_image`，audio/file parts MUST 返回 400；`max_tokens`/`max_completion_tokens`→`max_output_tokens`；`response_format`→`text.format`；`reasoning_content`→`reasoning` item；`tools` 仅 function、`tool_choice`、`parallel_tool_calls`、`temperature`、`top_p`、`metadata`、`user`、`stream` 按语义映射。
- `stream_options.include_usage` MUST 被安全忽略；核心仍 MUST 从上游 Responses 事件读取 usage。
- 无 Responses 对应语义的 Chat 字段（至少 `n`、`stop`、`presence_penalty`、`frequency_penalty`、`logit_bias`）MUST 返回 `400 conversion_unsupported`；未知字段同样拒绝。
- Inputs: Chat Completions 请求、`wire_protocol=openai_responses`。
- Outputs: Responses 请求。

### REQ-CONV-008

- 非流式 Chat→Responses 响应转换 MUST 生成 Responses 对象：文本与 refusal → `message.output[]`；`tool_calls`→`function_call` items；`reasoning_content`→`reasoning` item；`finish_reason`→`status`/`incomplete_details`；`usage` 按 REQ-CONV-011 映射。
- 非流式 Responses→Chat 响应转换 MUST 生成 `chat.completion` 对象：`output_text`→assistant content；`function_call`→`tool_calls`；`reasoning`→`reasoning_content`（存在时）；`status`/`incomplete_details`→`finish_reason`；usage 按 REQ-CONV-011 映射。
- 响应 MUST 保留下游端点要求的 `id`、`object`、`model`、`created` 等基础字段；MUST NOT 透传上游的响应形状。
- Inputs: 上游非流式响应。
- Outputs: 下游协议的响应对象。

### REQ-CONV-009

- 流式转换 MUST 逐个事件转换并立即写出；MUST NOT 缓冲完整响应后一次性输出。
- Chat→Responses MUST 至少合成 `response.created`、`response.in_progress`、`response.output_item.added`、`response.output_text.delta`、`response.output_text.done`、`response.function_call_arguments.delta`、`response.function_call_arguments.done`、`response.reasoning_summary_text.delta`、`response.completed` 或 `response.incomplete`；每个事件 MUST 带单调递增的 `sequence_number`。
- Responses→Chat MUST 合成 `chat.completion.chunk` 事件序列，包含 role、content delta、reasoning_content delta、tool_calls delta、`finish_reason`、最终 usage chunk 与 `[DONE]`。
- `response.completed` MUST 携带完整 usage，即使上游把 usage 放在最后一个独立 chunk。
- 转换失败发生在提交前 MUST 返回 `502 upstream_protocol_error` 且不重试；发生在提交后 MUST 发送下游协议原生错误事件并结束流，MUST NOT 改写已发送的 HTTP 状态。
- Inputs: 上游 SSE 事件流。
- Outputs: 下游 SSE 事件流。

### REQ-CONV-010

- 请求转换失败 MUST 返回 `400 invalid_request_error`、`code=conversion_unsupported`，并把 `param` 指到具体字段或 item 路径。
- 端点与所有候选线协议不兼容 MUST 返回 `503 server_error`、`code=no_compatible_upstream`。
- 提交前的响应/SSE 转换失败 MUST 返回 `502 server_error`、`code=upstream_protocol_error`，不重试。
- 提交后的转换失败 MUST 记 `error_class=upstream_stream_error`、`error_code=conversion_failed`，并按下游协议发送错误事件。
- 上游自身 4xx MUST 继续按现有契约归一化透传；转换 MUST NOT 改变上游状态码分类。
- Inputs: 转换失败、上游错误。
- Outputs: 稳定的错误契约。

### REQ-CONV-011

- usage MUST 从上游原始响应或原始 SSE 读取，MUST NOT 从转换后的下游事件流反推。
- Chat 上游的 `prompt_tokens`/`completion_tokens`/`prompt_tokens_details.cached_tokens`/`completion_tokens_details.reasoning_tokens` 与 Responses 上游的 `input_tokens`/`output_tokens`/`input_tokens_details.cached_tokens`/`output_tokens_details.reasoning_tokens` MUST 映射到现有 token 维度。
- 每条成功或失败的转换请求 MUST 在用量事件携带 `conversion`，取值为 `openai_responses_to_chat` 或 `openai_chat_to_responses`；未转换时为 `null`。
- 发生转换时响应 MUST 带 `x-token-ne-converter`，值 MUST 等于用量事件的 `conversion`；指标 MUST 提供 `token_ne_conversions_total{converter,outcome}`，`outcome` 取值为 `success` 或 `error`。
- Inputs: 上游 usage、转换结果。
- Outputs: 与现有口径一致的 usage 事件、响应头与指标。

### REQ-CONV-012

- `wire_protocol` 缺失时，现有路径拼接、请求体、响应和 SSE 行为 MUST 保持不变。
- 转换 MUST NOT 改变认证头、请求头 denylist、`base_url` 安全校验、超时、重试分类、出站代理选择或状态码改写规则。
- 配置 MUST NOT 需要 schema 版本升级；控制面 MUST 使用 `protocol_conversion` feature 协商，并按 REQ-CONV-002 门禁。
- 第一版 MUST NOT 主动探测上游协议；协议由管理员显式声明。
- Inputs: 现有配置、旧核心、未声明协议的上游。
- Outputs: 向后兼容的行为。

## Verification

### VER-CONV-001

- Method: 使用抓取的 Responses 请求（含 5 个 `function_call_output` + `input_image`）作为夹具，断言 Chat 请求的 tool 消息、合成 user 消息、`reasoning_content` 与字段映射。
- covers: `REQ-CONV-004`、`REQ-CONV-005`、`REQ-CONV-006`
- Pass condition: 媒体不出现字符串化；tool 文本保留；每个图片在对应 tool 消息后；被拒字段返回 400。

### VER-CONV-002

- Method: 对固定 Chat SSE 输入运行流式转换。
- covers: `REQ-CONV-009`
- Pass condition: 事件序列、`sequence_number`、`response.completed.usage` 与 golden 一致；提交后失败发送 `response.failed`。

### VER-CONV-003

- Method: 反向 C→R 请求与响应夹具。
- covers: `REQ-CONV-007`、`REQ-CONV-008`
- Pass condition: `input` items、tools、reasoning 与下游 `chat.completion` 形状正确；无对应字段返回 400。

### VER-CONV-004

- Method: 表驱动错误用例。
- covers: `REQ-CONV-010`
- Pass condition: 状态码与 `code`/`param` 精确匹配；提交前不重试、提交后不改状态。

### VER-CONV-005

- Method: 候选排序单元测试，混合未声明、同协议、异协议上游。
- covers: `REQ-CONV-003`
- Pass condition: 分组顺序与组内稳定顺序符合定义；无兼容候选返回 503 `no_compatible_upstream`。

### VER-CONV-006

- Method: 控制面快照与能力门禁测试。
- covers: `REQ-CONV-002`、`REQ-CONV-012`
- Pass condition: 未声明能力的 core 不得收到非空 `wire_protocol`；管理 API 返回 409；缺失字段的快照与旧行为一致。

### VER-CONV-007

- Method: 用量、响应头与指标断言。
- covers: `REQ-CONV-011`
- Pass condition: usage 维度与上游原始值一致；`conversion`、`x-token-ne-converter` 与指标按转换发生与否出现。

### VER-CONV-008

- Method: core 集成测试，桩上游分别以 Chat 和 Responses 提供非流式与流式响应。
- covers: `REQ-CONV-001`、`REQ-CONV-009`
- Pass condition: 下游 `/v1/responses` 与 `/v1/chat/completions` 均得到 200 或协议原生事件；SSE 不整体缓冲。

## Related ADRs

- [`../../adr/0025-protocol-conversion-boundary.md`](../../adr/0025-protocol-conversion-boundary.md)

## Visual Evidence

- None

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
