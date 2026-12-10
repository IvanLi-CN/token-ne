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
        {
          op: "set",
          path: "/thinking/type",
          value: "enabled",
          when: { path: "/reasoning_effort", exists: true, not_equals: "none" },
        },
        {
          op: "set",
          path: "/thinking/type",
          value: "disabled",
          when: { path: "/reasoning_effort", equals: "none" },
        },
        {
          op: "delete",
          path: "/reasoning_effort",
          when: { path: "/reasoning_effort", equals: "none" },
        },
        {
          op: "set",
          path: "/response_format/type",
          value: "json_object",
          when: { path: "/response_format/type", equals: "json_schema" },
        },
        {
          op: "delete",
          path: "/response_format/json_schema",
          when: { path: "/response_format/type", equals: "json_object" },
        },
      ],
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
      rewrite_ops: [
        {
          op: "set",
          path: "/enable_thinking",
          value: true,
          when: { path: "/reasoning_effort", exists: true, not_equals: "none" },
        },
        {
          op: "set",
          path: "/enable_thinking",
          value: false,
          when: { path: "/reasoning_effort", equals: "none" },
        },
      ],
    },
    required_capabilities: ["upstream_rewrite_ops", "protocol_conversion"],
    docs_url: "https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope",
  },
  {
    id: "minimax",
    label: "MiniMax",
    base_url: "https://api.minimaxi.com",
    auth_style: "bearer",
    compatibility: {
      rewrite_ops: [
        {
          op: "set",
          path: "/response_format",
          value: "base64",
          when: { path: "/response_format", equals: "b64_json" },
        },
      ],
    },
    required_capabilities: ["upstream_rewrite_ops"],
    docs_url: "https://platform.minimaxi.com/document/guides/chat-completion",
  },
  {
    id: "groq",
    label: "Groq",
    base_url: "https://api.groq.com/openai",
    auth_style: "bearer",
    wire_protocol: "openai_chat_completions",
    compatibility: {
      rewrite_ops: [
        {
          op: "set_if_absent",
          path: "/reasoning_format",
          value: "parsed",
          when: { path: "/reasoning_effort", exists: true },
        },
      ],
    },
    required_capabilities: ["upstream_rewrite_ops", "protocol_conversion"],
    docs_url: "https://console.groq.com/docs/openai",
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
    required_capabilities: ["protocol_conversion"],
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
    id: "commandcode",
    label: "Command Code",
    base_url: "https://api.commandcode.ai/provider",
    auth_style: "bearer",
    docs_url: "https://commandcode.ai/docs/provider",
  },
  {
    id: "zhipu",
    label: "智谱 GLM",
    base_url: "https://open.bigmodel.cn/api/paas/v4",
    auth_style: "bearer",
    wire_protocol: "openai_chat_completions",
    compatibility: {
      endpoint_paths: { chat_completions: "/chat/completions" },
      rewrite_ops: [
        {
          op: "set",
          path: "/thinking/type",
          value: "enabled",
          when: { path: "/reasoning_effort", exists: true, not_equals: "none" },
        },
        {
          op: "set",
          path: "/thinking/type",
          value: "disabled",
          when: { path: "/reasoning_effort", equals: "none" },
        },
        {
          op: "set",
          path: "/tool_choice",
          value: "auto",
          when: { path: "/tool_choice", exists: true },
        },
        {
          op: "set",
          path: "/response_format/type",
          value: "json_object",
          when: { path: "/response_format/type", equals: "json_schema" },
        },
        {
          op: "delete",
          path: "/response_format/json_schema",
          when: { path: "/response_format/type", equals: "json_object" },
        },
      ],
      transform_options: {
        user_id_normalize: true,
        request_id_fallback: true,
      },
    },
    required_capabilities: [
      "upstream_endpoint_paths",
      "upstream_rewrite_ops",
      "protocol_conversion",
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
    required_capabilities: ["upstream_endpoint_paths", "protocol_conversion"],
    docs_url: "https://docs.perplexity.ai",
  },
];
