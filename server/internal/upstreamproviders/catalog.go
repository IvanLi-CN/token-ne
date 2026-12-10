package upstreamproviders

import (
	"encoding/json"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

// CatalogVersion increments whenever any preset changes. The management API
// exposes it with the data; the audit records it at save time.
const CatalogVersion = 2

type Preset struct {
	ID                   string               `json:"id"`
	Label                string               `json:"label"`
	BaseURL              string               `json:"base_url"`
	AuthStyle            string               `json:"auth_style"`
	WireProtocol         *string              `json:"wire_protocol,omitempty"`
	Compatibility        *store.Compatibility `json:"compatibility,omitempty"`
	DocsURL              string               `json:"docs_url,omitempty"`
	TestModel            string               `json:"test_model,omitempty"`
	RequiredCapabilities []string             `json:"required_capabilities,omitempty"`
}

func raw(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

func op(o string, path string, value any) store.RewriteOp {
	return store.RewriteOp{Op: o, Path: path, Value: raw(value)}
}

func opWhen(o, path string, value any, when *store.RewriteWhen) store.RewriteOp {
	return store.RewriteOp{Op: o, Path: path, Value: raw(value), When: when}
}

func delWhen(path string, when *store.RewriteWhen) store.RewriteOp {
	return store.RewriteOp{Op: "delete", Path: path, When: when}
}

func when(path string, equals any) *store.RewriteWhen {
	return &store.RewriteWhen{Path: path, Equals: raw(equals)}
}

func whenExists(path string) *store.RewriteWhen {
	return &store.RewriteWhen{Path: path, Exists: new(true)}
}

func whenNotEquals(path string, notEquals any) *store.RewriteWhen {
	return &store.RewriteWhen{Path: path, Exists: new(true), NotEquals: raw(notEquals)}
}

// Catalog returns the built-in preset set. Presets are data: adding a provider
// is a catalog change, not a core release. Each compatibility field is gated by
// the capabilities the core declares.
func Catalog() []Preset {
	presets := []Preset{
		{
			ID: "openai", Label: "OpenAI", BaseURL: "https://api.openai.com",
			AuthStyle: "bearer", DocsURL: "https://platform.openai.com/docs",
		},
		{
			ID: "openrouter", Label: "OpenRouter", BaseURL: "https://openrouter.ai/api",
			AuthStyle: "bearer", DocsURL: "https://openrouter.ai/docs",
			Compatibility: &store.Compatibility{
				RequestHeaders: map[string]string{"X-Title": "token-ne"},
			},
		},
		{
			ID: "deepseek", Label: "DeepSeek", BaseURL: "https://api.deepseek.com",
			AuthStyle: "bearer", DocsURL: "https://api-docs.deepseek.com",
			Compatibility: &store.Compatibility{
				RewriteOps: []store.RewriteOp{
					opWhen("set", "/thinking/type", "enabled", whenNotEquals("/reasoning_effort", "none")),
					opWhen("set", "/thinking/type", "disabled", when("/reasoning_effort", "none")),
					delWhen("/reasoning_effort", when("/reasoning_effort", "none")),
					opWhen("set", "/response_format/type", "json_object", when("/response_format/type", "json_schema")),
					delWhen("/response_format/json_schema", when("/response_format/type", "json_object")),
				},
			},
		},
		{
			ID: "kimi", Label: "Kimi / Moonshot", BaseURL: "https://api.moonshot.cn",
			AuthStyle: "bearer", DocsURL: "https://platform.moonshot.cn/docs",
		},
		{
			ID: "qwen", Label: "通义千问", BaseURL: "https://dashscope.aliyuncs.com/compatible-mode",
			AuthStyle: "bearer", WireProtocol: new("openai_chat_completions"),
			DocsURL: "https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope",
			Compatibility: &store.Compatibility{
				RewriteOps: []store.RewriteOp{
					opWhen("set", "/enable_thinking", true, whenNotEquals("/reasoning_effort", "none")),
					opWhen("set", "/enable_thinking", false, when("/reasoning_effort", "none")),
				},
			},
		},
		{
			ID: "minimax", Label: "MiniMax", BaseURL: "https://api.minimaxi.com",
			AuthStyle: "bearer", DocsURL: "https://platform.minimaxi.com/document/guides/chat-completion",
			Compatibility: &store.Compatibility{
				RewriteOps: []store.RewriteOp{
					opWhen("set", "/response_format", "base64", when("/response_format", "b64_json")),
				},
			},
		},
		{
			ID: "groq", Label: "Groq", BaseURL: "https://api.groq.com/openai",
			AuthStyle: "bearer", WireProtocol: new("openai_chat_completions"),
			DocsURL: "https://console.groq.com/docs/openai",
			Compatibility: &store.Compatibility{
				RewriteOps: []store.RewriteOp{
					{Op: "set_if_absent", Path: "/reasoning_format", Value: raw("parsed"), When: whenExists("/reasoning_effort")},
				},
			},
		},
		{
			ID: "xai", Label: "xAI", BaseURL: "https://api.x.ai",
			AuthStyle: "bearer", DocsURL: "https://docs.x.ai",
		},
		{
			ID: "fireworks", Label: "Fireworks", BaseURL: "https://api.fireworks.ai/inference",
			AuthStyle: "bearer", WireProtocol: new("openai_chat_completions"),
			DocsURL: "https://docs.fireworks.ai",
		},
		{
			ID: "opencode-zen", Label: "OpenCode Zen", BaseURL: "https://opencode.ai/inference",
			AuthStyle: "bearer", DocsURL: "https://opencode.ai/docs/zen",
		},
		{
			ID: "opencode-go", Label: "OpenCode Go", BaseURL: "https://opencode.ai/inference/go/openai",
			AuthStyle: "bearer", DocsURL: "https://opencode.ai/docs/console/go",
			Compatibility: &store.Compatibility{
				SessionHeader: &store.SessionHeader{Name: "x-opencode-session", Source: "affinity", Hash: true},
			},
		},
		{
			ID: "commandcode", Label: "Command Code", BaseURL: "https://api.commandcode.ai/provider",
			AuthStyle: "bearer", DocsURL: "https://commandcode.ai/docs/provider",
		},
		{
			ID: "zhipu", Label: "智谱 GLM", BaseURL: "https://open.bigmodel.cn/api/paas/v4",
			AuthStyle: "bearer", WireProtocol: new("openai_chat_completions"),
			DocsURL: "https://open.bigmodel.cn/dev/api",
			Compatibility: &store.Compatibility{
				EndpointPaths: map[string]string{"chat_completions": "/chat/completions"},
				RewriteOps: []store.RewriteOp{
					opWhen("set", "/thinking/type", "enabled", whenNotEquals("/reasoning_effort", "none")),
					opWhen("set", "/thinking/type", "disabled", when("/reasoning_effort", "none")),
					{Op: "set", Path: "/tool_choice", Value: raw("auto"), When: whenExists("/tool_choice")},
					opWhen("set", "/response_format/type", "json_object", when("/response_format/type", "json_schema")),
					delWhen("/response_format/json_schema", when("/response_format/type", "json_object")),
				},
				TransformOptions: &store.TransformOptions{
					UserIDNormalize:   true,
					RequestIDFallback: true,
				},
			},
		},
		{
			ID: "perplexity", Label: "Perplexity", BaseURL: "https://api.perplexity.ai",
			AuthStyle: "bearer", WireProtocol: new("openai_chat_completions"),
			DocsURL: "https://docs.perplexity.ai",
			Compatibility: &store.Compatibility{
				EndpointPaths: map[string]string{"chat_completions": "/chat/completions"},
			},
		},
	}
	for i := range presets {
		if presets[i].Compatibility != nil {
			b, _ := json.Marshal(presets[i].Compatibility)
			presets[i].RequiredCapabilities = store.CompatibilityFeatures(b)
		}
		if presets[i].WireProtocol != nil {
			presets[i].RequiredCapabilities = append(presets[i].RequiredCapabilities, store.FeatureProtocolConversion)
		}
	}
	return presets
}

func Find(id string) (Preset, bool) {
	for _, preset := range Catalog() {
		if preset.ID == id {
			return preset, true
		}
	}
	return Preset{}, false
}
