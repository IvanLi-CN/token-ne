package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/config"
	"github.com/IvanLi-CN/token-ne/server/internal/metrics"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

type affinityRepo struct {
	*fakeRepo
	detail     store.AffinityDetail
	detailErr  error
	bindErr    error
	audit      store.Audit
	records    store.AffinityRequestPage
	recordsErr error
	cursor     string
	limit      int
	reads      int
}

func (r *affinityRepo) ResolveAffinity(context.Context, string, string, string) (store.AffinityResolution, error) {
	return store.AffinityResolution{}, nil
}

func (r *affinityRepo) ObserveAffinity(context.Context, store.AffinityObservation) (store.AffinityObserveResult, error) {
	return store.AffinityObserveResult{}, nil
}

func (r *affinityRepo) AffinitySnapshot(context.Context, string, int) (store.AffinitySnapshotPage, error) {
	return store.AffinitySnapshotPage{}, nil
}

func (r *affinityRepo) AffinityDetail(context.Context, string, string) (store.AffinityDetail, error) {
	return r.detail, r.detailErr
}

func (r *affinityRepo) AffinityRequests(_ context.Context, _, _, cursor string, limit int) (store.AffinityRequestPage, error) {
	r.cursor, r.limit, r.reads = cursor, limit, r.reads+1
	return r.records, r.recordsErr
}

func (r *affinityRepo) BindAffinityFallback(_ context.Context, _, _, _ string, a store.Audit) (store.AffinityDetail, error) {
	r.audit = a
	return r.detail, r.bindErr
}

func (r *affinityRepo) ClearAffinityFallback(_ context.Context, _, _ string, a store.Audit) (store.AffinityDetail, error) {
	r.audit = a
	return r.detail, nil
}

func (r *affinityRepo) ResetAffinity(_ context.Context, _, _ string, a store.Audit) (store.AffinityDetail, error) {
	r.audit = a
	return r.detail, nil
}

func TestAffinityManagementRoutes(t *testing.T) {
	hash, e := auth.HashPassword("password")
	if e != nil {
		t.Fatal(e)
	}
	keyID := uuid.NewString()
	detail := store.AffinityDetail{Key: store.AffinityKey{DownstreamKeyID: keyID, PromptCacheKey: "conv"}, Epoch: 2, Bindings: []store.AffinityBinding{}}
	base := &fakeRepo{
		admin:         store.Admin{ID: uuid.NewString(), Username: "admin", PasswordHash: hash, SessionVersion: 1},
		featureStates: map[string]store.FeatureState{"routing.conversation_affinity": {Key: "routing.conversation_affinity", Value: json.RawMessage(`true`), Revision: 1}},
	}
	repo := &affinityRepo{fakeRepo: base, detail: detail}
	cfg := config.Config{PublicOrigin: "https://admin.example", SessionSecret: strings.Repeat("s", 32), MasterKey: make([]byte, 32), AllowPrivateUpstreams: true, LocalLoginEnabled: true, SessionTTLHours: 720}
	token, _ := auth.EncodeSession([]byte(cfg.SessionSecret), auth.Session{AdminID: base.admin.ID, Expires: time.Now().Add(time.Hour).Unix(), Version: 1})
	cookie := &http.Cookie{Name: auth.CookieName, Value: token}
	invalidated := make(chan store.AffinityKey, 3)
	handler := NewRouterWithUsageAndEgressAndAffinity(cfg, repo, metrics.New(), EgressOptions{}, func(_ context.Context, keys []store.AffinityKey, _ bool) {
		for _, key := range keys {
			invalidated <- key
		}
	})
	path := "/api/affinity-bindings/" + keyID + "/conv"
	do := func(method, target string, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, target, strings.NewReader(body))
		req.AddCookie(cookie)
		req.Header.Set("Origin", cfg.PublicOrigin)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		return w
	}

	repo.detailErr = store.ErrNotFound
	if w := do("GET", path, ""); w.Code != http.StatusNotFound {
		t.Fatalf("GET missing = %d %s", w.Code, w.Body.String())
	}
	repo.detailErr = nil
	if w := do("GET", path, ""); w.Code != http.StatusOK {
		t.Fatalf("GET = %d %s", w.Code, w.Body.String())
	} else {
		contract(t, "/api/affinity-bindings/{downstream_key_id}/{prompt_cache_key}", "GET", w)
	}
	longKey := httptest.NewRequest("GET", "/", nil)
	longKey.SetPathValue("downstream_key_id", keyID)
	longKey.SetPathValue("prompt_cache_key", strings.Repeat("x", 257))
	longW := httptest.NewRecorder()
	// The contract normalises the path segment: an overlong key is truncated to
	// 256 runes instead of being refused, so it addresses the same row the data
	// plane would have written.
	_, longPrompt, ok := affinityPath(longW, longKey)
	if !ok || len([]rune(longPrompt)) != 256 || longPrompt != strings.Repeat("x", 256) {
		t.Fatalf("long key normalization = %d %q %s", longW.Code, longPrompt, longW.Body.String())
	}
	emptyKey := httptest.NewRequest("GET", "/", nil)
	emptyKey.SetPathValue("downstream_key_id", keyID)
	emptyKey.SetPathValue("prompt_cache_key", "  ")
	emptyW := httptest.NewRecorder()
	if _, _, ok := affinityPath(emptyW, emptyKey); ok || emptyW.Code != http.StatusUnprocessableEntity {
		t.Fatalf("blank key validation = %d %s", emptyW.Code, emptyW.Body.String())
	}
	trimmedKey := httptest.NewRequest("GET", "/", nil)
	trimmedKey.SetPathValue("downstream_key_id", keyID)
	trimmedKey.SetPathValue("prompt_cache_key", "  conv  ")
	trimmedW := httptest.NewRecorder()
	// The path segment is normalized exactly like the data plane's ingest, so
	// surrounding whitespace addresses the row the core wrote, not a neighbour.
	if _, trimmed, ok := affinityPath(trimmedW, trimmedKey); !ok || trimmed != "conv" {
		t.Fatalf("trim normalization = %d %q %s", trimmedW.Code, trimmed, trimmedW.Body.String())
	}
	nulKey := httptest.NewRequest("GET", "/", nil)
	nulKey.SetPathValue("downstream_key_id", keyID)
	nulKey.SetPathValue("prompt_cache_key", "con\x00v")
	nulW := httptest.NewRecorder()
	if _, _, ok := affinityPath(nulW, nulKey); ok || nulW.Code != http.StatusUnprocessableEntity {
		t.Fatalf("NUL key validation = %d %s", nulW.Code, nulW.Body.String())
	}

	base.featureStates["routing.conversation_affinity"] = store.FeatureState{Key: "routing.conversation_affinity", Value: json.RawMessage(`false`), Revision: 2}
	if w := do("GET", path, ""); w.Code != http.StatusOK {
		t.Fatalf("disabled GET = %d %s", w.Code, w.Body.String())
	}
	if w := do("PUT", path+"/fallback", `{"upstream_id":"`+uuid.NewString()+`"}`); w.Code != http.StatusForbidden {
		t.Fatalf("disabled PUT = %d %s", w.Code, w.Body.String())
	}
	base.featureStates["routing.conversation_affinity"] = store.FeatureState{Key: "routing.conversation_affinity", Value: json.RawMessage(`true`), Revision: 3}
	repo.detail = store.AffinityDetail{Key: detail.Key, Epoch: 2, Bindings: []store.AffinityBinding{}}
	if w := do("PUT", path+"/fallback", `{"upstream_id":"`+uuid.NewString()+`"}`); w.Code != http.StatusOK {
		t.Fatalf("PUT = %d %s", w.Code, w.Body.String())
	} else {
		contract(t, "/api/affinity-bindings/{downstream_key_id}/{prompt_cache_key}/fallback", "PUT", w)
	}
	var invalidatedKey store.AffinityKey
	select {
	case invalidatedKey = <-invalidated:
	case <-time.After(time.Second):
		t.Fatal("affinity invalidation was not pushed")
	}
	if repo.audit.Action != "affinity.bind" || invalidatedKey.DownstreamKeyID != keyID {
		t.Fatalf("bind side effects: audit=%+v invalidated=%+v", repo.audit, invalidated)
	}
	repo.bindErr = store.ErrReference
	if w := do("PUT", path+"/fallback", `{"upstream_id":"`+uuid.NewString()+`"}`); w.Code != http.StatusNotFound {
		t.Fatalf("missing downstream key = %d %s", w.Code, w.Body.String())
	}
	repo.bindErr = nil
	var payload map[string]any
	if e := json.Unmarshal(repo.audit.Payload, &payload); e != nil || payload["epoch_after"] != float64(3) || payload["upstream_id"] == nil {
		t.Fatalf("bind audit payload: %s %v", repo.audit.Payload, e)
	}

	if w := do("DELETE", path+"/fallback", ""); w.Code != http.StatusOK {
		t.Fatalf("DELETE = %d %s", w.Code, w.Body.String())
	}
	if w := do("POST", path+"/reset", ""); w.Code != http.StatusOK {
		t.Fatalf("POST reset = %d %s", w.Code, w.Body.String())
	}

	repo.bindErr = &store.FieldError{Path: "upstream_id", Reason: "must reference an enabled upstream", Kind: store.ErrReference}
	if w := do("PUT", path+"/fallback", `{"upstream_id":"`+uuid.NewString()+`"}`); w.Code != http.StatusUnprocessableEntity || !strings.Contains(w.Body.String(), "upstream_unavailable") {
		t.Fatalf("unavailable bind = %d %s", w.Code, w.Body.String())
	}
}

func TestAffinitySurfaceReportsStorageCapabilityGap(t *testing.T) {
	h, _, cfg, cookie := testAPI(t)
	w := request(h, cfg, cookie, "GET", "/api/affinity-bindings/00000000-0000-0000-0000-000000000001/conv", "")
	if w.Code != http.StatusServiceUnavailable || !strings.Contains(w.Body.String(), "storage_unavailable") {
		t.Fatalf("missing AffinityAdmin = %d %s", w.Code, w.Body.String())
	}
}

// TestAffinityRequestRecordsRoute covers the conversation record page. The
// affinity key addresses the conversation, so a key without records is a valid
// empty page and only an unknown downstream key id is a 404.
func TestAffinityRequestRecordsRoute(t *testing.T) {
	hash, e := auth.HashPassword("password")
	if e != nil {
		t.Fatal(e)
	}
	keyID := uuid.NewString()
	base := &fakeRepo{
		admin: store.Admin{ID: uuid.NewString(), Username: "admin", PasswordHash: hash, SessionVersion: 1},
		featureStates: map[string]store.FeatureState{
			"routing.conversation_affinity": {Key: "routing.conversation_affinity", Value: json.RawMessage(`false`), Revision: 1},
		},
	}
	repo := &affinityRepo{fakeRepo: base}
	cfg := config.Config{PublicOrigin: "https://admin.example", SessionSecret: strings.Repeat("s", 32), MasterKey: make([]byte, 32), LocalLoginEnabled: true, SessionTTLHours: 720}
	token, _ := auth.EncodeSession([]byte(cfg.SessionSecret), auth.Session{AdminID: base.admin.ID, Expires: time.Now().Add(time.Hour).Unix(), Version: 1})
	cookie := &http.Cookie{Name: auth.CookieName, Value: token}
	h := NewRouterWithUsageAndEgressAndAffinity(cfg, repo, metrics.New(), EgressOptions{}, nil)
	const spec = "/api/affinity-bindings/{downstream_key_id}/{prompt_cache_key}/requests"
	target := "/api/affinity-bindings/" + keyID + "/conv/requests"

	if w := request(h, cfg, nil, "GET", target, ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous = %d %s", w.Code, w.Body.String())
	}

	// An existing key that never recorded a request is an empty page, and the
	// records stay readable while the affinity feature is disabled.
	repo.records = store.AffinityRequestPage{Records: []store.RequestSummary{}}
	w := request(h, cfg, cookie, "GET", target, "")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"records":[]`) || !strings.Contains(w.Body.String(), `"next_cursor":null`) {
		t.Fatalf("empty page = %d %s", w.Code, w.Body.String())
	}
	contract(t, spec, "GET", w)

	// A page carries the request-list summary and the page size the client asked
	// for, and no request or response body.
	occurred := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	repo.records = store.AffinityRequestPage{
		Records:    []store.RequestSummary{{EventID: uuid.NewString(), RequestID: "req-" + keyID[:8], OccurredAt: occurred, Outcome: "success", RequestCount: 1}},
		NextCursor: "opaque-page-cursor",
	}
	w = request(h, cfg, cookie, "GET", target+"?limit=7&cursor=page-2", "")
	if w.Code != http.StatusOK {
		t.Fatalf("records = %d %s", w.Code, w.Body.String())
	}
	contract(t, spec, "GET", w)
	// Both page parameters reach the store: dropping the cursor would silently
	// break “load older” while every other case here stays green.
	if repo.limit != 7 || repo.cursor != "page-2" {
		t.Fatalf("forwarded page = limit %d cursor %q", repo.limit, repo.cursor)
	}
	var page struct {
		Records    []map[string]json.RawMessage `json:"records"`
		NextCursor *string                      `json:"next_cursor"`
	}
	if e := json.Unmarshal(w.Body.Bytes(), &page); e != nil {
		t.Fatal(e)
	}
	if len(page.Records) != 1 || page.NextCursor == nil || *page.NextCursor != "opaque-page-cursor" {
		t.Fatalf("page = %s", w.Body.String())
	}
	for _, field := range []string{"body", "request_body", "response_body", "messages"} {
		if _, ok := page.Records[0][field]; ok {
			t.Fatalf("record carries a body field: %s", field)
		}
	}

	// A limit that is not a page size is refused before the store is reached.
	reads := repo.reads
	for _, raw := range []string{"0", "-1", "abc", "1.5"} {
		if w := request(h, cfg, cookie, "GET", target+"?limit="+raw, ""); w.Code != http.StatusUnprocessableEntity {
			t.Fatalf("limit=%s = %d %s", raw, w.Code, w.Body.String())
		}
	}
	if repo.reads != reads {
		t.Fatal("an invalid limit reached the store")
	}

	// A cursor this endpoint never minted is a request problem, not a storage
	// failure.
	repo.recordsErr = &store.FieldError{Path: "cursor", Reason: "must be a cursor returned by this endpoint"}
	w = request(h, cfg, cookie, "GET", target+"?cursor=not-a-cursor", "")
	if w.Code != http.StatusUnprocessableEntity || !strings.Contains(w.Body.String(), `"cursor"`) {
		t.Fatalf("malformed cursor = %d %s", w.Code, w.Body.String())
	}
	contract(t, spec, "GET", w)

	// Only an unknown downstream key id is a 404.
	repo.recordsErr = store.ErrNotFound
	w = request(h, cfg, cookie, "GET", target, "")
	if w.Code != http.StatusNotFound {
		t.Fatalf("unknown key = %d %s", w.Code, w.Body.String())
	}
	contract(t, spec, "GET", w)
}
