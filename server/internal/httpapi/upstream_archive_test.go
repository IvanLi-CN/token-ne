package httpapi

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

func archivedTestUpstream(t *testing.T, id, name string, archived bool) store.Upstream {
	t.Helper()
	u := store.Upstream{
		ID: id, Name: name, Kind: "api_key", BaseURL: "https://example.test",
		AuthStyle: "bearer", Hint: "1234", Masked: "****1234", LastFour: "1234",
		Enabled: true, Models: []store.Capability{},
		Source:  store.UpstreamSource{Type: "manual"},
		Connect: 10000, FirstByte: 90000, Idle: 300000,
		ImageMaxAttempts: 1,
		Created:          time.Now().UTC(), Updated: time.Now().UTC(),
	}
	if archived {
		now := time.Now().UTC()
		actor, reason := "admin", "maintenance"
		u.ArchivedAt, u.ArchivedBy, u.ArchiveReason = &now, &actor, &reason
	}
	return u
}

func TestUpstreamArchiveHTTPContract(t *testing.T) {
	h, repo, cfg, cookie := testAPI(t)
	activeID, archivedID, missingID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	repo.upstreams[activeID] = archivedTestUpstream(t, activeID, "active-upstream", false)
	archived := archivedTestUpstream(t, archivedID, "archived-upstream", true)
	archived.Ciphertext = []byte("secret-cipher")
	archived.Nonce = []byte("secret-nonce")
	repo.upstreams[archivedID] = archived
	repo.trash = map[string]store.UpstreamTrash{archivedID: {
		Upstream: archived, BindingCount: 2, RouteCount: 1, PriceOverrideCount: 3,
		EgressProxyNames: []string{"egress-a"}, ExternalReferenceCount: 6,
	}}

	if w := request(h, cfg, cookie, "GET", "/api/upstreams", ""); w.Code != 200 ||
		!strings.Contains(w.Body.String(), "active-upstream") || strings.Contains(w.Body.String(), "archived-upstream") {
		t.Fatalf("default list: %d %s", w.Code, w.Body.String())
	} else {
		contract(t, "/api/upstreams", "GET", w)
	}
	if w := request(h, cfg, cookie, "GET", "/api/upstreams?state=archived", ""); w.Code != 200 ||
		!strings.Contains(w.Body.String(), "archived-upstream") || strings.Contains(w.Body.String(), "active-upstream") ||
		!strings.Contains(w.Body.String(), `"binding_count":2`) ||
		!strings.Contains(w.Body.String(), `"route_count":1`) ||
		!strings.Contains(w.Body.String(), `"price_override_count":3`) ||
		!strings.Contains(w.Body.String(), `"egress_proxy_names":["egress-a"]`) ||
		!strings.Contains(w.Body.String(), `"external_reference_count":6`) {
		t.Fatalf("archived list: %d %s", w.Code, w.Body.String())
	} else {
		contract(t, "/api/upstreams", "GET", w)
	}
	if w := request(h, cfg, cookie, "GET", "/api/upstreams?state=all", ""); w.Code != 200 ||
		!strings.Contains(w.Body.String(), "archived-upstream") || !strings.Contains(w.Body.String(), "active-upstream") {
		t.Fatalf("all list: %d %s", w.Code, w.Body.String())
	} else {
		contract(t, "/api/upstreams", "GET", w)
	}
	if w := request(h, cfg, cookie, "GET", "/api/upstreams?state=invalid", ""); w.Code != 422 {
		t.Fatalf("invalid state: %d %s", w.Code, w.Body.String())
	}

	if w := request(h, cfg, cookie, "GET", "/api/upstreams/"+archivedID, ""); w.Code != 404 {
		t.Fatalf("archived detail: %d %s", w.Code, w.Body.String())
	} else {
		contract(t, "/api/upstreams/{upstream_id}", "GET", w)
	}
	if w := request(h, cfg, cookie, "GET", "/api/upstreams/"+archivedID+"?include_archived=true", ""); w.Code != 200 ||
		!strings.Contains(w.Body.String(), `"archive_reason":"maintenance"`) {
		t.Fatalf("archived detail include: %d %s", w.Code, w.Body.String())
	} else {
		contract(t, "/api/upstreams/{upstream_id}", "GET", w)
	}

	// A scoped System API Key may read the live list but never the full one.
	w := request(h, cfg, cookie, "POST", "/api/system-api-keys", `{"name":"archive reader","scopes":["upstreams:read"]}`)
	if w.Code != 201 {
		t.Fatalf("create system key: %d %s", w.Code, w.Body.String())
	}
	var key store.SystemAPIKey
	if err := json.Unmarshal(w.Body.Bytes(), &key); err != nil {
		t.Fatal(err)
	}
	bearer := func(target string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", target, nil)
		r.Header.Set("Authorization", "Bearer "+key.Plaintext)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		return rec
	}
	if w = bearer("/api/upstreams?state=all"); w.Code != 403 {
		t.Fatalf("system key state=all: %d %s", w.Code, w.Body.String())
	}
	if w = bearer("/api/upstreams?state=archived"); w.Code != 403 {
		t.Fatalf("system key state=archived: %d %s", w.Code, w.Body.String())
	}
	if w = bearer("/api/upstreams"); w.Code != 200 || !strings.Contains(w.Body.String(), "active-upstream") {
		t.Fatalf("system key active list: %d %s", w.Code, w.Body.String())
	}
	if w = bearer("/api/upstreams/names?id=" + activeID); w.Code != 401 {
		t.Fatalf("name lookup requires an administrator session: %d %s", w.Code, w.Body.String())
	}

	if w = request(h, cfg, cookie, "DELETE", "/api/upstreams/"+activeID, ""); w.Code != 204 {
		t.Fatalf("delete archives: %d %s", w.Code, w.Body.String())
	} else {
		contract(t, "/api/upstreams/{upstream_id}", "DELETE", w)
	}
	if repo.upstreams[activeID].ArchivedAt == nil {
		t.Fatal("DELETE did not archive")
	}
	var archiveAudit *store.Audit
	for i := range repo.audits {
		if repo.audits[i].Action == "upstream.archive" && repo.audits[i].TargetID != nil && *repo.audits[i].TargetID == activeID {
			archiveAudit = &repo.audits[i]
		}
	}
	if archiveAudit == nil {
		t.Fatal("missing archive audit")
	}
	if archiveAudit.Actor != "admin" || !strings.Contains(string(archiveAudit.Payload), `"before"`) ||
		strings.Contains(string(archiveAudit.Payload), "secret-cipher") {
		t.Fatalf("archive audit = %+v", archiveAudit)
	}

	if w = request(h, cfg, cookie, "DELETE", "/api/upstreams/"+activeID, ""); w.Code != 204 {
		t.Fatalf("repeat delete: %d %s", w.Code, w.Body.String())
	}
	if w = request(h, cfg, cookie, "POST", "/api/upstreams/"+activeID+"/restore", `{"reason":"repair"}`); w.Code != 204 {
		t.Fatalf("restore: %d %s", w.Code, w.Body.String())
	} else {
		contract(t, "/api/upstreams/{upstream_id}/restore", "POST", w)
	}
	if repo.upstreams[activeID].ArchivedAt != nil {
		t.Fatal("restore did not clear the archive")
	}
	if w = request(h, cfg, cookie, "POST", "/api/upstreams/"+activeID+"/restore", ""); w.Code != 409 {
		t.Fatalf("restore active: %d %s", w.Code, w.Body.String())
	} else {
		contract(t, "/api/upstreams/{upstream_id}/restore", "POST", w)
	}
	if w = request(h, cfg, cookie, "POST", "/api/upstreams/"+activeID+"/purge", ""); w.Code != 409 {
		t.Fatalf("purge active: %d %s", w.Code, w.Body.String())
	} else {
		contract(t, "/api/upstreams/{upstream_id}/purge", "POST", w)
	}
	if w = request(h, cfg, cookie, "POST", "/api/upstreams/"+activeID+"/archive", `{"reason":"maintenance"}`); w.Code != 204 {
		t.Fatalf("explicit archive: %d %s", w.Code, w.Body.String())
	} else {
		contract(t, "/api/upstreams/{upstream_id}/archive", "POST", w)
	}
	if reason := repo.upstreams[activeID].ArchiveReason; reason == nil || *reason != "maintenance" {
		t.Fatalf("archive reason = %v", reason)
	}
	if w = request(h, cfg, cookie, "POST", "/api/upstreams/"+activeID+"/purge", `{"reason":"cleanup"}`); w.Code != 204 {
		t.Fatalf("purge: %d %s", w.Code, w.Body.String())
	}
	if _, ok := repo.upstreams[activeID]; ok {
		t.Fatal("purge kept the row")
	}
	if w = request(h, cfg, cookie, "POST", "/api/upstreams/"+missingID+"/purge", ""); w.Code != 404 {
		t.Fatalf("purge missing: %d %s", w.Code, w.Body.String())
	}
	if w = request(h, cfg, cookie, "DELETE", "/api/upstreams/"+missingID, ""); w.Code != 404 {
		t.Fatalf("archive missing: %d %s", w.Code, w.Body.String())
	}
	if w = request(h, cfg, cookie, "POST", "/api/upstreams/"+archivedID+"/archive", `{"reason":"`+strings.Repeat("x", 1025)+`"}`); w.Code != 422 {
		t.Fatalf("oversize reason: %d %s", w.Code, w.Body.String())
	}
}

func TestUpstreamNamesHTTPContract(t *testing.T) {
	h, repo, cfg, cookie := testAPI(t)
	active, disabled, archived, missing := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	repo.upstreams[active] = archivedTestUpstream(t, active, "active", false)
	u := archivedTestUpstream(t, disabled, "disabled", false)
	u.Enabled = false
	repo.upstreams[disabled] = u
	repo.upstreams[archived] = archivedTestUpstream(t, archived, "archived", true)

	const path = "/api/upstreams/names"
	target := path + "?id=" + disabled + "&id=" + disabled + "&id=" + archived + "&id=" + missing
	w := request(h, cfg, cookie, "GET", target, "")
	if want := `{"data":[{"id":"` + disabled + `","name":"disabled"}]}`; w.Code != 200 || strings.TrimSpace(w.Body.String()) != want {
		t.Fatalf("name projection: %d %s", w.Code, w.Body.String())
	}
	contract(t, path, "GET", w)
	w = request(h, cfg, cookie, "GET", path+"?id="+missing, "")
	if w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"data":[]}` {
		t.Fatalf("unknown upstream: %d %s", w.Code, w.Body.String())
	}
	for _, target := range []string{
		path,
		path + "?id=bad",
		path + "?id=" + active + "&id=%zz",
		path + "?id=" + active + strings.Repeat("&id="+active, 100),
	} {
		w := request(h, cfg, cookie, "GET", target, "")
		if w.Code != 422 {
			t.Fatalf("invalid ID selection: %d %s", w.Code, w.Body.String())
		}
	}
}
