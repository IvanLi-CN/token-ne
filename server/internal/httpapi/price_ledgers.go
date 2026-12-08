package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

// priceLedgerRepository is the shared-ledger surface the price-ledger endpoints
// use. A ledger is archived rather than removed, and its lock covers the global
// scope and every upstream override.
type priceLedgerRepository interface {
	Ledgers(context.Context, bool) ([]store.Ledger, error)
	Ledger(context.Context, string) (store.Ledger, error)
	LedgerScopes(context.Context, string) ([]store.LedgerScopeSummary, error)
	CreateLedger(context.Context, store.CreateLedgerInput, store.Audit) (store.Ledger, error)
	RenameLedger(context.Context, string, string, store.Audit) error
	ArchiveLedger(context.Context, string, string, store.Audit) error
	RestoreLedger(context.Context, string, store.Audit) error
	SetLedgerLock(context.Context, string, bool, store.Audit) error
	SourceMappings(context.Context, string) ([]store.SourceMapping, error)
	SetSourceMapping(context.Context, string, *string, string, string, store.Audit) error
	DeleteSourceMapping(context.Context, string, *string, store.Audit) error
	LedgerTimeline(context.Context, string, *string) (store.PriceTimeline, error)
}

func registerPriceLedgers(m *http.ServeMux, a *API) {
	repo, ok := a.repo.(priceLedgerRepository)
	if !ok {
		registerUnavailable(m, a,
			"GET /api/price-ledgers",
			"POST /api/price-ledgers",
			"GET /api/price-ledgers/{ledger_id}",
			"PATCH /api/price-ledgers/{ledger_id}",
			"DELETE /api/price-ledgers/{ledger_id}",
			"POST /api/price-ledgers/{ledger_id}/archive",
			"POST /api/price-ledgers/{ledger_id}/restore",
			"POST /api/price-ledgers/{ledger_id}/lock",
			"POST /api/price-ledgers/{ledger_id}/unlock",
			"GET /api/price-ledgers/{ledger_id}/timeline",
			"GET /api/price-ledgers/{ledger_id}/source-mapping",
			"PUT /api/price-ledgers/{ledger_id}/source-mapping",
			"DELETE /api/price-ledgers/{ledger_id}/source-mapping")
		return
	}
	p := priceLedgerAPI{api: a, repo: repo}
	m.HandleFunc("GET /api/price-ledgers", a.protect(p.list))
	m.HandleFunc("POST /api/price-ledgers", a.protect(p.create))
	m.HandleFunc("GET /api/price-ledgers/{ledger_id}", a.protect(p.get))
	m.HandleFunc("PATCH /api/price-ledgers/{ledger_id}", a.protect(p.rename))
	m.HandleFunc("DELETE /api/price-ledgers/{ledger_id}", a.protect(p.archive))
	m.HandleFunc("POST /api/price-ledgers/{ledger_id}/archive", a.protect(p.archive))
	m.HandleFunc("POST /api/price-ledgers/{ledger_id}/restore", a.protect(p.restore))
	m.HandleFunc("POST /api/price-ledgers/{ledger_id}/lock", a.protect(p.lock))
	m.HandleFunc("POST /api/price-ledgers/{ledger_id}/unlock", a.protect(p.unlock))
	m.HandleFunc("GET /api/price-ledgers/{ledger_id}/timeline", a.protect(p.getTimeline))
	m.HandleFunc("GET /api/price-ledgers/{ledger_id}/source-mapping", a.protect(p.listMappings))
	m.HandleFunc("PUT /api/price-ledgers/{ledger_id}/source-mapping", a.protect(p.putMapping))
	m.HandleFunc("DELETE /api/price-ledgers/{ledger_id}/source-mapping", a.protect(p.deleteMapping))
}

type priceLedgerAPI struct {
	api  *API
	repo priceLedgerRepository
}

// lockAction names the audit action of a lock toggle.
func lockAction(locked bool) string {
	if locked {
		return "price_ledger.lock"
	}
	return "price_ledger.unlock"
}

func (p priceLedgerAPI) list(w http.ResponseWriter, r *http.Request) {
	v, e := p.repo.Ledgers(r.Context(), r.URL.Query().Get("state") == "all")
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	writeJSON(w, 200, map[string]any{"data": emptySlice(v)})
}

func (p priceLedgerAPI) get(w http.ResponseWriter, r *http.Request) {
	id, ok := p.ledgerID(w, r)
	if !ok {
		return
	}
	v, e := p.repo.Ledger(r.Context(), id)
	if e != nil {
		p.ledgerError(w, r, e)
		return
	}
	scopes, e := p.repo.LedgerScopes(r.Context(), id)
	if e != nil {
		p.ledgerError(w, r, e)
		return
	}
	writeJSON(w, 200, map[string]any{"ledger": v, "scopes": emptySlice(scopes)})
}

type createLedgerInput struct {
	Name        string  `json:"name"`
	BindModelID *string `json:"bind_model_id"`
}

func (p priceLedgerAPI) create(w http.ResponseWriter, r *http.Request) {
	var in createLedgerInput
	if !decode(w, r, &in, "name") {
		return
	}
	if strings.TrimSpace(in.Name) == "" || utf8.RuneCountInString(in.Name) > 256 {
		fail(w, r, 422, "validation_failed", "invalid ledger name", detail("name", "must contain 1 to 256 characters"))
		return
	}
	v, e := p.repo.CreateLedger(r.Context(), store.CreateLedgerInput{Name: in.Name, BindModelID: in.BindModelID}, auditFor(r, "price_ledger.create", "price_ledger", ""))
	if e != nil {
		p.ledgerError(w, r, e)
		return
	}
	writeJSON(w, 201, v)
}

type renameLedgerInput struct {
	Name string `json:"name"`
}

func (p priceLedgerAPI) rename(w http.ResponseWriter, r *http.Request) {
	id, ok := p.ledgerID(w, r)
	if !ok {
		return
	}
	var in renameLedgerInput
	if !decode(w, r, &in, "name") {
		return
	}
	if strings.TrimSpace(in.Name) == "" || utf8.RuneCountInString(in.Name) > 256 {
		fail(w, r, 422, "validation_failed", "invalid ledger name", detail("name", "must contain 1 to 256 characters"))
		return
	}
	if e := p.repo.RenameLedger(r.Context(), id, in.Name, auditFor(r, "price_ledger.rename", "price_ledger", id)); e != nil {
		p.ledgerError(w, r, e)
		return
	}
	v, e := p.repo.Ledger(r.Context(), id)
	if e != nil {
		p.ledgerError(w, r, e)
		return
	}
	writeJSON(w, 200, v)
}

type archiveLedgerInput struct {
	Reason string `json:"reason"`
}

func (p priceLedgerAPI) archive(w http.ResponseWriter, r *http.Request) {
	id, ok := p.ledgerID(w, r)
	if !ok {
		return
	}
	var in archiveLedgerInput
	if r.Body != nil && r.ContentLength != 0 {
		if !decode(w, r, &in) {
			return
		}
	}
	if e := p.repo.ArchiveLedger(r.Context(), id, in.Reason, auditFor(r, "price_ledger.archive", "price_ledger", id)); e != nil {
		p.ledgerError(w, r, e)
		return
	}
	w.WriteHeader(204)
}

func (p priceLedgerAPI) restore(w http.ResponseWriter, r *http.Request) {
	id, ok := p.ledgerID(w, r)
	if !ok {
		return
	}
	if e := p.repo.RestoreLedger(r.Context(), id, auditFor(r, "price_ledger.restore", "price_ledger", id)); e != nil {
		p.ledgerError(w, r, e)
		return
	}
	v, e := p.repo.Ledger(r.Context(), id)
	if e != nil {
		p.ledgerError(w, r, e)
		return
	}
	writeJSON(w, 200, v)
}

func (p priceLedgerAPI) lock(w http.ResponseWriter, r *http.Request) {
	p.setLock(w, r, true)
}

func (p priceLedgerAPI) unlock(w http.ResponseWriter, r *http.Request) {
	p.setLock(w, r, false)
}

func (p priceLedgerAPI) setLock(w http.ResponseWriter, r *http.Request, locked bool) {
	id, ok := p.ledgerID(w, r)
	if !ok {
		return
	}
	if e := p.repo.SetLedgerLock(r.Context(), id, locked, auditFor(r, lockAction(locked), "price_ledger", id)); e != nil {
		p.ledgerError(w, r, e)
		return
	}
	v, e := p.repo.Ledger(r.Context(), id)
	if e != nil {
		p.ledgerError(w, r, e)
		return
	}
	writeJSON(w, 200, v)
}

// getTimeline reads one ledger scope without going through a bound model.
func (p priceLedgerAPI) getTimeline(w http.ResponseWriter, r *http.Request) {
	id, ok := p.ledgerID(w, r)
	if !ok {
		return
	}
	upstreamID, ok := p.scopeUpstream(w, r)
	if !ok {
		return
	}
	v, e := p.repo.LedgerTimeline(r.Context(), id, upstreamID)
	if e != nil {
		p.ledgerError(w, r, e)
		return
	}
	writeJSON(w, 200, v)
}

func (p priceLedgerAPI) listMappings(w http.ResponseWriter, r *http.Request) {
	id, ok := p.ledgerID(w, r)
	if !ok {
		return
	}
	if _, e := p.repo.Ledger(r.Context(), id); e != nil {
		p.ledgerError(w, r, e)
		return
	}
	v, e := p.repo.SourceMappings(r.Context(), id)
	if e != nil {
		p.ledgerError(w, r, e)
		return
	}
	if r.URL.Query().Has("upstream_id") {
		upstreamID, ok := p.scopeUpstream(w, r)
		if !ok {
			return
		}
		scoped := make([]store.SourceMapping, 0, 1)
		for _, m := range v {
			if (m.UpstreamID == nil && upstreamID == nil) || (m.UpstreamID != nil && upstreamID != nil && *m.UpstreamID == *upstreamID) {
				scoped = append(scoped, m)
			}
		}
		v = scoped
	}
	writeJSON(w, 200, map[string]any{"data": emptySlice(v)})
}

type sourceMappingInput struct {
	SourceID      string  `json:"source_id"`
	SourceModelID string  `json:"source_model_id"`
	UpstreamID    *string `json:"upstream_id"`
}

func (p priceLedgerAPI) putMapping(w http.ResponseWriter, r *http.Request) {
	id, ok := p.ledgerID(w, r)
	if !ok {
		return
	}
	if _, e := p.repo.Ledger(r.Context(), id); e != nil {
		p.ledgerError(w, r, e)
		return
	}
	var in sourceMappingInput
	if !decode(w, r, &in, "source_id", "source_model_id") {
		return
	}
	if in.UpstreamID != nil {
		fail(w, r, 400, "malformed_request", "the scope is a query parameter", detail("upstream_id", "pass the scope as ?upstream_id=<uuid>"))
		return
	}
	upstreamID, ok := p.scopeUpstream(w, r)
	if !ok {
		return
	}
	if e := p.repo.SetSourceMapping(r.Context(), id, upstreamID, in.SourceID, in.SourceModelID, auditFor(r, "price_ledger.source_mapping.set", "price_ledger", id)); e != nil {
		p.ledgerError(w, r, e)
		return
	}
	v, e := p.repo.SourceMappings(r.Context(), id)
	if e != nil {
		p.ledgerError(w, r, e)
		return
	}
	writeJSON(w, 200, map[string]any{"data": emptySlice(v)})
}

func (p priceLedgerAPI) deleteMapping(w http.ResponseWriter, r *http.Request) {
	id, ok := p.ledgerID(w, r)
	if !ok {
		return
	}
	if _, e := p.repo.Ledger(r.Context(), id); e != nil {
		p.ledgerError(w, r, e)
		return
	}
	upstreamID, ok := p.scopeUpstream(w, r)
	if !ok {
		return
	}
	if e := p.repo.DeleteSourceMapping(r.Context(), id, upstreamID, auditFor(r, "price_ledger.source_mapping.delete", "price_ledger", id)); e != nil {
		p.ledgerError(w, r, e)
		return
	}
	w.WriteHeader(204)
}

func (p priceLedgerAPI) ledgerID(w http.ResponseWriter, r *http.Request) (string, bool) {
	if !validUUID(w, r, "ledger_id") {
		return "", false
	}
	return r.PathValue("ledger_id"), true
}

// scopeUpstream reads the optional upstream_id query parameter that selects the
// ledger scope the mapping belongs to. An omitted value is the global scope.
func (p priceLedgerAPI) scopeUpstream(w http.ResponseWriter, r *http.Request) (*string, bool) {
	raw := r.URL.Query().Get("upstream_id")
	if raw == "" {
		return nil, true
	}
	if _, e := uuid.Parse(raw); e != nil {
		fail(w, r, 422, "validation_failed", "invalid scope", detail("upstream_id", "must be a uuid"))
		return nil, false
	}
	return &raw, true
}

func (p priceLedgerAPI) ledgerError(w http.ResponseWriter, r *http.Request, e error) {
	switch {
	case errors.Is(e, store.ErrLedgerNameTaken):
		fail(w, r, 409, "ledger_name_taken", "an unarchived ledger already uses that name", detail("name", "already in use"))
	case errors.Is(e, store.ErrLedgerArchived):
		fail(w, r, 409, "price_ledger_archived", "the ledger is archived", nil)
	case errors.Is(e, store.ErrLedgerConflict):
		var blockers *store.LedgerBlockers
		if errors.As(e, &blockers) && len(blockers.Models) > 0 {
			fail(w, r, 409, "price_ledger_blocked", "the ledger still has unarchived bound models", detail("models", strings.Join(blockers.Models, ",")))
			return
		}
		fail(w, r, 409, "price_ledger_blocked", "the ledger still has unarchived bound models", detail("reason", "unbind every unarchived model first"))
	case errors.Is(e, store.ErrInvalidBindingEffective):
		fail(w, r, 422, "invalid_binding_effective_at", "invalid binding effective instant", nil)
	default:
		storageError(w, r, e, "")
	}
}
