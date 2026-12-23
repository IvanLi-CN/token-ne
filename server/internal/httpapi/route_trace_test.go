package httpapi

import (
	"context"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

type rejectionRepo struct {
	filter    store.RejectionFilter
	retention time.Duration
}

type plainRejectionRepo struct {
	filter store.RejectionFilter
}

func (r *rejectionRepo) RouteTraces(context.Context, store.RouteTraceFilter) ([]store.RouteTraceRequest, error) {
	return nil, nil
}

func (r *rejectionRepo) RouteRejections(_ context.Context, f store.RejectionFilter) ([]store.RouteRejection, error) {
	r.filter = f
	return nil, nil
}

func (r *rejectionRepo) RouteRejectionRetention() time.Duration { return r.retention }

func (r *plainRejectionRepo) RouteTraces(context.Context, store.RouteTraceFilter) ([]store.RouteTraceRequest, error) {
	return nil, nil
}

func (r *plainRejectionRepo) RouteRejections(_ context.Context, f store.RejectionFilter) ([]store.RouteRejection, error) {
	r.filter = f
	return nil, nil
}

func TestRouteRejectionsAllUsesConfiguredRetention(t *testing.T) {
	repo := &rejectionRepo{retention: 90 * 24 * time.Hour}
	h := routeTraceAPI{repo: repo}
	w := httptest.NewRecorder()
	h.rejections(w, httptest.NewRequest("GET", "/api/route-rejections?window=all", nil))
	if w.Code != 200 {
		t.Fatalf("rejections: %d %s", w.Code, w.Body.String())
	}
	if got := repo.filter.To.Sub(repo.filter.From); got != 90*24*time.Hour {
		t.Fatalf("all window = %s, want configured 90d retention", got)
	}
}

func TestRouteRejectionWindowsAcceptLegacyAliases(t *testing.T) {
	cases := []struct {
		query string
		want  time.Duration
	}{
		{"", time.Hour},
		{"window=5m", 5 * time.Minute},
		{"window=15m", 15 * time.Minute},
		{"window=1h", time.Hour},
		{"window=6h", 6 * time.Hour},
		{"window=24h", 24 * time.Hour},
		{"window=48h", 48 * time.Hour},
		{"window=1w", 7 * 24 * time.Hour},
		{"window=all", 7 * 24 * time.Hour},
	}
	for _, c := range cases {
		repo := &rejectionRepo{retention: 7 * 24 * time.Hour}
		h := routeTraceAPI{repo: repo}
		w := httptest.NewRecorder()
		h.rejections(w, httptest.NewRequest("GET", "/api/route-rejections?"+c.query, nil))
		if w.Code != 200 {
			t.Fatalf("%q: status=%d body=%s", c.query, w.Code, w.Body.String())
		}
		if got := repo.filter.To.Sub(repo.filter.From); got != c.want {
			t.Fatalf("%q: window=%s, want %s", c.query, got, c.want)
		}
	}
}

func TestRouteRejectionsAllFallsBackToSevenDaysWithoutRetentionProvider(t *testing.T) {
	repo := &plainRejectionRepo{}
	h := routeTraceAPI{repo: repo}
	w := httptest.NewRecorder()
	h.rejections(w, httptest.NewRequest("GET", "/api/route-rejections?window=all", nil))
	if w.Code != 200 {
		t.Fatalf("rejections: %d %s", w.Code, w.Body.String())
	}
	if got := repo.filter.To.Sub(repo.filter.From); got != 7*24*time.Hour {
		t.Fatalf("fallback all window = %s, want 7d", got)
	}
}

func TestRouteRejectionsRejectUnknownWindow(t *testing.T) {
	h := routeTraceAPI{repo: &rejectionRepo{retention: 7 * 24 * time.Hour}}
	w := httptest.NewRecorder()
	h.rejections(w, httptest.NewRequest("GET", "/api/route-rejections?window=2h", nil))
	if w.Code != 400 {
		t.Fatalf("unknown window status = %d, want 400", w.Code)
	}
}
