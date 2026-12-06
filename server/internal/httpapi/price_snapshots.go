package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sync"

	"github.com/IvanLi-CN/token-ne/server/internal/features"
	"github.com/IvanLi-CN/token-ne/server/internal/pricesnapshot"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

// PriceSnapshotRefresher performs one remote snapshot refresh. It is wired by
// the process entry point so the HTTP layer does not own an HTTP client.
type PriceSnapshotRefresher func(context.Context, string) (pricesnapshot.FetchResult, error)

var (
	snapshotRefresherMu sync.RWMutex
	snapshotRefresher   PriceSnapshotRefresher
)

// SetPriceSnapshotRefresher wires the process snapshot service. Tests may leave
// it nil; the refresh endpoint then reports that the service is unavailable.
func SetPriceSnapshotRefresher(refresher PriceSnapshotRefresher) {
	snapshotRefresherMu.Lock()
	defer snapshotRefresherMu.Unlock()
	snapshotRefresher = refresher
}

func currentPriceSnapshotRefresher() PriceSnapshotRefresher {
	snapshotRefresherMu.RLock()
	defer snapshotRefresherMu.RUnlock()
	return snapshotRefresher
}

type priceSnapshotRepository interface {
	PriceSnapshotState(context.Context, string) (store.PriceSnapshotState, error)
	PriceSnapshotUpdates(context.Context, string) (store.PriceSyncRun, error)
	ApplyPriceSnapshot(context.Context, string, store.PriceSyncApplyInput, store.Audit) (store.PriceSyncRun, error)
	DismissPriceSnapshot(context.Context, string, store.Audit) error
	FeatureStates(context.Context) (map[string]store.FeatureState, error)
}

type priceSnapshotAPI struct {
	repo priceSnapshotRepository
}

func registerPriceSnapshots(m *http.ServeMux, a *API) {
	repo, ok := a.repo.(priceSnapshotRepository)
	if !ok {
		registerUnavailable(m, a,
			"GET /api/price-snapshots",
			"POST /api/price-snapshots/refresh",
			"GET /api/price-snapshots/{snapshot_id}/updates",
			"POST /api/price-snapshots/{snapshot_id}/apply",
			"POST /api/price-snapshots/{snapshot_id}/dismiss")
		return
	}
	p := priceSnapshotAPI{repo: repo}
	m.HandleFunc("GET /api/price-snapshots", a.protect(a.requireFeature(features.PriceSync, p.state)))
	m.HandleFunc("POST /api/price-snapshots/refresh", a.protect(a.requireFeature(features.PriceSync, p.refresh)))
	m.HandleFunc("GET /api/price-snapshots/{snapshot_id}/updates", a.protect(a.requireFeature(features.PriceSync, p.updates)))
	m.HandleFunc("POST /api/price-snapshots/{snapshot_id}/apply", a.protect(a.requireFeature(features.PriceSync, p.apply)))
	m.HandleFunc("POST /api/price-snapshots/{snapshot_id}/dismiss", a.protect(a.requireFeature(features.PriceSync, p.dismiss)))
}

func (p priceSnapshotAPI) state(w http.ResponseWriter, r *http.Request) {
	state, err := p.repo.PriceSnapshotState(r.Context(), store.PriceSnapshotSourceID)
	if err != nil {
		storageError(w, r, err, "")
		return
	}
	if state.Reminder {
		states, err := p.repo.FeatureStates(r.Context())
		if err != nil {
			storageError(w, r, err, "")
			return
		}
		if !featureEnabled(states, features.PriceAutoRefresh) {
			state.Reminder = false
		}
	}
	if state.Snapshot != nil {
		state.Snapshot.Rows = nil
	}
	writeJSON(w, 200, state)
}

func featureEnabled(states map[string]store.FeatureState, key string) bool {
	definition, ok := features.Lookup(key)
	if !ok || definition.Control.Type != features.Toggle {
		return false
	}
	raw := states[key].Value
	if len(raw) == 0 {
		raw, _ = features.DefaultRaw(definition)
	}
	enabled, err := features.DecodeBool(definition, raw)
	return err == nil && enabled
}

func (p priceSnapshotAPI) refresh(w http.ResponseWriter, r *http.Request) {
	refresher := currentPriceSnapshotRefresher()
	if refresher == nil {
		fail(w, r, 503, "price_snapshot_unavailable", "price snapshot refresher is not configured", nil)
		return
	}
	result, err := refresher(r.Context(), "manual")
	if err != nil {
		if errors.Is(err, pricesnapshot.ErrFetch) {
			message := "remote price source is unavailable"
			var fetchErr *pricesnapshot.Error
			if errors.As(err, &fetchErr) && fetchErr.Message != "" {
				message = fetchErr.Message
			}
			fail(w, r, 502, "price_snapshot_refresh_failed", message, nil)
			return
		}
		storageError(w, r, err, "")
		return
	}
	if result.State.Snapshot != nil {
		result.State.Snapshot.Rows = nil
	}
	// A manual refresh opens the confirmation drawer directly instead of raising
	// a new passive reminder. An already-pending snapshot keeps its reminder so
	// its candidates stay reachable when the remote content did not change.
	if result.Changed {
		result.State.Reminder = false
	}
	writeJSON(w, 200, struct {
		store.PriceSnapshotState
		Changed bool `json:"changed"`
	}{PriceSnapshotState: result.State, Changed: result.Changed})
}

func (p priceSnapshotAPI) updates(w http.ResponseWriter, r *http.Request) {
	if !validUUID(w, r, "snapshot_id") {
		return
	}
	run, err := p.repo.PriceSnapshotUpdates(r.Context(), r.PathValue("snapshot_id"))
	if errors.Is(err, store.ErrQuoteNotApplicable) {
		fail(w, r, 422, "quote_not_applicable", "snapshot has no pending price updates", nil)
		return
	}
	if err != nil {
		storageError(w, r, err, "")
		return
	}
	writeJSON(w, 200, run)
}

func (p priceSnapshotAPI) apply(w http.ResponseWriter, r *http.Request) {
	if !validUUID(w, r, "snapshot_id") {
		return
	}
	var body struct {
		QuoteIDs         []string `json:"quote_ids"`
		ReviewedQuoteIDs []string `json:"reviewed_quote_ids"`
		ForceLocked      *bool    `json:"force_locked"`
	}
	if !decode(w, r, &body, "quote_ids") {
		return
	}
	if d := validateApplySelection(body.QuoteIDs, body.ReviewedQuoteIDs); len(d) > 0 {
		fail(w, r, 422, "validation_failed", "invalid price apply selection", d)
		return
	}
	in := store.PriceSyncApplyInput{
		QuoteIDs: body.QuoteIDs, ReviewedQuoteIDs: body.ReviewedQuoteIDs,
		ForceLocked: body.ForceLocked != nil && *body.ForceLocked,
	}
	snapshotID := r.PathValue("snapshot_id")
	audit := auditFor(r, "price.snapshot.apply", "price_snapshot", snapshotID)
	audit.Payload, _ = json.Marshal(map[string]any{
		"quote_ids": in.QuoteIDs, "reviewed_quote_ids": in.ReviewedQuoteIDs, "force_locked": in.ForceLocked,
	})
	run, err := p.repo.ApplyPriceSnapshot(r.Context(), snapshotID, in, audit)
	if err != nil {
		priceRunError(w, r, err)
		return
	}
	writeJSON(w, 200, run)
}

func (p priceSnapshotAPI) dismiss(w http.ResponseWriter, r *http.Request) {
	if !validUUID(w, r, "snapshot_id") {
		return
	}
	snapshotID := r.PathValue("snapshot_id")
	if err := p.repo.DismissPriceSnapshot(r.Context(), snapshotID, auditFor(r, "price.snapshot.dismiss", "price_snapshot", snapshotID)); err != nil {
		storageError(w, r, err, "")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
