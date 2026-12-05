package httpapi

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/proxyimport"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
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
	foundSummary := false
	for _, audit := range e.repo.audits {
		if audit.Action == "egress_proxy.import" && strings.Contains(string(audit.Payload), `"imported":1`) && strings.Contains(string(audit.Payload), `"rejected":1`) {
			foundSummary = true
		}
	}
	if !foundSummary {
		t.Fatalf("missing import summary audit: %+v", e.repo.audits)
	}
}

func TestProxyImportRejectsEmpty(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	body, _ := json.Marshal(map[string]string{"content": "not-a-node\n"})
	if w := request(e.h, e.cfg, e.cookie, "POST", "/api/proxy-imports", string(body)); w.Code != 422 || !strings.Contains(w.Body.String(), "proxy_import_empty") {
		t.Fatalf("empty import: %d %s", w.Code, w.Body.String())
	}
}

func TestProxyImportRejectsRetiredNodeIdentity(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	nodes, issues := proxyimport.Parse(importVLESS)
	if len(nodes) != 1 || len(issues) != 0 {
		t.Fatalf("parse fixture: nodes=%d issues=%v", len(nodes), issues)
	}
	now := time.Now().UTC()
	e.repo.proxies[uuid.NewString()] = store.EgressProxy{
		ID: uuid.NewString(), Name: "retired-identity", Source: "manual",
		NodeKey: proxyimport.Identity(nodes[0]), RetiredAt: &now,
	}
	body, _ := json.Marshal(map[string]string{"content": importVLESS})
	w := request(e.h, e.cfg, e.cookie, "POST", "/api/proxy-imports", string(body))
	if w.Code != 409 || !strings.Contains(w.Body.String(), "egress_profile_retired") ||
		!strings.Contains(w.Body.String(), `"path":"content"`) || !strings.Contains(w.Body.String(), "line 1") {
		t.Fatalf("retired import: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/proxy-imports", "POST", w)
	if len(e.repo.order) != 0 {
		t.Fatal("retired import wrote profiles")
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

func TestProxyImportSkipsDuplicateIdentityWithSameName(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	body, _ := json.Marshal(map[string]string{"content": importVLESS + importVLESS})
	w := request(e.h, e.cfg, e.cookie, "POST", "/api/proxy-imports", string(body))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"imported":1`) ||
		!strings.Contains(w.Body.String(), `"skipped":1`) || !strings.Contains(w.Body.String(), `"rejected":0`) {
		t.Fatalf("same-name duplicate import: %d %s", w.Code, w.Body.String())
	}
	if len(e.repo.order) != 1 {
		t.Fatalf("same-name duplicate created %d profiles", len(e.repo.order))
	}
}

func TestProxyImportAcceptsSS2022(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	content := "ss://2022-blake3-aes-256-gcm:MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=@ss.example.com:8388#SS2022\n"
	body, _ := json.Marshal(map[string]string{"content": content})

	w := request(e.h, e.cfg, e.cookie, "POST", "/api/proxy-imports/preview", string(body))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"status":"valid"`) || !strings.Contains(w.Body.String(), `"protocol":"shadowsocks"`) {
		t.Fatalf("ss2022 preview: %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=") {
		t.Fatalf("preview leaked the SS2022 key: %s", w.Body.String())
	}
	if len(e.repo.order) != 0 {
		t.Fatal("preview wrote profiles")
	}

	w = request(e.h, e.cfg, e.cookie, "POST", "/api/proxy-imports", string(body))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"imported":1`) {
		t.Fatalf("ss2022 commit: %d %s", w.Code, w.Body.String())
	}
	if len(e.repo.order) != 1 {
		t.Fatalf("imported profiles: %d", len(e.repo.order))
	}
	p := e.repo.proxies[e.repo.order[0]]
	if p.Protocol != "shadowsocks" || len(p.Ciphertext) == 0 {
		t.Fatalf("stored profile: %+v", p)
	}
}

func TestProxyImportRejectsTooManyEntries(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	content := strings.Repeat("x://y\n", 501)
	body, _ := json.Marshal(map[string]string{"content": content})
	for _, path := range []string{"/api/proxy-imports/preview", "/api/proxy-imports"} {
		w := request(e.h, e.cfg, e.cookie, "POST", path, string(body))
		if w.Code != 422 || !strings.Contains(w.Body.String(), "proxy_import_too_many") {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
	}
	if len(e.repo.order) != 0 {
		t.Fatalf("an over-limit import wrote %d profiles", len(e.repo.order))
	}
}

func TestProxyImportNameConflictFromRealStoreShape(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	e.repo.bareNameConflict = true
	if w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody("")); w.Code != 201 {
		t.Fatalf("create existing profile: %d %s", w.Code, w.Body.String())
	}
	content := strings.Replace(importVLESS, "#Tokyo%20A", "#office-egress", 1)
	body, _ := json.Marshal(map[string]string{"content": content})
	w := request(e.h, e.cfg, e.cookie, "POST", "/api/proxy-imports", string(body))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"code":"conflict"`) || strings.Contains(w.Body.String(), "storage_unavailable") {
		t.Fatalf("bare conflict mapping: %d %s", w.Code, w.Body.String())
	}
}

func TestProxyImportRejectsOversizedBody(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	body, _ := json.Marshal(map[string]string{"content": strings.Repeat("a", 2<<20)})
	for _, path := range []string{"/api/proxy-imports/preview", "/api/proxy-imports"} {
		w := request(e.h, e.cfg, e.cookie, "POST", path, string(body))
		if w.Code != 413 || !strings.Contains(w.Body.String(), "payload_too_large") {
			t.Fatalf("%s oversized body: %d %s", path, w.Code, w.Body.String())
		}
	}
	if len(e.repo.order) != 0 {
		t.Fatal("oversized import wrote profiles")
	}
}

func TestProxyImportSkipsExistingIdentityAcrossRequests(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	first, _ := json.Marshal(map[string]string{"content": importVLESS})
	if w := request(e.h, e.cfg, e.cookie, "POST", "/api/proxy-imports", string(first)); w.Code != 200 {
		t.Fatalf("first import: %d %s", w.Code, w.Body.String())
	}
	renamed := strings.Replace(importVLESS, "#Tokyo%20A", "#Tokyo%20B", 1)
	second, _ := json.Marshal(map[string]string{"content": renamed})
	w := request(e.h, e.cfg, e.cookie, "POST", "/api/proxy-imports", string(second))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"imported":0`) || !strings.Contains(w.Body.String(), `"skipped":1`) || !strings.Contains(w.Body.String(), `"status":"duplicate"`) {
		t.Fatalf("cross-request duplicate: %d %s", w.Code, w.Body.String())
	}
	if len(e.repo.order) != 1 {
		t.Fatalf("duplicate import wrote %d profiles", len(e.repo.order))
	}
}

func TestProxyImportRejectsOversizedCredentials(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	content := "trojan://" + strings.Repeat("a", 16385) + "@proxy.example.com:443?sni=www.example.com#Big\n"
	body, _ := json.Marshal(map[string]string{"content": content})
	w := request(e.h, e.cfg, e.cookie, "POST", "/api/proxy-imports", string(body))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"imported":0`) || !strings.Contains(w.Body.String(), `"rejected":1`) || !strings.Contains(w.Body.String(), "16384") {
		t.Fatalf("oversized credentials: %d %s", w.Code, w.Body.String())
	}
}

func TestProxyImportNameConflictIsFieldScoped(t *testing.T) {
	e := newEgressHarness(t, EgressOptions{})
	if w := request(e.h, e.cfg, e.cookie, "POST", "/api/egress-proxies", egressBody("")); w.Code != 201 {
		t.Fatalf("create existing profile: %d %s", w.Code, w.Body.String())
	}
	content := strings.Replace(importVLESS, "#Tokyo%20A", "#office-egress", 1)
	body, _ := json.Marshal(map[string]string{"content": content})
	w := request(e.h, e.cfg, e.cookie, "POST", "/api/proxy-imports", string(body))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"imported":0`) || !strings.Contains(w.Body.String(), `"rejected":1`) {
		t.Fatalf("name conflict: %d %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"code":"conflict"`) || !strings.Contains(w.Body.String(), "name: an egress proxy with this name already exists") {
		t.Fatalf("name conflict is not field-scoped: %s", w.Body.String())
	}
	if strings.Contains(w.Body.String(), "storage_unavailable") {
		t.Fatalf("name conflict was reported as a storage outage: %s", w.Body.String())
	}
	if len(e.repo.order) != 1 {
		t.Fatalf("conflicting import wrote profiles: %d", len(e.repo.order))
	}
}
