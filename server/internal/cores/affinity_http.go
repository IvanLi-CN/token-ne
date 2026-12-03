package cores

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

func (h *HTTP) affinityResolve(w http.ResponseWriter, r *http.Request) {
	if !h.internal(w, r) {
		return
	}
	var body struct {
		DownstreamKeyID string `json:"downstream_key_id"`
		PromptCacheKey  string `json:"prompt_cache_key"`
		ResolvedModelID string `json:"resolved_model_id"`
	}
	raw, e := readJSON(w, r, 8<<10)
	if e != nil || json.Unmarshal(raw, &body) != nil {
		writeError(w, 400, "malformed_request", "invalid affinity resolve body")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	v, e := h.Affinity.ResolveAffinity(ctx, body.DownstreamKeyID, body.PromptCacheKey, body.ResolvedModelID)
	if e != nil {
		mapAffinityError(w, e)
		return
	}
	writeCoreJSON(w, 200, v)
}

func (h *HTTP) affinityObserve(w http.ResponseWriter, r *http.Request) {
	if !h.internal(w, r) {
		return
	}
	var body store.AffinityObservation
	raw, e := readJSON(w, r, 8<<10)
	if e != nil || json.Unmarshal(raw, &body) != nil {
		writeError(w, 400, "malformed_request", "invalid affinity observation body")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	v, e := h.Affinity.ObserveAffinity(ctx, body)
	if e != nil {
		mapAffinityError(w, e)
		return
	}
	writeCoreJSON(w, 200, v)
}

func (h *HTTP) affinitySnapshot(w http.ResponseWriter, r *http.Request) {
	if !h.internal(w, r) {
		return
	}
	limit := 1000
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if n, e := strconv.Atoi(raw); e == nil && n > 0 {
			limit = n
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	v, e := h.Affinity.AffinitySnapshot(ctx, r.URL.Query().Get("cursor"), limit)
	if e != nil {
		mapAffinityError(w, e)
		return
	}
	writeCoreJSON(w, 200, v)
}

func mapAffinityError(w http.ResponseWriter, e error) {
	var field *store.FieldError
	switch {
	case errors.Is(e, store.ErrNotFound):
		writeError(w, 404, "not_found", "conversation affinity not found")
	case errors.As(e, &field):
		writeCoreJSON(w, 422, map[string]any{"protocol_version": Protocol, "error": map[string]any{
			"code": "validation_failed", "message": "invalid affinity input", "retryable": false,
			"details": []map[string]string{{"path": field.Path, "reason": field.Reason}},
		}})
	default:
		writeError(w, 503, "storage_unavailable", "conversation affinity storage unavailable")
	}
}
