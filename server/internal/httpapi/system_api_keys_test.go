package httpapi

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

func TestSystemAPIKeyLifecycleAndUpstreamSource(t *testing.T) {
	h, f, cfg, cookie := testAPI(t)

	w := request(h, cfg, cookie, "POST", "/api/system-api-keys", `{"name":"HUB Companion","scopes":["upstreams:write","upstreams:read","models:fetch"]}`)
	if w.Code != 201 {
		t.Fatalf("create system key: %d %s", w.Code, w.Body.String())
	}
	var created store.SystemAPIKey
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.Plaintext == "" || created.Name != "HUB Companion" {
		t.Fatalf("bad created key: %+v", created)
	}
	if strings.Contains(w.Body.String(), "token_sha256") || strings.Contains(w.Body.String(), `"hash"`) {
		t.Fatalf("created key response leaked its hash: %s", w.Body.String())
	}
	contract(t, "/api/system-api-keys", "POST", w)

	w = request(h, cfg, cookie, "GET", "/api/system-api-keys", "")
	if w.Code != 200 || strings.Contains(w.Body.String(), created.Plaintext) {
		t.Fatalf("list system keys: %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "token_sha256") || strings.Contains(w.Body.String(), `"hash"`) {
		t.Fatalf("list system keys leaked a hash: %s", w.Body.String())
	}
	contract(t, "/api/system-api-keys", "GET", w)

	body := `{"name":"HUB upstream","kind":"api_key","base_url":"https://api.example","auth_style":"bearer","api_key":"hub-secret","enabled":true,"models":[],"source":{"type":"hub_companion","hub_key_id":"hub-key-1","hub_key_name":"token-ne/demo","hub_project_id":"project-1","imported":true}}`
	r := httptest.NewRequest("POST", "/api/upstreams", strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+created.Plaintext)
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 201 {
		t.Fatalf("create upstream with bearertoken: %d %s", w.Code, w.Body.String())
	}
	var upstream struct {
		store.Upstream
		CapabilitiesRevision *int64 `json:"capabilities_revision"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &upstream); err != nil {
		t.Fatal(err)
	}
	if upstream.Source.Type != "hub_companion" || upstream.Source.HubKeyID == nil || *upstream.Source.HubKeyID != "hub-key-1" {
		t.Fatalf("source not derived: %+v", upstream.Source)
	}
	if upstream.Source.SystemAPIKeyID == nil || *upstream.Source.SystemAPIKeyID != created.ID {
		t.Fatalf("system key identity missing: %+v", upstream.Source)
	}
	contract(t, "/api/upstreams", "POST", w)
	foundActor := false
	for _, a := range f.audits {
		if a.Action == "upstream.create" {
			if a.Actor != "system_api_key:"+created.ID || !strings.Contains(string(a.Payload), created.ID) {
				t.Fatalf("bad system actor audit: %+v", a)
			}
			foundActor = true
		}
	}
	if !foundActor {
		t.Fatal("missing upstream create audit")
	}

	r = httptest.NewRequest("GET", "/api/upstreams?source=hub_companion", nil)
	r.Header.Set("Authorization", "Bearer "+created.Plaintext)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 200 || !strings.Contains(w.Body.String(), "HUB upstream") {
		t.Fatalf("list source filter: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/upstreams", "GET", w)

	r = httptest.NewRequest("GET", "/api/upstreams?source=system_api_key", nil)
	r.Header.Set("Authorization", "Bearer "+created.Plaintext)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 200 || strings.Contains(w.Body.String(), "HUB upstream") {
		t.Fatalf("source filter leaked hub upstream: %d %s", w.Code, w.Body.String())
	}
	r = httptest.NewRequest("GET", "/api/upstreams?source=invalid", nil)
	r.Header.Set("Authorization", "Bearer "+created.Plaintext)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 422 {
		t.Fatalf("invalid source filter: %d %s", w.Code, w.Body.String())
	}

	if w = request(h, cfg, cookie, "DELETE", "/api/system-api-keys/"+created.ID, ""); w.Code != 204 {
		t.Fatalf("revoke: %d %s", w.Code, w.Body.String())
	}
	r = httptest.NewRequest("GET", "/api/upstreams", nil)
	r.Header.Set("Authorization", "Bearer "+created.Plaintext)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 401 {
		t.Fatalf("revoked key accepted: %d %s", w.Code, w.Body.String())
	}
}

func TestSystemAPIKeyScopeAndContentType(t *testing.T) {
	h, f, cfg, cookie := testAPI(t)
	w := request(h, cfg, cookie, "POST", "/api/system-api-keys", `{"name":"read only","scopes":["upstreams:read","models:fetch"]}`)
	if w.Code != 201 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	var key store.SystemAPIKey
	_ = json.Unmarshal(w.Body.Bytes(), &key)

	body := `{"name":"u","kind":"api_key","base_url":"https://api.example","auth_style":"bearer","api_key":"x","enabled":true,"models":[]}`
	r := httptest.NewRequest("POST", "/api/upstreams", strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+key.Plaintext)
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatalf("scope bypassed: %d %s", w.Code, w.Body.String())
	}

	r = httptest.NewRequest("POST", "/api/upstreams/models/fetch", strings.NewReader(`{"base_url":"https://api.example","auth_style":"bearer","api_key":"x"}`))
	r.Header.Set("Authorization", "Bearer "+key.Plaintext)
	r.Header.Set("Content-Type", "text/plain")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 400 {
		t.Fatalf("non-json content accepted: %d %s", w.Code, w.Body.String())
	}
	if len(f.upstreams) != 0 {
		t.Fatal("failed request created upstream")
	}

	w = request(h, cfg, cookie, "POST", "/api/system-api-keys", `{"name":"models only","scopes":["models:fetch"]}`)
	if w.Code != 201 {
		t.Fatalf("create models-only key: %d %s", w.Code, w.Body.String())
	}
	var modelsOnly store.SystemAPIKey
	_ = json.Unmarshal(w.Body.Bytes(), &modelsOnly)
	r = httptest.NewRequest("GET", "/api/upstreams", nil)
	r.Header.Set("Authorization", "Bearer "+modelsOnly.Plaintext)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatalf("read scope bypassed: %d %s", w.Code, w.Body.String())
	}

	// A malformed Bearer must fail closed even when a valid admin cookie is present.
	r = httptest.NewRequest("GET", "/api/upstreams", nil)
	r.Header.Set("Authorization", "Bearer not-a-key")
	r.AddCookie(cookie)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 401 {
		t.Fatalf("invalid bearer fell back to cookie: %d %s", w.Code, w.Body.String())
	}
}

// HUB Companion archives the upstream whose HUB LLM Key the user just archived. It
// holds a scoped System API Key, not an admin cookie, so the archive endpoint must
// accept `upstreams:write` — otherwise the upstream keeps routing to a dead key.
func TestSystemAPIKeyCanArchiveUpstream(t *testing.T) {
	h, _, cfg, cookie := testAPI(t)

	w := request(h, cfg, cookie, "POST", "/api/system-api-keys", `{"name":"HUB Companion","scopes":["upstreams:write","upstreams:read"]}`)
	if w.Code != 201 {
		t.Fatalf("create system key: %d %s", w.Code, w.Body.String())
	}
	var created store.SystemAPIKey
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}

	create := `{"name":"HUB upstream","kind":"api_key","base_url":"https://api.example","auth_style":"bearer","api_key":"hub-secret","enabled":true,"models":[],"source":{"type":"hub_companion","hub_key_id":"hub-key-1","hub_key_name":"token-ne/demo"}}`
	r := httptest.NewRequest("POST", "/api/upstreams", strings.NewReader(create))
	r.Header.Set("Authorization", "Bearer "+created.Plaintext)
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 201 {
		t.Fatalf("create upstream: %d %s", w.Code, w.Body.String())
	}
	var upstream store.Upstream
	if err := json.Unmarshal(w.Body.Bytes(), &upstream); err != nil {
		t.Fatal(err)
	}

	r = httptest.NewRequest("POST", "/api/upstreams/"+upstream.ID+"/archive", strings.NewReader(`{"reason":"HUB LLM Key 已归档"}`))
	r.Header.Set("Authorization", "Bearer "+created.Plaintext)
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 204 {
		t.Fatalf("archive with system key: %d %s", w.Code, w.Body.String())
	}

	// The archived upstream must leave the active list, which is what stops the
	// 100% failures the key archive alone left behind.
	r = httptest.NewRequest("GET", "/api/upstreams", nil)
	r.Header.Set("Authorization", "Bearer "+created.Plaintext)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 200 {
		t.Fatalf("list upstreams: %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), upstream.ID) {
		t.Fatalf("archived upstream still active: %s", w.Body.String())
	}

	// Archive is reversible; restoring stays admin-only. A system key is stopped by
	// the same-origin write gate, so the script cannot undo its own archive.
	r = httptest.NewRequest("POST", "/api/upstreams/"+upstream.ID+"/restore", strings.NewReader(`{}`))
	r.Header.Set("Authorization", "Bearer "+created.Plaintext)
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatalf("restore should stay admin-only: %d %s", w.Code, w.Body.String())
	}

	// Re-archiving stays idempotent for the owner.
	r = httptest.NewRequest("POST", "/api/upstreams/"+upstream.ID+"/archive", strings.NewReader(`{}`))
	r.Header.Set("Authorization", "Bearer "+created.Plaintext)
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 204 {
		t.Fatalf("repeat archive should be idempotent: %d %s", w.Code, w.Body.String())
	}

	// An admin-created upstream is out of reach: the scope may create and archive
	// its own upstreams, not take someone else's out of routing.
	w = request(h, cfg, cookie, "POST", "/api/upstreams", `{"name":"Manual upstream","kind":"api_key","base_url":"https://api.example","auth_style":"bearer","api_key":"manual-secret","enabled":true,"models":[]}`)
	if w.Code != 201 {
		t.Fatalf("create manual upstream: %d %s", w.Code, w.Body.String())
	}
	var manual store.Upstream
	if err := json.Unmarshal(w.Body.Bytes(), &manual); err != nil {
		t.Fatal(err)
	}
	r = httptest.NewRequest("POST", "/api/upstreams/"+manual.ID+"/archive", strings.NewReader(`{}`))
	r.Header.Set("Authorization", "Bearer "+created.Plaintext)
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatalf("foreign upstream archive should be forbidden: %d %s", w.Code, w.Body.String())
	}
}
