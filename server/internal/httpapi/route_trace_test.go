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

func (r *rejectionRepo) RouteTraces(context.Context, store.RouteTraceFilter) ([]store.RouteTraceRequest, error) {
	return nil, nil
}

func (r *rejectionRepo) RouteRejections(_ context.Context, f store.RejectionFilter) ([]store.RouteRejection, error) {
	r.filter = f
	return nil, nil
}

func (r *rejectionRepo) RouteRejectionRetention() time.Duration { return r.retention }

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
