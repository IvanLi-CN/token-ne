package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/metrics"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

// The SSE route must sit behind the existing session middleware and reject a
// cross-origin EventSource; the hub itself is a plain handler here so the test
// stays independent of the live package.
func TestLiveChannelAuthAndOrigin(t *testing.T) {
	_, repo, cfg, cookie := testAPI(t)
	hub := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	h := NewRouterWithUsage(cfg, repo, metrics.New(), LiveRegistrar(hub))
	path := "/api/events?topics=e30"

	if got := request(h, cfg, nil, "GET", path, ""); got.Code != 401 {
		t.Fatalf("unauthenticated: %d", got.Code)
	}
	req := httptest.NewRequest("GET", path, nil)
	req.AddCookie(cookie)
	req.Header.Set("Origin", "https://evil.example")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != 403 {
		t.Fatalf("cross-origin: %d %s", w.Code, w.Body.String())
	}
	if got := request(h, cfg, cookie, "GET", path, ""); got.Code != 204 {
		t.Fatalf("authenticated stream: %d %s", got.Code, got.Body.String())
	}
}

// The request row must expose the optional prompt cache key so the live
// records and details surfaces can show it without a second query.
func TestRequestRowCarriesPromptCacheKey(t *testing.T) {
	_, repo, cfg, cookie := testAPI(t)
	h := NewRouterWithUsage(cfg, repo, metrics.New())
	key := "cache-key"
	repo.requests = []store.RequestSummary{{
		EventID: "0193f0c2-7b1a-7c3e-9f00-000000000001", RequestID: "req",
		OccurredAt: time.Now().UTC(), PromptCacheKey: &key, Outcome: "success", AttemptCount: 1,
	}}
	got := request(h, cfg, cookie, "GET", "/api/requests", "")
	if got.Code != 200 {
		t.Fatalf("requests: %d %s", got.Code, got.Body.String())
	}
	if !containsJSONField(got.Body.Bytes(), "prompt_cache_key", "cache-key") {
		t.Fatalf("row lacks prompt_cache_key: %s", got.Body.String())
	}
}

func containsJSONField(body []byte, field, value string) bool {
	var v struct {
		Data []map[string]any `json:"data"`
	}
	if json.Unmarshal(body, &v) != nil || len(v.Data) != 1 {
		return false
	}
	return v.Data[0][field] == value
}
