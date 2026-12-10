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
		{"request id header", `{"request_headers":{"X-Request-Id":"x"}}`, "compatibility.request_headers.X-Request-Id"},
		{"origin header", `{"request_headers":{"Origin":"https://admin.example"}}`, "compatibility.request_headers.Origin"},
		{"header newline", `{"request_headers":{"X-Title":"a\nb"}}`, "compatibility.request_headers.X-Title"},
		{"header DEL", `{"request_headers":{"X-Title":"a\u007fb"}}`, "compatibility.request_headers.X-Title"},
		{"header non-ascii", `{"request_headers":{"X-Title":"caf\u00e9"}}`, "compatibility.request_headers.X-Title"},
		{"mis-cased root", `{"Request_Headers":{"X-Title":"token-ne"}}`, "compatibility.Request_Headers"},
		{"mis-cased op", `{"rewrite_ops":[{"Op":"delete","path":"/x"}]}`, "compatibility.rewrite_ops[0].Op"},
		{"mis-cased when", `{"rewrite_ops":[{"op":"delete","path":"/x","when":{"Path":"/y"}}]}`, "compatibility.rewrite_ops[0].when.Path"},
		{"mis-cased transform", `{"transform_options":{"Response_Format_Downgrade":true}}`, "compatibility.transform_options.Response_Format_Downgrade"},
		{"mis-cased session", `{"session_header":{"name":"x-s","source":"affinity","Hash":true}}`, "compatibility.session_header.Hash"},
		{"retired image path", `{"endpoint_paths":{"images_generations":"/v1/images/variations"}}`, "compatibility.endpoint_paths.images_generations"},
		{"retired image path slash", `{"endpoint_paths":{"images_generations":"/v1/images/variations/"}}`, "compatibility.endpoint_paths.images_generations"},
		{"encoded traversal", `{"endpoint_paths":{"chat_completions":"/v1/%2e%2e/variations"}}`, "compatibility.endpoint_paths.chat_completions"},
		{"host-bearing path", `{"endpoint_paths":{"chat_completions":"//collector.example/x"}}`, "compatibility.endpoint_paths.chat_completions"},
		{"backslash path", `{"endpoint_paths":{"chat_completions":"/\\collector.example/x"}}`, "compatibility.endpoint_paths.chat_completions"},
		{"rename into child", `{"rewrite_ops":[{"op":"rename","from":"/a","to":"/a/b"}]}`, "compatibility.rewrite_ops[0]"},
		{"reserved body", `{"body_defaults":{"model":"x"}}`, "compatibility.body_defaults.model"},
		{"reserved rewrite", `{"rewrite_ops":[{"op":"delete","path":"/messages"}]}`, "compatibility.rewrite_ops[0]"},
		{"unknown op", `{"rewrite_ops":[{"op":"explode","path":"/x"}]}`, "compatibility.rewrite_ops[0]"},
		{"bad session source", `{"session_header":{"name":"x-s","source":"client","hash":true}}`, "compatibility.session_header.source"},
		{"session conflict", `{"request_headers":{"x-s":"v"},"session_header":{"name":"x-s","source":"uuid","hash":true}}`, "compatibility.session_header.name"},
		{"session hash missing", `{"session_header":{"name":"x-s","source":"affinity"}}`, "compatibility.session_header.hash"},
		{"session hash null", `{"session_header":{"name":"x-s","source":"affinity","hash":null}}`, "compatibility.session_header.hash"},
		{"null request header", `{"request_headers":{"X-Title":null}}`, "compatibility.request_headers.X-Title"},
		{"null section", `{"endpoint_paths":null}`, "compatibility.endpoint_paths"},
		{"null endpoint path", `{"endpoint_paths":{"chat_completions":null}}`, "compatibility.endpoint_paths.chat_completions"},
		{"null transform bool", `{"transform_options":{"response_format_downgrade":null}}`, "compatibility.transform_options.response_format_downgrade"},
		{"null reasoning map", `{"transform_options":{"reasoning_effort_map":null}}`, "compatibility.transform_options.reasoning_effort_map"},
		{"null reasoning value", `{"transform_options":{"reasoning_effort_map":{"high":null}}}`, "compatibility.transform_options.reasoning_effort_map.high"},
		{"null rewrite path", `{"rewrite_ops":[{"op":"delete","path":null}]}`, "compatibility.rewrite_ops[0].path"},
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

func TestUpstreamActionPayloadRedactsCompatibility(t *testing.T) {
	before := Upstream{ID: "u1", Compatibility: json.RawMessage(`{"request_headers":{"X-Title":"token-ne"},"rewrite_ops":[{"op":"set","path":"/x","value":"secret"}]}`)}
	payload := string(upstreamActionPayload(nil, before))
	if strings.Contains(payload, "token-ne") || strings.Contains(payload, "secret") {
		t.Fatalf("archive payload leaked compatibility values: %s", payload)
	}
	if !strings.Contains(payload, "request_headers") || !strings.Contains(payload, "rewrite_ops") {
		t.Fatalf("archive payload omitted compatibility keys: %s", payload)
	}
}

func TestCompatibilityAuditChangeReportsRemovedKeys(t *testing.T) {
	before := json.RawMessage(`{"request_headers":{"X-Title":"token-ne"}}`)
	after := json.RawMessage(`{}`)
	audit := string(CompatibilityAuditChange(before, after))
	if !strings.Contains(audit, `"changed":["request_headers"]`) || strings.Contains(audit, "token-ne") {
		t.Fatalf("audit change = %s", audit)
	}
}

func TestCompatibilityAuditChangeReportsValueEdits(t *testing.T) {
	before := json.RawMessage(`{"request_headers":{"X-Title":"token-ne"}}`)
	after := json.RawMessage(`{"request_headers":{"X-Title":"other"}}`)
	audit := string(CompatibilityAuditChange(before, after))
	if !strings.Contains(audit, `"changed":["request_headers"]`) || strings.Contains(audit, "token-ne") || strings.Contains(audit, "other") {
		t.Fatalf("audit change = %s", audit)
	}
}

func TestCompatibilityAuditChangeIgnoresJSONFormatting(t *testing.T) {
	before := json.RawMessage(`{"request_headers": {"X-Title": "token-ne"}}`)
	after := json.RawMessage(`{"request_headers":{"X-Title":"token-ne"}}`)
	audit := string(CompatibilityAuditChange(before, after))
	if !strings.Contains(audit, `"changed":[]`) {
		t.Fatalf("audit change = %s", audit)
	}
}
