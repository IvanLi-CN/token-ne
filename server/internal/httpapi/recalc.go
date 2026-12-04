package httpapi

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

type recalcRepository interface {
	EnqueuePricingRecalc(context.Context, store.Audit, string, []string, bool, *time.Time, *time.Time, bool) (string, error)
	RecalcBatch(context.Context, string) (store.RecalcBatch, error)
	RecalcBatches(context.Context) ([]store.RecalcBatch, error)
	CancelRecalcBatch(context.Context, string, store.Audit) (store.RecalcBatch, error)
	RetryRecalcBatch(context.Context, string, store.Audit) (store.RecalcBatch, error)
}

type recalcAPI struct {
	api  *API
	repo recalcRepository
}

func registerPricingRecalc(m *http.ServeMux, a *API) {
	repo, ok := a.repo.(recalcRepository)
	if !ok {
		registerUnavailable(m, a,
			"POST /api/pricing/recalc",
			"GET /api/pricing/recalc/batches",
			"GET /api/pricing/recalc/batches/{batch_id}",
			"POST /api/pricing/recalc/batches/{batch_id}/cancel",
			"POST /api/pricing/recalc/batches/{batch_id}/retry")
		return
	}
	p := recalcAPI{api: a, repo: repo}
	m.HandleFunc("POST /api/pricing/recalc", a.protect(p.create))
	m.HandleFunc("GET /api/pricing/recalc/batches", a.protect(p.list))
	m.HandleFunc("GET /api/pricing/recalc/batches/{batch_id}", a.protect(p.get))
	m.HandleFunc("POST /api/pricing/recalc/batches/{batch_id}/cancel", a.protect(p.cancel))
	m.HandleFunc("POST /api/pricing/recalc/batches/{batch_id}/retry", a.protect(p.retry))
}

func (p recalcAPI) create(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Models    []string   `json:"models"`
		AllModels bool       `json:"all_models"`
		FromAt    *time.Time `json:"from_at"`
		ToAt      *time.Time `json:"to_at"`
		Force     bool       `json:"force"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.AllModels && len(in.Models) > 0 {
		fail(w, r, 422, "validation_failed", "invalid recalculation request", detail("models", "must be empty when all_models is true"))
		return
	}
	if !in.AllModels && len(in.Models) == 0 {
		fail(w, r, 422, "validation_failed", "invalid recalculation request", detail("models", "select at least one model or set all_models"))
		return
	}
	if in.FromAt != nil && in.ToAt != nil && !in.FromAt.Before(*in.ToAt) {
		fail(w, r, 422, "validation_failed", "invalid recalculation request", detail("to_at", "must be after from_at"))
		return
	}
	id, e := p.repo.EnqueuePricingRecalc(r.Context(), auditFor(r, "pricing.recalc", "pricing_recalc", ""),
		"manual", in.Models, in.AllModels, in.FromAt, in.ToAt, in.Force)
	if e != nil {
		if errors.Is(e, store.ErrNotFound) {
			fail(w, r, 422, "validation_failed", "invalid recalculation request", detail("models", "one or more model IDs do not exist"))
			return
		}
		recalcError(w, r, e)
		return
	}
	batch, e := p.repo.RecalcBatch(r.Context(), id)
	if e != nil {
		recalcError(w, r, e)
		return
	}
	writeJSON(w, 202, batch)
}

func (p recalcAPI) list(w http.ResponseWriter, r *http.Request) {
	v, e := p.repo.RecalcBatches(r.Context())
	if e != nil {
		recalcError(w, r, e)
		return
	}
	writeJSON(w, 200, map[string]any{"data": emptySlice(v)})
}

func (p recalcAPI) get(w http.ResponseWriter, r *http.Request) {
	batchID := r.PathValue("batch_id")
	if _, e := uuid.Parse(batchID); e != nil {
		fail(w, r, 422, "validation_failed", "invalid recalculation request", detail("batch_id", "must be a UUID"))
		return
	}
	v, e := p.repo.RecalcBatch(r.Context(), batchID)
	if e != nil {
		recalcError(w, r, e)
		return
	}
	writeJSON(w, 200, v)
}

func (p recalcAPI) cancel(w http.ResponseWriter, r *http.Request) {
	batchID := r.PathValue("batch_id")
	if _, e := uuid.Parse(batchID); e != nil {
		fail(w, r, 422, "validation_failed", "invalid recalculation request", detail("batch_id", "must be a UUID"))
		return
	}
	v, e := p.repo.CancelRecalcBatch(r.Context(), batchID, auditFor(r, "pricing.recalc.cancel", "pricing_recalc", batchID))
	if e != nil {
		recalcError(w, r, e)
		return
	}
	writeJSON(w, 200, v)
}

func (p recalcAPI) retry(w http.ResponseWriter, r *http.Request) {
	batchID := r.PathValue("batch_id")
	if _, e := uuid.Parse(batchID); e != nil {
		fail(w, r, 422, "validation_failed", "invalid recalculation request", detail("batch_id", "must be a UUID"))
		return
	}
	v, e := p.repo.RetryRecalcBatch(r.Context(), batchID, auditFor(r, "pricing.recalc.retry", "pricing_recalc", batchID))
	if e != nil {
		recalcError(w, r, e)
		return
	}
	writeJSON(w, 200, v)
}

func recalcError(w http.ResponseWriter, r *http.Request, e error) {
	switch {
	case errors.Is(e, store.ErrTimelineInvalid):
		fail(w, r, 422, "validation_failed", "invalid recalculation request", detail("models", "check the requested range and model list"))
	case errors.Is(e, store.ErrRecalcTerminal):
		fail(w, r, 409, "recalc_terminal", "recalculation batch is already terminal", nil)
	case errors.Is(e, store.ErrNotFound):
		storageError(w, r, e, "batch_id")
	default:
		storageError(w, r, e, "batch_id")
	}
}
