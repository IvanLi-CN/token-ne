package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/IvanLi-CN/token-ne/server/internal/features"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

type featureView struct {
	Key            string `json:"key"`
	Name           string `json:"name"`
	Description    string `json:"description"`
	Enabled        bool   `json:"enabled"`
	Source         string `json:"source"`
	Revision       int64  `json:"revision"`
	DefaultEnabled bool   `json:"default_enabled"`
	LocalSurface   string `json:"local_surface,omitempty"`
}

func registerFeatures(m *http.ServeMux, a *API) {
	m.HandleFunc("GET /api/features", a.protect(a.listFeatures))
	m.HandleFunc("PUT /api/features/{key}", a.protect(a.saveFeature))
}

// listFeatures merges the compiled registry with stored overrides. A missing
// row is the compiled default, not an error.
func (a *API) listFeatures(w http.ResponseWriter, r *http.Request) {
	states, err := a.repo.FeatureStates(r.Context())
	if err != nil {
		storageError(w, r, err, "")
		return
	}
	definitions := features.All()
	out := make([]featureView, 0, len(definitions))
	for _, definition := range definitions {
		out = append(out, featureViewFor(definition, states[definition.Key]))
	}
	writeJSON(w, 200, map[string]any{"data": out})
}

func (a *API) saveFeature(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	definition, ok := features.Lookup(key)
	if !ok {
		fail(w, r, 404, "feature_unknown", "feature is not registered", detail("key", "unknown feature key"))
		return
	}
	var body struct {
		Enabled          *bool  `json:"enabled"`
		ExpectedRevision *int64 `json:"expected_revision"`
	}
	if !decode(w, r, &body, "enabled", "expected_revision") {
		return
	}
	if body.Enabled == nil || body.ExpectedRevision == nil || *body.ExpectedRevision < 0 {
		fail(w, r, 422, "validation_failed", "invalid feature update", detail("expected_revision", "must be zero or greater"))
		return
	}
	audit := auditFor(r, "settings.feature.update", "feature", key)
	audit.Payload, _ = json.Marshal(map[string]any{
		"enabled":           *body.Enabled,
		"expected_revision": *body.ExpectedRevision,
	})
	state, err := a.repo.SetFeatureState(r.Context(), key, *body.Enabled, *body.ExpectedRevision, currentAdmin(r).ID, audit)
	if errors.Is(err, store.ErrConflict) {
		fail(w, r, 409, "conflict", "feature revision does not match", detail("expected_revision", "reload features and retry"))
		return
	}
	if err != nil {
		storageError(w, r, err, "")
		return
	}
	writeJSON(w, 200, featureViewFor(definition, state))
}

func featureViewFor(definition features.Definition, state store.FeatureState) featureView {
	view := featureView{
		Key:            definition.Key,
		Name:           definition.Name,
		Description:    definition.Description,
		Enabled:        definition.DefaultEnabled,
		Source:         "default",
		Revision:       0,
		DefaultEnabled: definition.DefaultEnabled,
		LocalSurface:   definition.LocalSurface,
	}
	if state.Key == "" {
		return view
	}
	view.Enabled = state.Enabled
	view.Source = "database"
	view.Revision = state.Revision
	return view
}

// featureEnabled resolves one feature without treating an absent stored row as
// an error. The price-sync gate uses this on every request.
func (a *API) featureEnabled(ctx context.Context, key string) (bool, error) {
	definition, ok := features.Lookup(key)
	if !ok {
		return false, errors.New("feature is not registered")
	}
	states, err := a.repo.FeatureStates(ctx)
	if err != nil {
		return false, err
	}
	if state, ok := states[key]; ok {
		return state.Enabled, nil
	}
	return definition.DefaultEnabled, nil
}

// requireFeature refuses a handler while the feature is disabled. It is a
// product gate, not a security boundary: authentication still runs first.
func (a *API) requireFeature(key string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		enabled, err := a.featureEnabled(r.Context(), key)
		if err != nil {
			storageError(w, r, err, "")
			return
		}
		if !enabled {
			fail(w, r, 403, "feature_disabled", "feature is disabled", detail("feature", key))
			return
		}
		next(w, r)
	}
}
