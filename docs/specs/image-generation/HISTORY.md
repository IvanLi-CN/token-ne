# 生图能力与图像计费 主题历史

> 这里记录主题局部生命周期、替换、兼容性与必要背景；完整 ADR 取舍保留在 `docs/adr/`。单次任务流水账不放这里，规范正文仍以 `./SPEC.md` 为准。

## Lifecycle / Compatibility

- 门禁迁移：`features.images` 的目标权威是实验性功能 `images.generate`；`IMAGE_GENERATION_ENABLED` 只保留为一次性迁移种子，之后忽略并告警。
- 关闭行为：功能关闭时 `/v1/models` 不返回图像模型，两个图像端点返回 `403 feature_disabled`。
- 新增主题，`Lifecycle=active`。需求来源是 `../../prd.md` 的 FR-3 数据面端点清单与 FR-29 生图能力：新增 `/v1/images/generations` 与 `/v1/images/edits`，并把 `/v1/images/variations` 明确为 `410` 退役端点。
- `features.images` 是配置快照的新增布尔能力；缺失该字段的旧 core 不得接收图像流量。
- 图像 token 列与 image 价格列均为可空新增维度，不重算历史用量，不改变既有文本、音频与推理维度。
- 生图重试放开：`REQ-IMG-011` 从「只执行一次上游尝试」改为「同一候选的未计费失败可重试」，次数由上游级尝试预算给出；新增 `REQ-IMG-016` 与上游级字段 `image_max_attempts`，快照新增该字段并要求 core 声明 `image_attempt_budget`，未声明该能力的 core 在服务时写入大于 1 返回 `409 core_feature_unavailable`。

## Replacements / Background

- 模型目录与价格快照此前已经包含图像模型（例如 `google/gemini-*-image`、`openai/gpt-image-1.5`、`nvidia/qwen-image`），但数据面没有图像端点，图像模型只能通过 chat 或 responses 的图像内容间接使用。
- OpenAI 当前协议把图像生成与图像编辑放在 Images API，并允许 `stream` 与 `partial_images`；edits 支持 multipart 与 JSON，generations 使用 JSON；`/v1/images/variations` 已标记退役并定义 `410`。
- Images API 与 Responses `image_generation` tool 都会被下游调用，因此本主题同时覆盖两套协议；非 OpenAI 兼容的图像协议不在本主题范围内。
- 官方 usage 已把文本与图像 token 分开上报，官方价格表也按文本输入、图像输入、缓存图像输入、文本输出、图像输出分别定价；本主题只要求价格配置承载这些维度，不在运行时猜测价格。
- 图像模型可能继续通过 `/v1/chat/completions` 返回图像内容；该路径沿用现有透明代理，不新增专门契约。
- 生图与文本的重试语义此前相反：文本可换候选重试默认最多 3 次（存在兜底候选时 4 次），生图只尝试一次。差异来自图像生成的计费副作用与更大的请求体。现在按「失败是否可能已计费」重新划界：未计费失败在同一候选内可重试，计费不确定失败不重试。上游是否已经扣费在系统中不可观测，因此该判定是假设而不是保证。

## Related Changes

- None

## References

- `./SPEC.md`
- `./IMPLEMENTATION.md`
