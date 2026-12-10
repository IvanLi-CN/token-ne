package httpapi

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/IvanLi-CN/token-ne/server/internal/upstreamproviders"
)

func TestUpstreamProviderCatalog(t *testing.T) {
	h, _, cfg, cookie := testAPI(t)
	w := request(h, cfg, cookie, "GET", "/api/upstream-providers", "")
	if w.Code != 200 {
		t.Fatalf("catalog: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/upstream-providers", "GET", w)
	var out struct {
		Version int `json:"version"`
		Data    []struct {
			ID                   string               `json:"id"`
			BaseURL              string               `json:"base_url"`
			AuthStyle            string               `json:"auth_style"`
			Compatibility        *store.Compatibility `json:"compatibility"`
			RequiredCapabilities []string             `json:"required_capabilities"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.Version < 1 || len(out.Data) < 10 {
		t.Fatalf("catalog version=%d presets=%d", out.Version, len(out.Data))
	}
	byID := map[string]struct {
		BaseURL              string
		AuthStyle            string
		Compatibility        *store.Compatibility
		RequiredCapabilities []string
	}{}
	for _, p := range out.Data {
		byID[p.ID] = struct {
			BaseURL              string
			AuthStyle            string
			Compatibility        *store.Compatibility
			RequiredCapabilities []string
		}{p.BaseURL, p.AuthStyle, p.Compatibility, p.RequiredCapabilities}
	}
	if byID["openrouter"].BaseURL != "https://openrouter.ai/api" || byID["openrouter"].AuthStyle != "bearer" {
		t.Fatalf("openrouter preset: %+v", byID["openrouter"])
	}
	if byID["openrouter"].Compatibility == nil || byID["openrouter"].Compatibility.RequestHeaders["X-Title"] != "token-ne" {
		t.Fatalf("openrouter headers: %+v", byID["openrouter"].Compatibility)
	}
	if byID["opencode-go"].Compatibility == nil {
		t.Fatal("opencode go session header missing")
	}
	if byID["commandcode"].BaseURL != "https://api.commandcode.ai/provider" || byID["commandcode"].AuthStyle != "bearer" {
		t.Fatalf("commandcode preset: %+v", byID["commandcode"])
	}
	if byID["zhipu"].Compatibility == nil || byID["zhipu"].Compatibility.EndpointPaths["chat_completions"] != "/chat/completions" {
		t.Fatalf("zhipu endpoint path: %+v", byID["zhipu"].Compatibility)
	}
}

func TestUpstreamProviderPresetRoundTrip(t *testing.T) {
	h, f, cfg, cookie := testAPI(t)
	f.coreFeatures = map[string]bool{
		store.FeatureUpstreamRequestHeaders: true,
		store.FeatureUpstreamSessionHeader:  true,
	}
	body := `{"name":"openrouter"` + wireProtocolBase + `,"provider_preset":"openrouter","compatibility":{"request_headers":{"X-Title":"token-ne"}}}`
	w := request(h, cfg, cookie, "POST", "/api/upstreams", body)
	if w.Code != 201 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"provider_preset":"openrouter"`) || !strings.Contains(w.Body.String(), `"X-Title":"token-ne"`) {
		t.Fatalf("response fields: %s", w.Body.String())
	}
	id := upstreamIDFromBody(t, w)
	w = request(h, cfg, cookie, "GET", "/api/upstreams/"+id, "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"provider_preset":"openrouter"`) {
		t.Fatalf("read: %d %s", w.Code, w.Body.String())
	}
	// The audit records the compatibility keys, never the header values.
	last := f.audits[len(f.audits)-1]
	wantVersion := fmt.Sprintf(`"provider_catalog_version":%d`, upstreamproviders.CatalogVersion)
	if strings.Contains(string(last.Payload), "token-ne") || !strings.Contains(string(last.Payload), "request_headers") || !strings.Contains(string(last.Payload), wantVersion) {
		t.Fatalf("audit payload leaked values or omitted keys: %s", last.Payload)
	}
}

func TestUpstreamUnknownPresetUpdateRoundTrip(t *testing.T) {
	h, f, cfg, cookie := testAPI(t)
	id := "0193f0c2-7b1a-7c3e-9f00-0000000000aa"
	legacy := "legacy-provider"
	f.upstreams[id] = store.Upstream{
		ID: id, Name: "legacy", BaseURL: "https://api.example.com", AuthStyle: "bearer",
		Enabled: true, Tier: "standard", ProviderPreset: &legacy,
	}
	base := `{"name":"legacy"` + wireProtocolBase + `,"capabilities_revision":1,"image_max_attempts":1`
	w := request(h, cfg, cookie, "PUT", "/api/upstreams/"+id, base+`,"provider_preset":"legacy-provider"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"provider_preset":"legacy-provider"`) {
		t.Fatalf("unchanged unknown preset: %d %s", w.Code, w.Body.String())
	}
	w = request(h, cfg, cookie, "PUT", "/api/upstreams/"+id, base+`,"provider_preset":"other-unknown"}`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"provider_preset"`) {
		t.Fatalf("changed unknown preset: %d %s", w.Code, w.Body.String())
	}
}

func TestUpstreamProviderPresetValidation(t *testing.T) {
	h, f, cfg, cookie := testAPI(t)
	f.coreFeatures = map[string]bool{
		store.FeatureUpstreamRequestHeaders: true,
		store.FeatureUpstreamSessionHeader:  true,
	}
	for _, tc := range []struct {
		name string
		body string
		code int
		path string
	}{
		{"unknown preset", `{"name":"unknown"` + wireProtocolBase + `,"provider_preset":"does-not-exist"}`, 422, "provider_preset"},
		{"reserved body default", `{"name":"reserved"` + wireProtocolBase + `,"compatibility":{"body_defaults":{"model":"x"}}}`, 422, "compatibility.body_defaults.model"},
		{"forbidden header", `{"name":"auth"` + wireProtocolBase + `,"compatibility":{"request_headers":{"Authorization":"Bearer x"}}}`, 422, "compatibility.request_headers.Authorization"},
		{"invalid path", `{"name":"path"` + wireProtocolBase + `,"compatibility":{"endpoint_paths":{"chat_completions":"https://evil.example"}}}`, 422, "compatibility.endpoint_paths.chat_completions"},
		{"invalid session source", `{"name":"session"` + wireProtocolBase + `,"compatibility":{"session_header":{"name":"x-opencode-session","source":"client","hash":true}}}`, 422, "compatibility.session_header.source"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := request(h, cfg, cookie, "POST", "/api/upstreams", tc.body)
			if w.Code != tc.code || !strings.Contains(w.Body.String(), `"path":"`+tc.path+`"`) {
				t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
			}
		})
	}
}

func TestUpstreamCompatibilityRequiresCoreFeature(t *testing.T) {
	h, f, cfg, cookie := testAPI(t)
	f.coreFeatures = map[string]bool{store.FeatureUpstreamRequestHeaders: false}
	body := `{"name":"gated"` + wireProtocolBase + `,"compatibility":{"request_headers":{"X-Title":"token-ne"}}}`
	w := request(h, cfg, cookie, "POST", "/api/upstreams", body)
	if w.Code != 409 || !strings.Contains(w.Body.String(), `"code":"core_feature_unavailable"`) || !strings.Contains(w.Body.String(), store.FeatureUpstreamRequestHeaders) {
		t.Fatalf("gated create: %d %s", w.Code, w.Body.String())
	}
}
