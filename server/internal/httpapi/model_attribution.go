package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/google/uuid"
)

type attributionCorrectionRepository interface {
	PreviewModelAttributionCorrection(context.Context, []string, string) (store.ModelAttributionCorrectionPreview, error)
	ApplyModelAttributionCorrection(context.Context, store.Audit, []string, string, string) (store.ModelAttributionCorrection, error)
	ModelAttributionCorrections(context.Context, store.ModelAttributionCorrectionFilter) ([]store.ModelAttributionCorrection, error)
	ModelAttributionCorrection(context.Context, string) (store.ModelAttributionCorrection, error)
	UndoModelAttributionCorrection(context.Context, string, string, store.Audit) (store.ModelAttributionCorrection, error)
}

type attributionCorrectionAPI struct {
	api  *API
	repo attributionCorrectionRepository
}

func registerModelAttributionCorrections(m *http.ServeMux, a *API) {
	repo, ok := a.repo.(attributionCorrectionRepository)
	if !ok {
		registerUnavailable(m, a,
			"POST /api/usage/model-attribution-corrections/preview",
			"POST /api/usage/model-attribution-corrections",
			"GET /api/usage/model-attribution-corrections",
			"GET /api/usage/model-attribution-corrections/{batch_id}",
			"POST /api/usage/model-attribution-corrections/{batch_id}/undo")
		return
	}
	h := attributionCorrectionAPI{api: a, repo: repo}
	m.HandleFunc("POST /api/usage/model-attribution-corrections/preview", a.protect(h.preview))
	m.HandleFunc("POST /api/usage/model-attribution-corrections", a.protect(h.apply))
	m.HandleFunc("GET /api/usage/model-attribution-corrections", a.protect(h.list))
	m.HandleFunc("GET /api/usage/model-attribution-corrections/{batch_id}", a.protect(h.get))
	m.HandleFunc("POST /api/usage/model-attribution-corrections/{batch_id}/undo", a.protect(h.undo))
}

type correctionRequest struct {
	EventIDs []string `json:"event_ids"`
	ModelID  string   `json:"model_id"`
	Reason   string   `json:"reason"`
}

func correctionInput(w http.ResponseWriter, r *http.Request, in *correctionRequest, requireReason bool) bool {
	if len(in.EventIDs) == 0 || len(in.EventIDs) > 1000 {
		fail(w, r, 422, "validation_failed", "invalid model attribution correction", detail("event_ids", "must contain 1 to 1000 event IDs"))
		return false
	}
	seen := make(map[string]bool, len(in.EventIDs))
	for _, id := range in.EventIDs {
		if !usage.CanonicalUUID(id, false) {
			fail(w, r, 422, "validation_failed", "invalid model attribution correction", detail("event_ids", "must contain canonical UUIDs"))
			return false
		}
		if seen[id] {
			fail(w, r, 422, "validation_failed", "invalid model attribution correction", detail("event_ids", "must not contain duplicates"))
			return false
		}
		seen[id] = true
	}
	in.ModelID = strings.TrimSpace(in.ModelID)
	if !validName(in.ModelID, 256) {
		fail(w, r, 422, "validation_failed", "invalid model attribution correction", detail("model_id", "must contain 1 to 256 characters"))
		return false
	}
	if requireReason {
		in.Reason = strings.TrimSpace(in.Reason)
		if in.Reason == "" || utf8.RuneCountInString(in.Reason) > 500 {
			fail(w, r, 422, "validation_failed", "invalid model attribution correction", detail("reason", "must contain 1 to 500 characters"))
			return false
		}
	}
	return true
}

func (h attributionCorrectionAPI) preview(w http.ResponseWriter, r *http.Request) {
	var in correctionRequest
	if !decode(w, r, &in) || !correctionInput(w, r, &in, false) {
		return
	}
	out, err := h.repo.PreviewModelAttributionCorrection(r.Context(), in.EventIDs, in.ModelID)
	if err != nil {
		correctionError(w, r, err)
		return
	}
	writeJSON(w, 200, out)
}

func (h attributionCorrectionAPI) apply(w http.ResponseWriter, r *http.Request) {
	var in correctionRequest
	if !decode(w, r, &in) || !correctionInput(w, r, &in, true) {
		return
	}
	out, err := h.repo.ApplyModelAttributionCorrection(r.Context(),
		auditFor(r, "usage.model_attribution.correct", "usage_model_attribution_correction", ""),
		in.EventIDs, in.ModelID, in.Reason)
	if err != nil {
		correctionError(w, r, err)
		return
	}
	writeJSON(w, 202, map[string]any{
		"batch_id": out.ID, "status": out.Status, "selected": out.Selected,
		"updated": out.EventCount, "no_op": out.NoOp, "unknown_cost": out.UnknownCost,
		"target_model": out.TargetModel, "recalc_batch_id": out.RecalcBatchID,
	})
}

func (h attributionCorrectionAPI) list(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit, err := pageLimit(q.Get("limit"))
	if err != nil {
		usageBadQuery(w, r, err.Error())
		return
	}
	cursor, err := DecodeCursor(q.Get("cursor"))
	if err != nil {
		usageBadQuery(w, r, "invalid correction cursor")
		return
	}
	f := store.ModelAttributionCorrectionFilter{Limit: limit + 1, Cursor: cursor}
	if s := q.Get("status"); s != "" {
		if s != "applied" && s != "undone" {
			usageBadQuery(w, r, "status must be applied or undone")
			return
		}
		f.Status = &s
	}
	if s := q.Get("actor"); s != "" {
		if !validName(s, 128) {
			usageBadQuery(w, r, "invalid actor")
			return
		}
		f.Actor = &s
	}
	if s := q.Get("from"); s != "" {
		v, err := time.Parse(time.RFC3339, s)
		if err != nil {
			usageBadQuery(w, r, "from must be an RFC3339 timestamp")
			return
		}
		f.From = &v
	}
	if s := q.Get("to"); s != "" {
		v, err := time.Parse(time.RFC3339, s)
		if err != nil {
			usageBadQuery(w, r, "to must be an RFC3339 timestamp")
			return
		}
		f.To = &v
	}
	if f.From != nil && f.To != nil && !f.From.Before(*f.To) {
		usageBadQuery(w, r, "from must precede to")
		return
	}
	rows, err := h.repo.ModelAttributionCorrections(r.Context(), f)
	if err != nil {
		correctionError(w, r, err)
		return
	}
	out := struct {
		Data       []store.ModelAttributionCorrection `json:"data"`
		NextCursor *string                            `json:"next_cursor"`
	}{Data: emptySlice(rows)}
	if len(rows) > limit {
		last := rows[limit-1]
		next := EncodeCursor(store.Cursor{ID: last.ID, Time: last.CreatedAt})
		out.Data, out.NextCursor = rows[:limit], &next
	}
	writeJSON(w, 200, out)
}

func (h attributionCorrectionAPI) get(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("batch_id")
	if _, err := uuid.Parse(id); err != nil {
		usageBadQuery(w, r, "batch_id must be a UUID")
		return
	}
	out, err := h.repo.ModelAttributionCorrection(r.Context(), id)
	if err != nil {
		correctionError(w, r, err)
		return
	}
	writeJSON(w, 200, out)
}

func (h attributionCorrectionAPI) undo(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("batch_id")
	if _, err := uuid.Parse(id); err != nil {
		usageBadQuery(w, r, "batch_id must be a UUID")
		return
	}
	admin := currentAdmin(r)
	out, err := h.repo.UndoModelAttributionCorrection(r.Context(), id, admin.ID,
		auditFor(r, "usage.model_attribution.undo", "usage_model_attribution_correction", id))
	if err != nil {
		correctionError(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{
		"batch_id": out.ID, "status": out.Status, "event_count": out.EventCount,
		"target_model": out.TargetModel, "recalc_batch_id": out.RecalcBatchID,
		"undone_at": out.UndoneAt, "undone_by": out.UndoneBy,
	})
}

func correctionError(w http.ResponseWriter, r *http.Request, err error) {
	var field *store.FieldError
	var conflict *store.CorrectionConflictError
	var pruned *store.CorrectionEventPrunedError
	switch {
	case errors.As(err, &field):
		fail(w, r, 422, "validation_failed", "invalid model attribution correction", detail(field.Path, field.Reason))
	case errors.As(err, &conflict):
		details := make([]Detail, 0, len(conflict.EventIDs))
		for _, id := range conflict.EventIDs {
			details = append(details, Detail{Path: "event_ids", Reason: id})
		}
		fail(w, r, 409, "correction_conflict", "one or more events changed after this correction", details)
	case errors.As(err, &pruned):
		details := make([]Detail, 0, len(pruned.EventIDs))
		for _, id := range pruned.EventIDs {
			details = append(details, Detail{Path: "event_ids", Reason: id})
		}
		fail(w, r, 409, "event_pruned", "one or more events were removed by usage retention", details)
	case errors.Is(err, store.ErrCorrectionAlreadyUndone):
		fail(w, r, 409, "correction_already_undone", "the correction is already undone", nil)
	case errors.Is(err, store.ErrCorrectionNoOp):
		fail(w, r, 422, "validation_failed", "the selected events already use the target model", detail("event_ids", "no event would change"))
	case errors.Is(err, store.ErrNotFound):
		fail(w, r, 404, "not_found", "correction batch not found", nil)
	default:
		storageError(w, r, err, "")
	}
}
