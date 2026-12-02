# 协议转换主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 主题新增前，core 只替换 `model` 并把下游路径追加到上游 `base_url`；PRD 把 Anthropic/Gemini 协议与协议转换列为后续演进。
- 本主题只增加 OpenAI Responses 与 Chat Completions 的双向转换；Anthropic、Gemini、Bedrock、embeddings、images 与 audio 仍是非目标。
- `wire_protocol` 缺失时行为与既有透传完全一致；现有上游配置无需迁移，配置 schema 版本不变。
- 非空 `wire_protocol` 由 core 能力 `protocol_conversion` 门禁；滚动升级完成前不得启用。

## Replacements / Background

- 触发事实：下游 `/v1/responses` 请求中的 `function_call_output.output[]` 携带 `input_image`，上游只接受文本 tool content，返回 `400 function_call_output only supports text content parts`。客户端切到 Chat Completions 后成功，说明差异在协议形状而不是模型能力。
- 选择在上游声明固定线协议，而不是自动探测：探测有请求成本、可能触发上游 WAF，且一次成功不能证明端点与模型都支持。
- 选择转换由 core 执行：控制面没有请求上下文，也无法在提交前处理 SSE；把转换放在 core 才能复用现有重试、提交闸门、用量与出口归属。
- 选择显式失败并外提工具结果图片：静默丢弃会造成不可见语义损失；把图片 stringify 会把 base64 送进文本 tokenizer。
- 选择协议匹配候选优先：不重新引入权重或优先级，同时避免 UUID 靠前的异协议上游抢走可原生承接的流量。

## Related Changes

- None. Record PR, commit, review, and compatibility references here; do not add task history to `SPEC.md`.

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
