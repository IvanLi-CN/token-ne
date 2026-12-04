use serde_json::Value;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct UsageTokens {
    pub input: Option<u64>,
    pub cached_input: Option<u64>,
    pub cache_write: Option<u64>,
    pub audio_input: Option<u64>,
    pub audio_output: Option<u64>,
    pub output: Option<u64>,
    pub reasoning: Option<u64>,
    pub total: Option<u64>,
    pub text_input: Option<u64>,
    pub text_output: Option<u64>,
    /// 图像输入（不含缓存图像输入）。
    pub image_input: Option<u64>,
    /// 图像输出；流式 `ImagesUsage` 的顶层 `output_tokens` 就是它。
    pub image_output: Option<u64>,
    /// 缓存图像输入；provider 不报告该分区时保持 null。
    pub cached_image_input: Option<u64>,
}

/// The tokens that bill at the plain text rates: the inclusive total minus every
/// detail counter that has its own rate. A negative result means the provider's
/// details exceed its own total, so the dimension is unknown rather than zero —
/// the control plane stores it empty instead of guessing.
fn text_part(total: Option<u64>, details: &[Option<u64>]) -> Option<u64> {
    total.and_then(|total| {
        details
            .iter()
            .try_fold(total, |left, detail| left.checked_sub(detail.unwrap_or(0)))
    })
}

/// 图像输入维度不包含缓存图像；provider 的明细超出自身总量时保持未知。
fn exclusive(total: Option<u64>, cached: Option<u64>) -> Option<u64> {
    total.and_then(|total| total.checked_sub(cached.unwrap_or(0)))
}

impl UsageTokens {
    pub(in crate::proxy) fn from_json(usage: &Value) -> Option<Self> {
        // Anthropic reports input_tokens without the cache read/write counters,
        // while OpenAI-compatible totals include their cached/audio details.
        // Normalize the Anthropic shape into the inclusive shape the control
        // plane's subset arithmetic expects; otherwise a 1000-token prompt with
        // 200 cache-write tokens is billed as 800 input + 200 write.
        // Anthropic 的 input_tokens 不含缓存计数且没有 total_tokens；OpenAI 的
        // chat/responses/images usage 都带 total_tokens，input_tokens 本身已是
        // 包含缓存的完整输入，不能再加一次缓存计数。
        let anthropic = usage.get("input_tokens").is_some() && usage.get("total_tokens").is_none();
        let mut input = usage["input_tokens"]
            .as_u64()
            .or_else(|| usage["prompt_tokens"].as_u64());
        let cached_input = usage["input_tokens_details"]["cached_tokens"]
            .as_u64()
            .or_else(|| usage["prompt_tokens_details"]["cached_tokens"].as_u64())
            .or_else(|| usage["cache_read_input_tokens"].as_u64());
        let cache_write = usage["cache_creation_input_tokens"]
            .as_u64()
            .or_else(|| usage["input_tokens_details"]["cache_creation_tokens"].as_u64())
            .or_else(|| usage["prompt_tokens_details"]["cache_write_tokens"].as_u64());
        let output = usage["output_tokens"]
            .as_u64()
            .or_else(|| usage["completion_tokens"].as_u64());
        if anthropic && let Some(base) = input {
            input = Some(base + cached_input.unwrap_or(0) + cache_write.unwrap_or(0));
        }
        let total = if anthropic {
            input.zip(output).map(|(i, o)| i + o)
        } else {
            usage["total_tokens"].as_u64()
        };
        let audio_input = usage["input_tokens_details"]["audio_tokens"]
            .as_u64()
            .or_else(|| usage["prompt_tokens_details"]["audio_tokens"].as_u64());
        let audio_output = usage["output_tokens_details"]["audio_tokens"]
            .as_u64()
            .or_else(|| usage["completion_tokens_details"]["audio_tokens"].as_u64());
        let reasoning = usage["output_tokens_details"]["reasoning_tokens"]
            .as_u64()
            .or_else(|| usage["completion_tokens_details"]["reasoning_tokens"].as_u64());
        // 图像维度只取 provider 显式报告的分区；没有任何图像明细时保持 null。
        let cached_image_input =
            usage["input_tokens_details"]["cached_tokens_details"]["cached_image_tokens"]
                .as_u64()
                .or_else(|| usage["input_tokens_details"]["cached_image_tokens"].as_u64())
                .or_else(|| usage["prompt_tokens_details"]["cached_image_tokens"].as_u64())
                .or_else(|| usage["cached_tokens_details"]["cached_image_tokens"].as_u64());
        let image_input_total = usage["input_tokens_details"]["image_tokens"]
            .as_u64()
            .or_else(|| usage["prompt_tokens_details"]["image_tokens"].as_u64());
        let image_input = exclusive(image_input_total, cached_image_input);
        let image_output = usage["output_tokens_details"]["image_tokens"]
            .as_u64()
            .or_else(|| usage["completion_tokens_details"]["image_tokens"].as_u64());
        // text_tokens 是包含缓存文本的文本总数；缓存文本与缓存图像都要从
        // 输入费率维度扣除。部分 ImagesUsage 只在 cached_tokens_details 里
        // 报告缓存图像而没有 cached_tokens，此时用它作为缓存总量。
        let cached_total = cached_input.or(cached_image_input);
        let cached_text =
            cached_total.map(|total| total.saturating_sub(cached_image_input.unwrap_or(0)));
        let text_input = usage["input_tokens_details"]["text_tokens"]
            .as_u64()
            .and_then(|text| text.checked_sub(cached_text.unwrap_or(0)))
            .or_else(|| {
                text_part(
                    input,
                    &[cached_total, cache_write, audio_input, image_input],
                )
            });
        let text_output = usage["output_tokens_details"]["text_tokens"]
            .as_u64()
            .or_else(|| text_part(output, &[audio_output, reasoning, image_output]));
        let tokens = Self {
            text_input,
            text_output,
            input,
            cached_input,
            output,
            cache_write,
            audio_input,
            audio_output,
            reasoning,
            total,
            image_input,
            image_output,
            cached_image_input,
        };
        (tokens != Self::default()).then_some(tokens)
    }

    /// Images API 的 usage：顶层 `output_tokens` 是图像输出。
    /// `output_tokens_details` 缺失时文本输出为 0，不从总量里相减。
    pub(in crate::proxy) fn from_image_usage(usage: &Value) -> Option<Self> {
        let mut tokens = Self::from_json(usage)?;
        let has_details = usage.get("output_tokens_details").is_some_and(|details| {
            details.is_object()
                && (details.get("text_tokens").is_some() || details.get("image_tokens").is_some())
        });
        if !has_details && let Some(output) = tokens.output {
            tokens.image_output = Some(output);
            tokens.text_output = Some(0);
        }
        Some(tokens)
    }

    /// Responses 图像工具明细：只覆盖图像维度，不借用基础模型的 token。
    fn merge_image_tool(&mut self, tool: &Value) {
        fn add(left: Option<u64>, right: Option<u64>) -> Option<u64> {
            match (left, right) {
                (Some(left), Some(right)) => left.checked_add(right),
                (None, right) => right,
                (left, None) => left,
            }
        }
        let cached = tool["cached_tokens_details"]["cached_image_tokens"]
            .as_u64()
            .or_else(|| tool["input_tokens_details"]["cached_image_tokens"].as_u64())
            .or_else(|| tool["cached_image_tokens"].as_u64());
        if let Some(cached) = cached {
            self.cached_image_input = add(self.cached_image_input, Some(cached));
        }
        let image_input = tool["input_tokens_details"]["image_tokens"]
            .as_u64()
            .or_else(|| tool["image_tokens"].as_u64());
        if let Some(image_input) = image_input {
            self.image_input = add(self.image_input, exclusive(Some(image_input), cached));
        }
        // Tool usage is separate from the base model usage. Its text partition
        // still bills at text rates, so merge it instead of dropping it.
        let text_input = tool["input_tokens_details"]["text_tokens"].as_u64();
        let text_output = tool["output_tokens_details"]["text_tokens"].as_u64();
        let cached_text = tool["cached_tokens_details"]["cached_text_tokens"]
            .as_u64()
            .or_else(|| tool["input_tokens_details"]["cached_text_tokens"].as_u64());
        self.text_input = add(self.text_input, text_input);
        self.text_output = add(self.text_output, text_output);
        self.cached_input = add(self.cached_input, cached_text);
        self.input = add(self.input, tool["input_tokens"].as_u64());
        self.output = add(self.output, tool["output_tokens"].as_u64());
        self.total = add(self.total, tool["total_tokens"].as_u64());
        let has_details = tool.get("output_tokens_details").is_some_and(|details| {
            details.is_object()
                && (details.get("text_tokens").is_some() || details.get("image_tokens").is_some())
        });
        if has_details {
            if let Some(image) = tool["output_tokens_details"]["image_tokens"].as_u64() {
                self.image_output = add(self.image_output, Some(image));
            }
        } else if let Some(output) = tool["output_tokens"].as_u64() {
            self.image_output = add(self.image_output, Some(output));
        }
    }
}

/// Responses 的 `response.completed` 带基础 usage，图像工具明细在 `tool_usage.image_gen`。
/// 缺少 `tool_usage` 时图像维度保持 null，不能复用基础模型 token。
pub(in crate::proxy) fn response_usage(value: &Value) -> Option<UsageTokens> {
    let response = value.get("response").unwrap_or(value);
    let mut usage = UsageTokens::from_json(&response["usage"]);
    if let Some(tool) = response
        .get("tool_usage")
        .and_then(|tool| tool.get("image_gen"))
    {
        let mut merged = usage.take().unwrap_or_default();
        merged.merge_image_tool(tool);
        usage = (merged != UsageTokens::default()).then_some(merged);
    }
    usage
}
