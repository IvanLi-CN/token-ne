package httpapi

import (
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

const wireProtocolBase = `,"kind":"api_key","base_url":"https://api.example/v1","auth_style":"bearer","api_key":"secret-value-1234","enabled":true,"models":[]`

func TestUpstreamWireProtocolEnumAndRoundTrip(t *testing.T) {
	h, _, cfg, cookie := testAPI(t)

	w := request(h, cfg, cookie, "POST", "/api/upstreams", `{"name":"unknown"`+wireProtocolBase+`,"wire_protocol":"openai_completions"}`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"wire_protocol"`) {
		t.Fatalf("unknown enum: %d %s", w.Code, w.Body.String())
	}

	w = request(h, cfg, cookie, "POST", "/api/upstreams", `{"name":"inherit"`+wireProtocolBase+`,"wire_protocol":null}`)
	if w.Code != 201 || !strings.Contains(w.Body.String(), `"wire_protocol":null`) {
		t.Fatalf("null wire protocol: %d %s", w.Code, w.Body.String())
	}

	for _, protocol := range []string{"openai_chat_completions", "openai_responses"} {
		w = request(h, cfg, cookie, "POST", "/api/upstreams", `{"name":"`+protocol+`"`+wireProtocolBase+`,"wire_protocol":"`+protocol+`"}`)
		if w.Code != 201 || !strings.Contains(w.Body.String(), `"wire_protocol":"`+protocol+`"`) {
			t.Fatalf("%s create: %d %s", protocol, w.Code, w.Body.String())
		}
		id := upstreamIDFromBody(t, w)
		w = request(h, cfg, cookie, "GET", "/api/upstreams/"+id, "")
		if w.Code != 200 || !strings.Contains(w.Body.String(), `"wire_protocol":"`+protocol+`"`) {
			t.Fatalf("%s echo: %d %s", protocol, w.Code, w.Body.String())
		}
	}
}

// A serving core without the capability blocks every write that would persist
// a non-null wire protocol, while the same upstream can still be cleared or
// created with the inherit default.
func TestUpstreamWireProtocolRequiresCoreFeature(t *testing.T) {
	h, f, cfg, cookie := testAPI(t)
	f.coreFeatures = map[string]bool{store.FeatureProtocolConversion: false}

	w := request(h, cfg, cookie, "POST", "/api/upstreams", `{"name":"blocked"`+wireProtocolBase+`,"wire_protocol":"openai_responses"}`)
	if w.Code != 409 || !strings.Contains(w.Body.String(), `"code":"core_feature_unavailable"`) {
		t.Fatalf("gated create: %d %s", w.Code, w.Body.String())
	}

	w = request(h, cfg, cookie, "POST", "/api/upstreams", `{"name":"inherit"`+wireProtocolBase+`}`)
	if w.Code != 201 || !strings.Contains(w.Body.String(), `"wire_protocol":null`) {
		t.Fatalf("inherit create: %d %s", w.Code, w.Body.String())
	}
	id := upstreamIDFromBody(t, w)

	// The same update is rejected while the fleet cannot enforce it.
	w = request(h, cfg, cookie, "PUT", "/api/upstreams/"+id, `{"name":"inherit"`+wireProtocolBase+`,"wire_protocol":"openai_chat_completions","capabilities_revision":1,"image_max_attempts":1}`)
	if w.Code != 409 || !strings.Contains(w.Body.String(), `"code":"core_feature_unavailable"`) {
		t.Fatalf("gated update: %d %s", w.Code, w.Body.String())
	}

	f.coreFeatures[store.FeatureProtocolConversion] = true
	w = request(h, cfg, cookie, "PUT", "/api/upstreams/"+id, `{"name":"inherit"`+wireProtocolBase+`,"wire_protocol":"openai_chat_completions","capabilities_revision":1,"image_max_attempts":1}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"wire_protocol":"openai_chat_completions"`) {
		t.Fatalf("open gate update: %d %s", w.Code, w.Body.String())
	}
}

func upstreamIDFromBody(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	body := w.Body.String()
	start := strings.Index(body, `"id":"`)
	if start < 0 {
		t.Fatalf("missing id: %s", body)
	}
	rest := body[start+len(`"id":"`):]
	end := strings.Index(rest, `"`)
	if end < 0 {
		t.Fatalf("malformed id: %s", body)
	}
	return rest[:end]
}
