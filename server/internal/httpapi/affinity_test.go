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
	detail    store.AffinityDetail
	detailErr error
	bindErr   error
	audit     store.Audit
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
