package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

func (a *API) listModels(w http.ResponseWriter, r *http.Request) {
	v, e := a.repo.Models(r.Context())
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	for i := range v {
		v[i] = a.modelView(v[i])
	}
	writeJSON(w, 200, map[string]any{"data": v})
}
func (a *API) getModel(w http.ResponseWriter, r *http.Request) {
	var v store.Model
	var e error
	if r.URL.Query().Get("include_archived") == "true" {
		v, e = a.repo.ModelIncludingArchived(r.Context(), r.PathValue("model_id"))
	} else {
		v, e = a.repo.Model(r.Context(), r.PathValue("model_id"))
	}
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	writeJSON(w, 200, a.modelView(v))
}

// modelView strips request-only confirmation fields; the current revision state
// is always part of a model response.
func (a *API) modelView(m store.Model) store.Model {
	if m.Kind == "" {
		m.Kind = "chat"
	}
	m.BillingLocked, m.ConfirmLocked = nil, nil
	return m
}
func (a *API) saveModel(w http.ResponseWriter, r *http.Request) {
	create := r.Method == "POST"
	var m store.Model
	var body map[string]json.RawMessage
	if !decode(w, r, &body) {
		return
	}
	if v, ok := body["kind"]; ok && (string(v) == "null" || string(v) == `""`) {
		fail(w, r, 422, "validation_failed", "invalid model", detail("kind", "must be chat or image"))
		return
	}
	if create {
		for _, k := range []string{"model_id", "enabled", "billing"} {
			if v, ok := body[k]; !ok || string(v) == "null" {
				fail(w, r, 422, "validation_failed", "required field missing", detail(k, "is required"))
				return
			}
		}
	} else {
		var e error
		m, e = a.repo.Model(r.Context(), r.PathValue("model_id"))
		if e != nil {
			storageError(w, r, e, "")
			return
		}
		if _, ok := body["model_id"]; ok {
			fail(w, r, 422, "validation_failed", "model ID is immutable", detail("model_id", "cannot be changed"))
			return
		}
	}
	billingProvided := create
	if _, ok := body["billing"]; ok {
		billingProvided = true
	}
	if !create {
		m.BillingProvided = &billingProvided
	}
	raw, _ := json.Marshal(body)
	if e := json.Unmarshal(raw, &m); e != nil {
		fail(w, r, 400, "malformed_request", "invalid field type", detail("model", "invalid field type"))
		return
	}
	if !create {
		m.ID = r.PathValue("model_id")
	}
	if m.Kind == "" {
		m.Kind = "chat"
	}
	if b, ok := body["billing"]; ok {
		var fields map[string]json.RawMessage
		if json.Unmarshal(b, &fields) != nil || fields == nil {
			fail(w, r, 422, "validation_failed", "billing must be an object", detail("billing", "must be an object"))
			return
		}
		for _, k := range []string{"input_usd_per_mtok", "cached_input_usd_per_mtok", "output_usd_per_mtok"} {
			if _, ok := fields[k]; !ok {
				fail(w, r, 422, "validation_failed", "billing field missing", detail("billing."+k, "is required; use null for unknown"))
				return
			}
		}
	}
	if d := ValidateModel(m); len(d) > 0 {
		fail(w, r, 422, "validation_failed", "invalid model", d)
		return
	}
	action := "model.update"
	status := 200
	if create {
		action = "model.create"
		status = 201
	}
	audi := auditFor(r, action, "model", m.ID)
	audi.Payload, _ = json.Marshal(m)
	v, e := a.repo.SaveModel(r.Context(), m, create, audi)
	if e != nil {
		if errors.Is(e, store.ErrPriceProfileLocked) {
			fail(w, r, 409, "price_profile_locked", "price profile is locked", detail("confirm_locked", "explicit confirmation required"))
			return
		}
		storageError(w, r, e, "")
		return
	}
	writeJSON(w, status, a.modelView(v))
}
func (a *API) deleteModel(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("model_id")
	if _, e := a.repo.ArchiveModel(r.Context(), id, nil, auditFor(r, "model.archive", "model", id)); e != nil {
		storageError(w, r, e, "")
		return
	}
	w.WriteHeader(204)
}

// archiveReason decodes the optional {reason} body shared by the explicit
// archive/restore/purge actions. An absent body is allowed; DELETE carries no
// reason at all.
func archiveReason(w http.ResponseWriter, r *http.Request) (*string, bool) {
	if r.Body == nil || r.ContentLength == 0 {
		return nil, true
	}
	var body struct {
		Reason *string `json:"reason"`
	}
	if !decode(w, r, &body) {
		return nil, false
	}
	if body.Reason == nil {
		return nil, true
	}
	reason := strings.TrimSpace(*body.Reason)
	if reason == "" {
		return nil, true
	}
	return &reason, true
}

func (a *API) archiveModel(w http.ResponseWriter, r *http.Request) {
	reason, ok := archiveReason(w, r)
	if !ok {
		return
	}
	id := r.PathValue("model_id")
	if _, e := a.repo.ArchiveModel(r.Context(), id, reason, auditFor(r, "model.archive", "model", id)); e != nil {
		storageError(w, r, e, "")
		return
	}
	w.WriteHeader(204)
}

func (a *API) restoreModel(w http.ResponseWriter, r *http.Request) {
	reason, ok := archiveReason(w, r)
	if !ok {
		return
	}
	id := r.PathValue("model_id")
	if _, e := a.repo.RestoreModel(r.Context(), id, reason, auditFor(r, "model.restore", "model", id)); e != nil {
		storageError(w, r, e, "")
		return
	}
	w.WriteHeader(204)
}

func (a *API) purgeModel(w http.ResponseWriter, r *http.Request) {
	reason, ok := archiveReason(w, r)
	if !ok {
		return
	}
	id := r.PathValue("model_id")
	if e := a.repo.PurgeModel(r.Context(), id, reason, auditFor(r, "model.purge", "model", id)); e != nil {
		storageError(w, r, e, "")
		return
	}
	w.WriteHeader(204)
}
