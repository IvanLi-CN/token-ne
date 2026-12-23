package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/features"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/IvanLi-CN/token-ne/server/internal/usage"
)

func registerAffinity(m *http.ServeMux, a *API) {
	if _, ok := a.repo.(store.AffinityAdmin); !ok {
		registerUnavailable(m, a,
			"GET /api/affinity-bindings/{downstream_key_id}/{prompt_cache_key}",
			"GET /api/affinity-bindings/{downstream_key_id}/{prompt_cache_key}/requests",
			"PUT /api/affinity-bindings/{downstream_key_id}/{prompt_cache_key}/fallback",
			"DELETE /api/affinity-bindings/{downstream_key_id}/{prompt_cache_key}/fallback",
			"POST /api/affinity-bindings/{downstream_key_id}/{prompt_cache_key}/reset")
		return
	}
	m.HandleFunc("GET /api/affinity-bindings/{downstream_key_id}/{prompt_cache_key}", a.protect(a.affinityDetail))
	m.HandleFunc("GET /api/affinity-bindings/{downstream_key_id}/{prompt_cache_key}/requests", a.protect(a.affinityRequests))
	m.HandleFunc("PUT /api/affinity-bindings/{downstream_key_id}/{prompt_cache_key}/fallback", a.protect(a.requireFeature(features.ConversationAffinity, a.bindAffinityFallback)))
	m.HandleFunc("DELETE /api/affinity-bindings/{downstream_key_id}/{prompt_cache_key}/fallback", a.protect(a.requireFeature(features.ConversationAffinity, a.clearAffinityFallback)))
	m.HandleFunc("POST /api/affinity-bindings/{downstream_key_id}/{prompt_cache_key}/reset", a.protect(a.requireFeature(features.ConversationAffinity, a.resetAffinity)))
}

func (a *API) invalidateAffinity(ctx context.Context, key store.AffinityKey, clearAll bool) {
	if a.affinityInvalidator == nil {
		return
	}
	go a.affinityInvalidator(context.WithoutCancel(ctx), []store.AffinityKey{key}, clearAll)
}

func (a *API) affinityAdmin() store.AffinityAdmin {
	return a.repo.(store.AffinityAdmin)
}

func (a *API) affinityBefore(w http.ResponseWriter, r *http.Request, key, prompt string) (store.AffinityDetail, bool) {
	before, e := a.affinityAdmin().AffinityDetail(r.Context(), key, prompt)
	if e != nil && !errors.Is(e, store.ErrNotFound) {
		storageError(w, r, e, "")
		return store.AffinityDetail{}, false
	}
	return before, true
}

func affinityPath(w http.ResponseWriter, r *http.Request) (string, string, bool) {
	key := r.PathValue("downstream_key_id")
	prompt := strings.TrimSpace(r.PathValue("prompt_cache_key"))
	// The affinity contracts normalise the key before lookup instead of
	// refusing it, so an overlong URL segment addresses the same row the data
	// plane would have written. An empty or NUL-bearing value has no row to
	// address.
	if normalized := usage.NormalizePromptCacheKey(&prompt); normalized != nil {
		prompt = *normalized
	} else {
		fail(w, r, 422, "validation_failed", "invalid prompt cache key", detail("prompt_cache_key", "must contain 1 to 256 characters without NUL"))
		return "", "", false
	}
	return key, prompt, true
}

type affinityBindingView struct {
	DownstreamKeyID string                  `json:"downstream_key_id"`
	Epoch           int64                   `json:"epoch"`
	Fallback        *store.AffinityFallback `json:"fallback"`
	Bindings        []store.AffinityBinding `json:"bindings"`
	Usage           *store.AffinityUsage    `json:"usage,omitempty"`
}

type affinityUsageReader interface {
	AffinityUsage(context.Context, string, string, string, time.Time, time.Time, time.Time) (store.AffinityUsage, error)
}

func affinityView(v store.AffinityDetail) affinityBindingView {
	return affinityBindingView{
		DownstreamKeyID: v.Key.DownstreamKeyID,
		Epoch:           v.Epoch,
		Fallback:        v.Fallback,
		Bindings:        v.Bindings,
	}
}

func affinityViewWithUsage(v store.AffinityDetail, usage *store.AffinityUsage) affinityBindingView {
	out := affinityView(v)
	out.Usage = usage
	return out
}

func (a *API) affinityDetail(w http.ResponseWriter, r *http.Request) {
	key, prompt, ok := affinityPath(w, r)
	if !ok {
		return
	}
	window := r.URL.Query().Get("window")
	if window == "" {
		window = "all"
	}
	now := time.Now().UTC()
	from, to, _, ok := store.ResolveLiveWindow(window, now)
	if !ok {
		fail(w, r, 422, "validation_failed", "invalid window", detail("window", "must be 5m, 1h, 24h, 48h, 1w or all"))
		return
	}
	v, e := a.affinityAdmin().AffinityDetail(r.Context(), key, prompt)
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	var usage *store.AffinityUsage
	if reader, ok := a.affinityAdmin().(affinityUsageReader); ok {
		u, err := reader.AffinityUsage(r.Context(), key, prompt, window, from, to, now)
		if err != nil {
			storageError(w, r, err, "")
			return
		}
		usage = &u
	}
	writeJSON(w, 200, affinityViewWithUsage(v, usage))
}

// affinityRecordsView is the recorded-request page of one conversation. The
// rows are the same shape as the request list, so the client can render them
// with the table it already has; no body ever appears here.
type affinityRecordsView struct {
	Records    []store.RequestSummary `json:"records"`
	NextCursor *string                `json:"next_cursor"`
}

func (a *API) affinityRequests(w http.ResponseWriter, r *http.Request) {
	key, prompt, ok := affinityPath(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	limit := 0
	if raw := q.Get("limit"); raw != "" {
		n, e := strconv.Atoi(raw)
		if e != nil || n < 1 {
			fail(w, r, 422, "validation_failed", "invalid limit", detail("limit", "must be a positive integer; values above 100 are capped"))
			return
		}
		limit = n
	}
	page, e := a.affinityAdmin().AffinityRequests(r.Context(), key, prompt, q.Get("cursor"), limit)
	if e != nil {
		// The store refuses a cursor it never minted and a malformed affinity
		// key with a field error; both are request problems, not storage
		// failures.
		var field *store.FieldError
		if errors.As(e, &field) {
			fail(w, r, 422, "validation_failed", "invalid "+strings.ReplaceAll(field.Path, "_", " "), detail(field.Path, field.Reason))
			return
		}
		storageError(w, r, e, "")
		return
	}
	out := affinityRecordsView{Records: emptySlice(page.Records)}
	if page.NextCursor != "" {
		out.NextCursor = &page.NextCursor
	}
	writeJSON(w, 200, out)
}

func (a *API) bindAffinityFallback(w http.ResponseWriter, r *http.Request) {
	key, prompt, ok := affinityPath(w, r)
	if !ok {
		return
	}
	var body struct {
		UpstreamID string `json:"upstream_id"`
	}
	if !decode(w, r, &body, "upstream_id") {
		return
	}
	fingerprint := store.AffinityFingerprint(key, prompt)
	audit := auditFor(r, "affinity.bind", "affinity_binding", fingerprint)
	before, ok := a.affinityBefore(w, r, key, prompt)
	if !ok {
		return
	}
	audit.Payload, _ = json.Marshal(map[string]any{
		"upstream_id": body.UpstreamID, "epoch_before": before.Epoch,
		"epoch_after": before.Epoch + 1, "binding_count": len(before.Bindings),
	})
	v, e := a.affinityAdmin().BindAffinityFallback(r.Context(), key, prompt, body.UpstreamID, audit)
	if e != nil {
		var field *store.FieldError
		if errors.As(e, &field) && field.Path == "upstream_id" {
			fail(w, r, 422, "upstream_unavailable", "target upstream is unavailable", detail("upstream_id", field.Reason))
			return
		}
		if errors.Is(e, store.ErrReference) {
			fail(w, r, 404, "not_found", "downstream key not found", detail("downstream_key_id", "does not exist"))
			return
		}
		storageError(w, r, e, "upstream_id")
		return
	}
	a.invalidateAffinity(r.Context(), store.AffinityKey{DownstreamKeyID: key, PromptCacheKey: prompt}, false)
	writeJSON(w, 200, affinityView(v))
}

func (a *API) clearAffinityFallback(w http.ResponseWriter, r *http.Request) {
	key, prompt, ok := affinityPath(w, r)
	if !ok {
		return
	}
	fingerprint := store.AffinityFingerprint(key, prompt)
	audit := auditFor(r, "affinity.clear_fallback", "affinity_binding", fingerprint)
	before, ok := a.affinityBefore(w, r, key, prompt)
	if !ok {
		return
	}
	audit.Payload, _ = json.Marshal(map[string]any{
		"epoch_before": before.Epoch, "epoch_after": before.Epoch + 1,
		"upstream_id": nil, "binding_count": len(before.Bindings),
	})
	v, e := a.affinityAdmin().ClearAffinityFallback(r.Context(), key, prompt, audit)
	if e != nil {
		if errors.Is(e, store.ErrReference) {
			fail(w, r, 404, "not_found", "downstream key not found", detail("downstream_key_id", "does not exist"))
			return
		}
		storageError(w, r, e, "")
		return
	}
	a.invalidateAffinity(r.Context(), store.AffinityKey{DownstreamKeyID: key, PromptCacheKey: prompt}, false)
	writeJSON(w, 200, affinityView(v))
}

func (a *API) resetAffinity(w http.ResponseWriter, r *http.Request) {
	key, prompt, ok := affinityPath(w, r)
	if !ok {
		return
	}
	fingerprint := store.AffinityFingerprint(key, prompt)
	audit := auditFor(r, "affinity.reset", "affinity_binding", fingerprint)
	before, ok := a.affinityBefore(w, r, key, prompt)
	if !ok {
		return
	}
	audit.Payload, _ = json.Marshal(map[string]any{
		"epoch_before": before.Epoch, "epoch_after": before.Epoch + 1,
		"upstream_id": nil, "binding_count": len(before.Bindings),
	})
	v, e := a.affinityAdmin().ResetAffinity(r.Context(), key, prompt, audit)
	if e != nil {
		if errors.Is(e, store.ErrReference) {
			fail(w, r, 404, "not_found", "downstream key not found", detail("downstream_key_id", "does not exist"))
			return
		}
		storageError(w, r, e, "")
		return
	}
	a.invalidateAffinity(r.Context(), store.AffinityKey{DownstreamKeyID: key, PromptCacheKey: prompt}, false)
	writeJSON(w, 200, affinityView(v))
}
