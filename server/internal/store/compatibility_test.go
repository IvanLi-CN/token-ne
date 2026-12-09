package store

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestValidateCompatibility(t *testing.T) {
	valid := json.RawMessage(`{
		"endpoint_paths":{"chat_completions":"/chat/completions"},
		"request_headers":{"X-Title":"token-ne"},
		"body_defaults":{"temperature":0.2},
		"rewrite_ops":[{"op":"set","path":"/thinking/type","value":"enabled","when":{"path":"/reasoning_effort","exists":true,"not_equals":"none"}}],
		"transform_options":{"response_format_downgrade":true,"user_id_normalize":true},
		"session_header":{"name":"x-opencode-session","source":"affinity","hash":true}
	}`)
	if e := ValidateCompatibility(valid); e != nil {
		t.Fatalf("valid compatibility rejected: %+v", e)
	}
	for _, tc := range []struct {
		name string
		raw  string
		path string
	}{
		{"unknown field", `{"unknown":true}`, "compatibility"},
		{"bad endpoint kind", `{"endpoint_paths":{"other":"/x"}}`, "compatibility.endpoint_paths.other"},
		{"bad endpoint path", `{"endpoint_paths":{"chat_completions":"https://evil"}}`, "compatibility.endpoint_paths.chat_completions"},
		{"forbidden header", `{"request_headers":{"Authorization":"Bearer x"}}`, "compatibility.request_headers.Authorization"},
		{"origin header", `{"request_headers":{"Origin":"https://admin.example"}}`, "compatibility.request_headers.Origin"},
		{"header newline", `{"request_headers":{"X-Title":"a\nb"}}`, "compatibility.request_headers.X-Title"},
		{"reserved body", `{"body_defaults":{"model":"x"}}`, "compatibility.body_defaults.model"},
		{"reserved rewrite", `{"rewrite_ops":[{"op":"delete","path":"/messages"}]}`, "compatibility.rewrite_ops[0]"},
		{"unknown op", `{"rewrite_ops":[{"op":"explode","path":"/x"}]}`, "compatibility.rewrite_ops[0]"},
		{"bad session source", `{"session_header":{"name":"x-s","source":"client"}}`, "compatibility.session_header.source"},
		{"session conflict", `{"request_headers":{"x-s":"v"},"session_header":{"name":"x-s","source":"uuid"}}`, "compatibility.session_header.name"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := ValidateCompatibility(json.RawMessage(tc.raw))
			if e == nil || e.Path != tc.path {
				t.Fatalf("got %+v, want path %s", e, tc.path)
			}
		})
	}
}

func TestCompatibilityFeaturesAndAudit(t *testing.T) {
	raw := json.RawMessage(`{
		"endpoint_paths":{"chat_completions":"/chat/completions"},
		"request_headers":{"X-Title":"token-ne"},
		"body_defaults":{"temperature":0.2},
		"rewrite_ops":[{"op":"delete","path":"/reasoning_effort"}],
		"session_header":{"name":"x-opencode-session","source":"affinity","hash":true}
	}`)
	features := CompatibilityFeatures(raw)
	want := []string{
		FeatureUpstreamEndpointPaths,
		FeatureUpstreamRequestHeaders,
		FeatureUpstreamBodyDefaults,
		FeatureUpstreamRewriteOps,
		FeatureUpstreamSessionHeader,
	}
	if strings.Join(features, ",") != strings.Join(want, ",") {
		t.Fatalf("features = %v", features)
	}
	audit := string(CompatibilityAudit(raw))
	if strings.Contains(audit, "token-ne") || !strings.Contains(audit, "request_headers") || !strings.Contains(audit, "session_header") {
		t.Fatalf("audit = %s", audit)
	}
}
