package httpapi

import (
	"strings"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

// TestDeleteReportsBlockingReferences covers the contract in docs/api.md: a
// hard delete blocked by route rules, overrides or capabilities returns 409
// with every reference listed. Upstream DELETE now archives instead, and the
// purge action reports the blockers.
func TestDeleteReportsBlockingReferences(t *testing.T) {
	h, repo, cfg, cookie := testAPI(t)
	repo.deleteErr = &store.ReferenceConflict{Refs: []store.Reference{
		{Kind: "capability", ID: "0f7a2a48-7b4c-4c56-b12a-9e1e5c6d3e61"},
		{Kind: "route_rule", ID: "auth-fast"},
		{Kind: "price_override", ID: "0f7a2a48-7b4c-4c56-b12a-9e1e5c6d3e62"},
	}}
	w := request(h, cfg, cookie, "DELETE", "/api/models/gpt-4o", "")
	if w.Code != 409 {
		t.Fatalf("model delete: %d %s", w.Code, w.Body.String())
	}
	for _, want := range []string{"capabilities[0]", "route_rules[0]", "price_overrides[0]"} {
		if !strings.Contains(w.Body.String(), want) {
			t.Fatalf("model delete missing %s: %s", want, w.Body.String())
		}
	}

	id := uuid.NewString()
	repo.upstreams[id] = store.Upstream{ID: id, Name: "referenced-upstream", Source: store.UpstreamSource{Type: "manual"}}
	if w = request(h, cfg, cookie, "DELETE", "/api/upstreams/"+id, ""); w.Code != 204 {
		t.Fatalf("upstream archive: %d %s", w.Code, w.Body.String())
	}
	if repo.upstreams[id].ArchivedAt == nil {
		t.Fatal("upstream DELETE did not archive the row")
	}
	repo.purgeErr = &store.ReferenceConflict{Refs: []store.Reference{
		{Kind: "route_rule", ID: "auth-fast"},
		{Kind: "price_override", ID: "0f7a2a48-7b4c-4c56-b12a-9e1e5c6d3e62"},
	}}
	w = request(h, cfg, cookie, "POST", "/api/upstreams/"+id+"/purge", "")
	if w.Code != 409 {
		t.Fatalf("upstream purge: %d %s", w.Code, w.Body.String())
	}
	for _, want := range []string{"route_rules[0]", "price_overrides[0]"} {
		if !strings.Contains(w.Body.String(), want) {
			t.Fatalf("purge missing %s: %s", want, w.Body.String())
		}
	}
}

// TestCreateModelAllowsRoutePatternName pins the removed shared namespace: a
// model may reuse a name that a route rule already matches.
func TestCreateModelAllowsRoutePatternName(t *testing.T) {
	h, repo, cfg, cookie := testAPI(t)
	body := `{"model_id":"chat-fast","enabled":true,"billing":{"input_usd_per_mtok":1,"cached_input_usd_per_mtok":null,"output_usd_per_mtok":2}}`
	if w := request(h, cfg, cookie, "POST", "/api/models", body); w.Code != 201 {
		t.Fatalf("status %d %s", w.Code, w.Body.String())
	}
	if _, ok := repo.models["chat-fast"]; !ok {
		t.Fatal("model named by a route pattern was not created")
	}
}

func TestAffinityReferenceDetailsUseFingerprint(t *testing.T) {
	key := "00000000-0000-0000-0000-000000000001"
	prompt := "conversation-secret"
	details := referenceDetails([]store.Reference{{
		Kind: "affinity_manual", ID: key, PromptCacheKey: prompt,
	}})
	if len(details) != 1 {
		t.Fatalf("details = %+v", details)
	}
	if strings.Contains(details[0].Reason, prompt) {
		t.Fatalf("raw prompt cache key leaked: %s", details[0].Reason)
	}
	if !strings.Contains(details[0].Reason, store.AffinityFingerprint(key, prompt)) {
		t.Fatalf("missing fingerprint: %s", details[0].Reason)
	}
}
