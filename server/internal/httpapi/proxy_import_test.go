package httpapi

import (
	"encoding/json"
	"strings"
	"testing"
)

const importVLESS = "vless://11111111-1111-4111-8111-111111111111@proxy.example.com:443?encryption=none&security=reality&type=tcp&sni=www.example.com&fp=chrome&pbk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&sid=abcd&flow=xtls-rprx-vision#Tokyo%20A\n"

func TestProxyImportPreviewAndCommit(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	body, _ := json.Marshal(map[string]string{"content": importVLESS + "not-a-node\n"})

	w := request(e.h, e.cfg, e.cookie, "POST", "/api/proxy-imports/preview", string(body))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"status":"valid"`) || !strings.Contains(w.Body.String(), `"status":"invalid"`) {
		t.Fatalf("preview: %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "11111111-1111-4111-8111-111111111111") || strings.Contains(w.Body.String(), "password") {
		t.Fatalf("preview leaked credentials: %s", w.Body.String())
	}
	if len(e.repo.order) != 0 {
		t.Fatal("preview wrote profiles")
	}

	w = request(e.h, e.cfg, e.cookie, "POST", "/api/proxy-imports", string(body))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"imported":1`) || !strings.Contains(w.Body.String(), `"rejected":1`) {
		t.Fatalf("commit: %d %s", w.Code, w.Body.String())
	}
	if len(e.repo.order) != 1 {
		t.Fatalf("imported profiles: %d", len(e.repo.order))
	}
	p := e.repo.proxies[e.repo.order[0]]
	if p.Source != "manual" || p.SourceState != "active" || p.Enabled || p.HasInboundPort || p.NodeKey == "" {
		t.Fatalf("imported profile: %+v", p)
	}
}

func TestProxyImportRejectsEmpty(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	body, _ := json.Marshal(map[string]string{"content": "not-a-node\n"})
	if w := request(e.h, e.cfg, e.cookie, "POST", "/api/proxy-imports", string(body)); w.Code != 422 || !strings.Contains(w.Body.String(), "proxy_import_empty") {
		t.Fatalf("empty import: %d %s", w.Code, w.Body.String())
	}
}

func TestProxyImportSkipsDuplicateIdentity(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	body, _ := json.Marshal(map[string]string{"content": importVLESS + strings.Replace(importVLESS, "#Tokyo%20A", "#Tokyo%20B", 1)})
	w := request(e.h, e.cfg, e.cookie, "POST", "/api/proxy-imports", string(body))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"imported":1`) ||
		!strings.Contains(w.Body.String(), `"skipped":1`) || !strings.Contains(w.Body.String(), `"rejected":0`) ||
		!strings.Contains(w.Body.String(), `"status":"duplicate"`) {
		t.Fatalf("duplicate import: %d %s", w.Code, w.Body.String())
	}
	if len(e.repo.order) != 1 {
		t.Fatalf("duplicate created %d profiles", len(e.repo.order))
	}
}
