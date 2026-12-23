package httpapi

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/features"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/IvanLi-CN/token-ne/server/internal/usage"
)

// routeTraceRepository is separate from usageRepository so the existing
// request-detail fakes stay focused on the accounting surface.
type routeTraceRepository interface {
	RouteTraces(context.Context, store.RouteTraceFilter) ([]store.RouteTraceRequest, error)
	RouteRejections(context.Context, store.RejectionFilter) ([]store.RouteRejection, error)
}

type routeTraceAPI struct {
	repo routeTraceRepository
}

type routeRejectionRetentionProvider interface {
	RouteRejectionRetention() time.Duration
}

func registerRouteTrace(m *http.ServeMux, a *API) {
	repo, ok := a.repo.(routeTraceRepository)
	if !ok {
		return
	}
	h := routeTraceAPI{repo: repo}
	m.HandleFunc("GET /api/route-traces", withUsageRequestID(a.protect(a.requireFeature(features.RouteTrace, h.traces))))
	m.HandleFunc("GET /api/route-rejections", withUsageRequestID(a.protect(a.requireFeature(features.RouteTrace, h.rejections))))
}

func (h routeTraceAPI) traces(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	downstream := q.Get("downstream_key_id")
	prompt := q.Get("prompt_cache_key")
	upstream := q.Get("upstream_id")
	if (downstream == "") != (prompt == "") {
		usageBadQuery(w, r, "downstream_key_id and prompt_cache_key must be used together")
		return
	}
	if downstream != "" && !usage.CanonicalUUID(downstream, false) {
		usageBadQuery(w, r, "downstream_key_id must be a canonical UUID")
		return
	}
	if upstream != "" && !usage.CanonicalUUID(upstream, false) {
		usageBadQuery(w, r, "upstream_id must be a canonical UUID")
		return
	}
	if downstream == "" && upstream == "" {
		usageBadQuery(w, r, "a conversation or upstream filter is required")
		return
	}
	scope := q.Get("scope")
	if scope == "" {
		scope = "terminal"
	}
	if scope != "terminal" && scope != "touched" {
		usageBadQuery(w, r, "scope must be terminal or touched")
		return
	}
	limit := 50
	if raw := q.Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > 100 {
			usageBadQuery(w, r, "limit must be between 1 and 100")
			return
		}
		limit = n
	}
	f := store.RouteTraceFilter{
		DownstreamKeyID: downstream, PromptCacheKey: prompt,
		UpstreamID: upstream, Scope: scope, Limit: limit,
	}
	before, beforeID := q.Get("before"), q.Get("before_event_id")
	if (before == "") != (beforeID == "") {
		usageBadQuery(w, r, "before and before_event_id must be used together")
		return
	}
	if before != "" {
		at, err := time.Parse(time.RFC3339, before)
		if err != nil {
			usageBadQuery(w, r, "before must be RFC3339")
			return
		}
		if !usage.CanonicalUUID(beforeID, false) {
			usageBadQuery(w, r, "before_event_id must be a canonical UUID")
			return
		}
		f.Before = &at
		f.BeforeEventID = beforeID
	}
	rows, err := h.repo.RouteTraces(r.Context(), f)
	if err != nil {
		storageError(w, r, err, "")
		return
	}
	terminal, touched := 0, 0
	if upstream != "" {
		for _, row := range rows {
			if row.UpstreamID != nil && *row.UpstreamID == upstream {
				terminal++
			}
			for _, attempt := range row.Attempts {
				if attempt.UpstreamID == upstream {
					touched++
					break
				}
			}
		}
	}
	writeJSON(w, 200, map[string]any{
		"data":   emptySlice(rows),
		"counts": map[string]int{"terminal": terminal, "touched": touched},
	})
}

func (h routeTraceAPI) rejections(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	window := time.Hour
	switch q.Get("window") {
	case "", "1h":
	case "5m":
		window = 5 * time.Minute
	case "15m":
		window = 15 * time.Minute
	case "24h":
		window = 24 * time.Hour
	case "6h":
		window = 6 * time.Hour
	case "48h":
		window = 48 * time.Hour
	case "1w":
		window = 7 * 24 * time.Hour
	case "all":
		// Rejections have no rollup; all is bounded by their configured raw
		// retention, matching the prune pass instead of a hard-coded week.
		window = 7 * 24 * time.Hour
		if provider, ok := h.repo.(routeRejectionRetentionProvider); ok {
			window = provider.RouteRejectionRetention()
		}
	default:
		usageBadQuery(w, r, "window must be 5m, 15m, 1h, 6h, 24h, 48h, 1w or all")
		return
	}
	reason := q.Get("reason")
	if reason != "" && (!validName(reason, 128) || strings.ContainsRune(reason, 0)) {
		usageBadQuery(w, r, "invalid reason")
		return
	}
	limit := 50
	if raw := q.Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > 100 {
			usageBadQuery(w, r, "limit must be between 1 and 100")
			return
		}
		limit = n
	}
	to := time.Now().UTC()
	rows, err := h.repo.RouteRejections(r.Context(), store.RejectionFilter{
		From: to.Add(-window), To: to, Reason: reason, Limit: limit,
	})
	if err != nil {
		storageError(w, r, err, "")
		return
	}
	writeJSON(w, 200, map[string]any{"data": emptySlice(rows)})
}
