import type { ProviderPreset } from "../../features/upstreams/api";

/**
 * Demo-only mirror of the control-plane provider catalog. Keep the shape and
 * ids aligned with `server/internal/upstreamproviders/catalog.go`; the demo
 * must stay deterministic and must not call the real API.
 */
export const demoProviderCatalog: ProviderPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    base_url: "https://api.openai.com",
    auth_style: "bearer",
    docs_url: "https://platform.openai.com/docs",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    base_url: "https://openrouter.ai/api",
    auth_style: "bearer",
    compatibility: { request_headers: { "X-Title": "token-ne" } },
    required_capabilities: ["upstream_request_headers"],
    docs_url: "https://openrouter.ai/docs",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    base_url: "https://api.deepseek.com",
    auth_style: "bearer",
    compatibility: {
      rewrite_ops: [
        { op: "set_if_absent", path: "/thinking/type", value: "disabled" },
        { op: "delete", path: "/reasoning_effort" },
      ],
      transform_options: { response_format_downgrade: true },
    },
    required_capabilities: ["upstream_rewrite_ops"],
    docs_url: "https://api-docs.deepseek.com",
  },
  {
    id: "kimi",
    label: "Kimi / Moonshot",
    base_url: "https://api.moonshot.cn",
    auth_style: "bearer",
    docs_url: "https://platform.moonshot.cn/docs",
  },
  {
    id: "qwen",
    label: "通义千问",
    base_url: "https://dashscope.aliyuncs.com/compatible-mode",
    auth_style: "bearer",
    wire_protocol: "openai_chat_completions",
    compatibility: {
      body_defaults: { enable_thinking: false, thinking_budget: 0 },
    },
    required_capabilities: ["upstream_body_defaults"],
    docs_url: "https://help.aliyun.com/zh/model-studio",
  },
  {
    id: "minimax",
    label: "MiniMax",
    base_url: "https://api.minimaxi.com",
    auth_style: "bearer",
    compatibility: {
      rewrite_ops: [{ op: "set", path: "/response_format", value: "b64_json" }],
    },
    required_capabilities: ["upstream_rewrite_ops"],
    docs_url: "https://platform.minimaxi.com/document",
  },
  {
    id: "groq",
    label: "Groq",
    base_url: "https://api.groq.com/openai",
    auth_style: "bearer",
    wire_protocol: "openai_chat_completions",
    compatibility: {
      body_defaults: { reasoning_format: "hidden", reasoning_effort: "medium" },
    },
    required_capabilities: ["upstream_body_defaults"],
    docs_url: "https://console.groq.com/docs",
  },
  {
    id: "xai",
    label: "xAI",
    base_url: "https://api.x.ai",
    auth_style: "bearer",
    docs_url: "https://docs.x.ai",
  },
  {
    id: "fireworks",
    label: "Fireworks",
    base_url: "https://api.fireworks.ai/inference",
    auth_style: "bearer",
    wire_protocol: "openai_chat_completions",
    docs_url: "https://docs.fireworks.ai",
  },
  {
    id: "opencode-zen",
    label: "OpenCode Zen",
    base_url: "https://opencode.ai/inference",
    auth_style: "bearer",
    docs_url: "https://opencode.ai/docs/zen",
  },
  {
    id: "opencode-go",
    label: "OpenCode Go",
    base_url: "https://opencode.ai/inference/go/openai",
    auth_style: "bearer",
    compatibility: {
      session_header: { name: "x-opencode-session", source: "affinity", hash: true },
    },
    required_capabilities: ["upstream_session_header"],
    docs_url: "https://opencode.ai/docs/console/go",
  },
  {
    id: "zhipu",
    label: "智谱 GLM",
    base_url: "https://open.bigmodel.cn/api/paas/v4",
    auth_style: "bearer",
    wire_protocol: "openai_chat_completions",
    compatibility: {
      endpoint_paths: { chat_completions: "/chat/completions" },
      body_defaults: { thinking: { type: "disabled" } },
      rewrite_ops: [
        { op: "set_if_absent", path: "/thinking/type", value: "disabled" },
        { op: "delete", path: "/reasoning_effort" },
      ],
      transform_options: {
        tool_choice_auto: true,
        response_format_downgrade: true,
        user_id_normalize: true,
        request_id_fallback: true,
      },
    },
    required_capabilities: [
      "upstream_endpoint_paths",
      "upstream_body_defaults",
      "upstream_rewrite_ops",
    ],
    docs_url: "https://open.bigmodel.cn/dev/api",
  },
  {
    id: "perplexity",
    label: "Perplexity",
    base_url: "https://api.perplexity.ai",
    auth_style: "bearer",
    wire_protocol: "openai_chat_completions",
    compatibility: {
      endpoint_paths: { chat_completions: "/chat/completions" },
    },
    required_capabilities: ["upstream_endpoint_paths"],
    docs_url: "https://docs.perplexity.ai",
  },
];
