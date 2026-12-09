# 生图能力与图像计费

> This file is the durable topic requirements contract. Current implementation facts belong in `IMPLEMENTATION.md`; lifecycle and change references belong in `HISTORY.md`.

## Context and Scope

- Context: Images API 与 Responses `image_generation` tool 已属于数据面契约，但能力是否开放由实验性功能 `images.generate` 控制；功能默认关闭，且不得由界面不可见的部署设置替代。图像模型、图像 token 与按维度计费是本主题同时承载的契约。
- In scope: OpenAI Images API 的 generations 与 edits（JSON 与 multipart、普通与 SSE 响应）、Responses API 的 `image_generation` tool 兼容、图像 token 的独立持久化与按维度计价、图像端点的模型路由、请求体改写、重试与上游级尝试预算、限额、超时、可观测性、公开契约、图像模型分类，以及 `images.generate` 功能关闭时与删除后的模型列表和端点行为。
- Out of scope: 已退役的 `/v1/images/variations`、非 OpenAI 兼容协议（Stability、Midjourney、厂商原生生成接口）、图像资产的存储或 CDN、管理 Web 的模态筛选与展示、无 usage 端点的按张计价、视频生成。

## Terms and Interfaces

- **Image endpoint**：`POST /v1/images/generations` 与 `POST /v1/images/edits`；两者共用模型路由、下游 Key 权限与上游绑定。
- **Image token**：provider 在 `usage.input_tokens_details.image_tokens` 与 `usage.output_tokens_details.image_tokens` 报告的图像 token；流式 `completed` 事件的顶层 `output_tokens` 同样是图像输出 token。
- **Text token dimension**：`text_input_tokens` 与 `text_output_tokens`；图像 token 不得计入这两个维度。
- **Partial image**：流式响应中 `image_generation.partial_image` 与 `image_edit.partial_image` 事件携带的中间图像。
- **Retired variation endpoint**：`/v1/images/variations`；OpenAI 契约已把该端点标记为退役并定义 `410`。
- **Image feature gate**：实验性功能 `images.generate`；它决定两个图像端点是否可用，并决定 `/v1/models` 是否列出图像模型。
- **Image model classification**：系统模型上稳定的图像模型标记，例如 `kind=image`；它不依赖显示名称，用于 `/v1/models` 过滤与端点适配。
- **Attempt budget**（尝试预算）：某个上游允许图像端点对同一候选发起的最大上游尝试次数，含第一次；`1` 表示不重试。
- **Uncharged failure / billing-uncertain failure**：失败是否可能已经产生上游计费的两个互斥类别；前者可在同一候选内重试，后者不得重试。
- Interfaces: core 数据面路由、`images.generate` 功能状态、配置快照 `features.images`、`usage_events` 的图像 token 列、价格修订与价格覆盖的 image 价格列、`/api/prices` 与 `/api/upstreams` 的管理响应、`openapi.yaml` 的下游契约。

## Requirements

### REQ-IMG-001 — 图像端点与退役端点

- The system MUST accept `POST /v1/images/generations` and `POST /v1/images/edits` on the data plane and MUST route them through the existing authentication, model resolution, candidate selection and usage pipeline.
- The system MUST return `410` with an OpenAI-shaped error for `POST /v1/images/variations` and MUST NOT forward that path to any upstream.
- The system MUST keep every other `/v1/*` path at `404 unknown_endpoint`, so no image-adjacent path is silently proxied.
- Inputs: HTTP method and path.
- Outputs: routed image request, structured `410`, or structured `404`.
- covers: `../../prd.md#fr-29-生图能力`

### REQ-IMG-002 — 图像功能门禁

- `images.generate` MUST be an experimental feature with a `toggle` control, defaulting to disabled; its value MUST apply to every downstream key equally.
- A core MUST declare `images` in its `/internal/v1/meta` feature list.
- While `images.generate` exists, the control plane MUST publish `features.images=true` only when the feature is enabled and the core declares `images` and has a compatible configuration schema.
- While `images.generate` is disabled, the control plane MUST publish `features.images=false` and MUST NOT change any core's weight. For a core that does not declare `images`, the control plane MUST also omit enabled image models from that core's snapshot so a pre-`kind` core cannot list them.
- While `images.generate` is enabled and the deployment has at least one enabled image model, cores that do not declare `images` MUST stay at weight zero. A deployment with no enabled image models MUST NOT change any core's weight merely because the feature exists.
- When the feature is disabled, both image endpoints MUST return `403 feature_disabled` with `feature=images.generate` before body parsing and MUST NOT contact an upstream.
- When the feature is disabled, `/v1/models` MUST NOT return image models.
- A system model MUST carry a stable image classification independent of its display name; `/v1/models` MUST use that classification to omit image models while the feature is disabled. The upgrade migration MUST classify a model as `image` only when its billing revision carries image-output pricing; models with image-input pricing alone stay `chat` and MUST be marked explicitly before the feature is enabled.
- `IMAGE_GENERATION_ENABLED` MUST seed `images.generate` only when no stored value exists; afterwards it MUST be ignored with a startup warning. No other environment or deployment setting may override the feature value.
- After `images.generate` is deleted, the control plane MUST treat image generation as unconditional: it MUST publish `features.images=true` for declaring, schema-compatible cores without reading a feature value, and list enabled image models again in `/v1/models`. When the deployment has at least one enabled image model, cores that do not declare `images` MUST stay at weight zero; a chat-only deployment MUST NOT change its core weights.
- Additive image feature and limit fields MUST remain backward-compatible with older cores; any future breaking shape change MUST bump the configuration schema version.
- Inputs: `images.generate` value, core capability declaration, configuration snapshot, model list request, image request.
- Outputs: gated `403` or normal processing; image models absent or present in `/v1/models` with the feature value.
- covers: `../../prd.md#fr-23-配置发布与兼容性`, `../../prd.md#fr-27-系统功能配置中心`

### REQ-IMG-003 — Generations 请求与响应

- The system MUST accept `application/json` request bodies for generations with a JSON object containing a non-empty string `model` and a string `prompt`.
- The system MUST resolve `model` through the same routing table and alias rules as chat requests, and MUST rewrite `model` once per upstream attempt to the bound upstream model ID.
- The system MUST forward every other documented request field unchanged, including `n`, `size`, `quality`, `output_format`, `output_compression`, `background`, `moderation`, `stream`, `partial_images` and `user`.
- The system MUST return the upstream response body unchanged except for existing OpenAI error normalization and gateway headers.
- Inputs: JSON request body.
- Outputs: upstream JSON or SSE response with the gateway model binding applied.
- covers: `../../prd.md#fr-29-生图能力`

### REQ-IMG-004 — Edits 请求改写

- The system MUST accept `multipart/form-data` or `application/json` edits requests. Multipart requests carry repeated `image` or `image[]` parts, `mask`, `markup`, `prompt`, and one `model` form field; JSON requests carry `images` entries (`image_url` or `file_id`), optional `mask` and `markup`, `prompt`, and a string `model`.
- The system MUST rewrite only the `model` field. Multipart parts and file bytes MUST be forwarded byte-identically; JSON fields other than `model` MUST be forwarded with unchanged values.
- The system MUST reject a missing or duplicated `model` field, a malformed or missing multipart boundary, and invalid JSON with `400 invalid_request`.
- The system MUST process request bodies within the configured memory bound and MUST return `413 payload_too_large` when the configured request-body limit is exceeded.
- Inputs: multipart or JSON edit request body.
- Outputs: a valid upstream edit request carrying the bound upstream model ID.
- covers: `../../prd.md#fr-29-生图能力`

### REQ-IMG-005 — 图像流式响应

- When `stream=true`, the system MUST pass SSE bytes through without re-encoding and MUST recognize `image_generation.partial_image`, `image_generation.completed`, `image_edit.partial_image` and `image_edit.completed` events.
- The system MUST commit partial-image events without waiting for a chat or Responses semantic delta.
- The system MUST extract usage from the `completed` event's top-level `usage`, including when the event payload exceeds the generic 64 KiB line limit or 256 KiB event limit.
- The system MUST treat the completed event's top-level `output_tokens` as image output tokens and MUST set text output to zero when `output_tokens_details` is absent, because the streaming `ImagesUsage` shape has no output partition.
- The system MUST treat upstream image error events as a failed attempt without dropping or corrupting already committed bytes.
- Inputs: SSE response from an image endpoint.
- Outputs: unchanged SSE stream plus an assembled usage fact.
- covers: `../../prd.md#fr-29-生图能力`

### REQ-IMG-006 — 非流式图像响应用量

- The system MUST extract top-level `usage` from a non-stream image response even when `data[].b64_json` makes the response larger than the generic non-stream inspection limit.
- The system MUST extend non-stream inspection to the configured `image_nonstream_inspect_bytes` (default 64 MiB); the generic 1 MiB limit MUST NOT truncate image usage. Buffering up to that configured bound is allowed.
- The system MUST prefer `output_tokens_details` for the text and image output split and MUST fall back to the top-level `output_tokens` as image output tokens when the partition is absent.
- The system MUST NOT fabricate usage when the upstream omits it; such a request keeps an absent usage fact and an unknown cost.
- Inputs: non-stream JSON response.
- Outputs: usage fact with the reported token categories, or an absent usage fact.
- covers: `../../prd.md#fr-9-用量与延迟核算`

### REQ-IMG-007 — Responses 图像工具兼容

- The system MUST keep `/v1/responses` transparent when the request declares a `tools[]` entry of type `image_generation`; it MUST NOT validate, rewrite or synthesize tool fields.
- The system MUST extract base usage from `response.completed.response.usage` and image-tool usage from `response.completed.response.tool_usage.image_gen`, including `input_tokens_details`, `output_tokens_details` and `cached_tokens_details.cached_image_tokens`; when `output_tokens_details` is absent, it MUST use `image_gen.output_tokens` as the image output tokens. Image-tool counters MUST be added to the base image dimensions while base text dimensions remain unchanged.
- The system MUST tolerate an omitted `tool_usage` by leaving the image dimensions null instead of fabricating or reusing base-model token counts.
- The system MUST NOT classify image generation or image edit events as upstream protocol errors when the response envelope is otherwise valid.
- Inputs: Responses API request and response.
- Outputs: unchanged Responses stream or JSON plus the reported usage fact.
- covers: `../../prd.md#fr-29-生图能力`

### REQ-IMG-008 — 图像 token 维度

- The data plane MUST parse `input_tokens_details.text_tokens`, `input_tokens_details.image_tokens`, `output_tokens_details.text_tokens` and `output_tokens_details.image_tokens` when the provider reports them, and MUST read Responses image-tool details from `tool_usage.image_gen`.
- The data plane MUST use the streaming `ImagesUsage` fallback where top-level `output_tokens` is the image output count and text output is zero, and the non-stream fallback where an absent `output_tokens_details` also maps `output_tokens` to image output.
- The system MUST persist image input and image output tokens as independent nullable columns and MUST keep the existing text token dimensions free of image tokens.
- The system MUST NOT derive any token dimension by subtracting other dimensions from a total.
- The system MUST store cached image input tokens in their own nullable column when the provider reports a cached image partition, and MUST leave that column null when no provider partition exists.
- Inputs: provider usage object from an image endpoint, or the Responses `response.usage` plus `tool_usage.image_gen` pair.
- Outputs: `usage_events` row with independent text, image and cached image dimensions.
- covers: `../../adr/0019-token-dimensions-stored-not-derived.md`

### REQ-IMG-009 — 图像价格配置与成本

- Price revisions and model or upstream price overrides MUST support nullable `image_input_usd_per_mtok`, `cached_image_input_usd_per_mtok` and `image_output_usd_per_mtok` alongside the existing text and audio dimensions.
- The system MUST compute cost from the stored token dimensions and the rate that matches each dimension; it MUST NOT price an image token with a text rate, and MUST NOT treat an image token as free.
- When a nonzero image dimension has no configured image rate, the request MUST keep an unknown cost, MUST increment the unknown-cost count, and MUST NOT be converted to zero.
- Price-source synchronization MAY populate the image rates when the source exposes them; absent values MUST remain null until an administrator configures them through the existing price revision or override flow.
- Inputs: stored usage row, effective price revision.
- Outputs: known cost, or unknown cost with a counter increment.
- covers: `../../prd.md#fr-20-价格管理`

### REQ-IMG-010 — 模型路由与权限

- Image requests MUST use the same model resolution, alias handling, downstream Key allowlist, upstream capability policy, candidate ordering and egress proxy binding as chat requests.
- An unknown or disabled model MUST return `404 model_not_found`; a model outside the Key's allowlist MUST return `403 model_not_allowed`; an enabled model with no usable candidate MUST return `503 no_upstream_available`.
- Inputs: resolved model and key permissions.
- Outputs: the same authorization and candidate decisions as the text data plane.
- covers: `../../prd.md#fr-6-上游候选与路由`

### REQ-IMG-011 — 生图重试语义

- An image endpoint MUST perform its first upstream attempt against one candidate and MUST NOT switch to a different candidate within the same request.
- It MAY perform additional attempts against that same candidate only when all of the following hold: the failure is an uncharged failure, the candidate's image attempt budget is not exhausted, and the request deadline (`request_max_duration_ms`) will not pass before the next attempt starts.
- An uncharged failure MUST be exactly one of: a transport failure with no upstream response received, classified as `connect_error`, `dns_error` or `tls_error`; or an upstream HTTP response whose status is `401`, `403`, `1xx`, `3xx`, or in the snapshot's retryable status set (`retry.retry_statuses`, default `408`, `429`, `500`, `502`, `503`, `504`).
- A billing-uncertain failure MUST NOT be retried: `first_byte_timeout`, `idle_timeout`, `upstream_stream_error`, a transport failure raised after any upstream response was received (including a body transfer interrupted mid-stream), and a `200` response whose body carries an error object.
- The split between the two classes is a documented assumption, not an observation: whether an upstream charged a failed attempt is recorded nowhere in this system. Requirements, the PRD and the downstream documentation MUST state it as an assumption.
- A failed image attempt MUST return the existing normalized error or upstream status; status rewriting MUST NOT turn a failed generation into a synthetic success.
- Retry spacing MUST reuse the existing pre-commit retry schedule (backoff 100 ms/300 ms, `Retry-After` clamped to 2 s); image endpoints MUST NOT introduce a separate backoff.
- Inputs: upstream transport failure, non-success response, the candidate's image attempt budget and the request deadline.
- Outputs: between one and the budget number of attempts against one candidate, then exactly one terminal response.
- covers: `../../prd.md#fr-8-提交前拦截与重试`, `../../prd.md#fr-29-生图能力`

### REQ-IMG-012 — 生图限额与超时

- The system MUST expose per-image-endpoint configuration for maximum request body bytes, first-byte timeout, idle timeout, non-stream inspection bytes and SSE event bytes.
- The published defaults MUST be 128 MiB for the request body, 300 seconds for the first byte, 300 seconds for the idle interval, 64 MiB for non-stream inspection and 64 MiB for SSE events; the shared `request_max_duration_ms` remains the total-duration upper bound.
- The control plane MUST validate these values while loading its configuration and MUST reject values outside the core's accepted ranges.
- A body above the configured limit MUST return `413 payload_too_large` before any upstream attempt.
- Inputs: configuration snapshot and request size.
- Outputs: enforced limits with structured errors.
- covers: `../../prd.md#fr-23-配置发布与兼容性`

### REQ-IMG-013 — 生图可观测性

- The core MUST expose an `images` endpoint label in its request metrics; status and candidate outcome remain in usage facts and control-plane metrics.
- Usage events for image endpoints MUST record the actual endpoint path, resolved model, upstream model, status, attempt count, request bytes and response bytes.
- Logs MUST NOT contain prompt text, image bytes, base64 payloads, filenames or mask content; they MAY contain identifiers, sizes, statuses and token counts.
- Inputs: image request and response metadata.
- Outputs: metrics, usage facts and redacted logs.
- covers: `../../prd.md#fr-13-prometheus-与-grafana`

### REQ-IMG-014 — 下游契约

- `openapi.yaml` MUST define `/v1/images/generations` and `/v1/images/edits`, including JSON and multipart request bodies, JSON and SSE responses, and OpenAI-shaped error responses. SSE event payloads are documented by the streaming contract rather than individual OpenAPI event schemas.
- `openapi.yaml` MUST define the retired `/v1/images/variations` response with status `410`.
- The downstream documentation MUST state which fields are forwarded, which gateway limits apply, and that `/v1/images/variations` is not proxied.
- Inputs: public OpenAPI and documentation sources.
- Outputs: schema-valid contracts that match the implemented behavior.
- covers: `../../prd.md#fr-29-生图能力`

### REQ-IMG-015 — 响应字节保真

- The system MUST pass upstream response bytes through unchanged for both JSON and SSE image responses.
- The system MUST NOT decompress, decode, re-encode or re-serialize image payloads, and MUST keep `Content-Type`, framing and body length semantics consistent with the bytes it emits.
- The only permitted response transformations are the existing OpenAI error normalization, status mapping and gateway header injection.
- Inputs: upstream response.
- Outputs: byte-identical body for successful image responses.
- covers: `../../prd.md#fr-29-生图能力`

### REQ-IMG-016 — 生图尝试预算

- An upstream MUST carry an image attempt budget: an integer between `1` and `10`, defaulting to `1`, exposed on the upstream create and update contract and in the upstream editor of the management Web.
- A budget of `1` MUST mean exactly one upstream attempt; a budget above `1` MUST be the maximum number of attempts allowed by `REQ-IMG-011` and MUST NOT be read as a promise to retry that many times.
- The control plane MUST reject values outside `1`–`10` with `422 validation_failed` and MUST enforce the same range in its own storage.
- The configuration snapshot MUST carry the budget per upstream, except that a snapshot built for a core which does not declare `image_attempt_budget` MUST carry `1` or omit the field, because omission means `1`. While such a core is in service, the control plane MUST refuse a budget above `1` with `409 core_feature_unavailable` instead of publishing a value that core would silently ignore.
- The budget MUST NOT change the behavior of chat, responses or embeddings requests; those keep using the snapshot-wide retry attempt limit.
- A create request that omits the budget MUST default to `1`; an update request that omits or nulls it MUST be rejected with `422 validation_failed` (the handler's required-field rule), because an upstream update never preserves the previous value.
- Inputs: upstream create/update body, stored upstream row, configuration snapshot, core capability declaration.
- Outputs: a persisted per-upstream budget, or a structured `422`/`409`.
- covers: `../../prd.md#fr-8-提交前拦截与重试`, `../../prd.md#fr-23-配置发布与兼容性`

## Verification

### VER-IMG-001

- Method: Data-plane HTTP tests against a fake upstream for both image paths, the retired variation path, and an unrelated `/v1/*` path.
- covers: `REQ-IMG-001`
- Pass condition: generations and edits reach the bound upstream; variations returns `410`; the unrelated path returns `404 unknown_endpoint`.

### VER-IMG-002

- Method: Feature, configuration, model-list, and gateway tests with `images.generate` disabled and enabled.
- covers: `REQ-IMG-002`
- Pass condition: the default is disabled and MUST NOT change any core's weight; while enabled, a core that does not declare `images` stays at weight zero when an enabled image model exists and receives no image traffic; while enabled, a declaring, schema-compatible core gets `features.images=true`; after deletion, a declaring, schema-compatible core gets `true` while a non-declaring core stays at weight zero in an image-capable deployment, and a chat-only deployment keeps its weights; disabled image requests return `403 feature_disabled` without an upstream call; `/v1/models` omits image models while disabled, including from non-declaring core snapshots, and lists them after feature deletion; the legacy environment variable only seeds an absent state, warns and leaves a stored value unchanged; while the feature is registered, deployment templates and documentation describe it only as a one-time seed, and after deletion they no longer define it.

### VER-IMG-003

- Method: Generations fixture with all documented fields, two candidate upstreams, and an alias model name.
- covers: `REQ-IMG-003`
- Pass condition: only `model` changes per attempt; every other field reaches the upstream unchanged; the response body is byte-identical.

### VER-IMG-004

- Method: Multipart and JSON edits fixtures. The multipart case carries multiple image files, a mask, a markup and a model field; the JSON case carries `images` with `image_url`/`file_id`, `mask`/`markup` objects and a model field. Hash or compare every non-model part or object before and after the gateway rewrite.
- covers: `REQ-IMG-004`
- Pass condition: multipart file bytes and filenames are unchanged, JSON image objects are unchanged, only `model` differs, duplicate or missing model returns `400`, malformed JSON or boundary returns `400`, and an oversized body returns `413`.

### VER-IMG-005

- Method: SSE fixtures for generation and edit events whose completed payload exceeds 64 KiB and 256 KiB, plus an upstream error event.
- covers: `REQ-IMG-005`
- Pass condition: partial events are emitted without waiting for text semantics, completed-event usage is extracted with top-level `output_tokens` mapped to image output and text output zero, no bytes are dropped, and the error event terminates the attempt without corrupting committed output.

### VER-IMG-006

- Method: Non-stream response fixture with a base64 image larger than the generic inspection limit and a usage object after the image data, plus a fixture without usage.
- covers: `REQ-IMG-006`
- Pass condition: usage is extracted from a response above the generic 1 MiB limit but within `image_nonstream_inspect_bytes`; an absent `output_tokens_details` falls back to top-level `output_tokens` as image output; the no-usage fixture records absent usage and unknown cost.

### VER-IMG-007

- Method: Responses API fixture declaring the `image_generation` tool with base usage in `response.completed.response.usage` and image-tool details in `response.completed.response.tool_usage.image_gen`, plus a fixture omitting `tool_usage`.
- covers: `REQ-IMG-007`
- Pass condition: the request and stream are unchanged, image-tool counters accumulate into the base image dimensions, an omitted `tool_usage` leaves image dimensions null, and no image event is normalized as a protocol error.

### VER-IMG-008

- Method: Usage ingestion and database tests with text-only, image-only and mixed usage objects, streaming `ImagesUsage`, non-stream `ImageGenUsage`, and Responses `tool_usage.image_gen`, including missing detail partitions and omitted `tool_usage`.
- covers: `REQ-IMG-008`
- Pass condition: each reported dimension lands in its own column, streaming and non-stream `output_tokens` fallbacks map to image output with text output zero, Responses tool details come from `tool_usage.image_gen`, text columns exclude image tokens, no dimension is derived by subtraction, and absent partitions remain null.

### VER-IMG-009

- Method: Cost tests with separate text and image rates, a missing image rate, and a zero-usage dimension.
- covers: `REQ-IMG-009`
- Pass condition: each dimension uses its matching rate, a missing image rate yields unknown cost and increments the counter, and no text rate or zero substitutes for an image rate.

### VER-IMG-010

- Method: Routing and authorization tests for aliases, allowlists, disabled models, capability policies and an empty candidate set.
- covers: `REQ-IMG-010`
- Pass condition: image requests produce the same resolution and authorization outcomes as chat requests, with `404`, `403` and `503` matching the specified cases.

### VER-IMG-011

- Method: Fake upstream that returns a retryable failure on the first two attempts and then succeeds, plus a second candidate that would succeed; one run at the default budget, one run with a budget of `3`, and one run whose first attempt ends in a first-byte timeout.
- covers: `REQ-IMG-011`
- Pass condition: at the default budget exactly one upstream call is observed and the terminal response is the normalized failure; at budget `3` exactly three calls are observed against the same upstream and the terminal response is the successful one; the second candidate is never called; the first-byte-timeout run performs exactly one attempt.

### VER-IMG-012

- Method: Configuration validation and request tests for body limits, first-byte timeout and idle timeout.
- covers: `REQ-IMG-012`
- Pass condition: invalid configuration is rejected, an oversized body returns `413`, and a slow upstream terminates at the configured timeout with the existing error class.

### VER-IMG-013

- Method: Metrics scraping and log inspection after image requests with prompts, images and base64 payloads.
- covers: `REQ-IMG-013`
- Pass condition: the `images` endpoint label counts the requests, usage facts carry the expected metadata, and no prompt, image or base64 content appears in logs.

### VER-IMG-014

- Method: OpenAPI schema validation and contract tests for both image paths and the retired variation path.
- covers: `REQ-IMG-014`
- Pass condition: every documented request and response variant validates against `openapi.yaml`, the `410` response is declared, and the documented limits match the runtime configuration.

### VER-IMG-015

- Method: Byte comparison between the fake upstream response and the downstream response for JSON and SSE image bodies.
- covers: `REQ-IMG-015`
- Pass condition: bodies are byte-identical for successful responses; only gateway headers and permitted error normalization differ.

### VER-IMG-016

- Method: API, storage, snapshot and Web editor tests for the image attempt budget: `0`, `1`, `10` and `11`, a create request that omits the value, an update request that omits it, an update request that nulls it, an update request whose value has the wrong JSON type, with a core that declares the `image_attempt_budget` capability and one that does not.
- covers: `REQ-IMG-016`
- Pass condition: `0` and `11` are rejected with `422`, `1` and `10` persist and round-trip through create, update and read, a create that omits the budget stores `1`, an update that omits or nulls it is rejected with `422`, a wrong JSON type is rejected with `400 malformed_request`, the upstream editor renders the field with the `1`–`10` range, the snapshot carries the value per upstream, a value above `1` is refused with `409` while a non-declaring core is in service and is published once it is gone, and chat requests keep using the existing snapshot-wide retry attempt limit.

## Related ADRs

- [`../../adr/0003-core-config-and-usage-boundary.md`](../../adr/0003-core-config-and-usage-boundary.md)
- [`../../adr/0009-global-models-with-upstream-capabilities.md`](../../adr/0009-global-models-with-upstream-capabilities.md)
- [`../../adr/0017-upstream-model-bindings.md`](../../adr/0017-upstream-model-bindings.md)
- [`../../adr/0019-token-dimensions-stored-not-derived.md`](../../adr/0019-token-dimensions-stored-not-derived.md)
- [`../../adr/0033-feature-lifecycle-and-typed-controls.md`](../../adr/0033-feature-lifecycle-and-typed-controls.md)
- [`../../adr/0042-image-endpoint-uncharged-failure-retry.md`](../../adr/0042-image-endpoint-uncharged-failure-retry.md)

## Visual Evidence

- None

## References

- `./IMPLEMENTATION.md`
- `./HISTORY.md`
