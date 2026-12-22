package httpapi

import (
	"context"
	"net/http"
	"strconv"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

var systemAPIKeyScopes = map[string]bool{
	"upstreams:write":     true,
	"upstreams:read":      true,
	"models:fetch":        true,
	"conversations:write": true,
}

type systemAPIKeyRepository interface {
	SystemAPIKeys(context.Context) ([]store.SystemAPIKey, error)
	SaveSystemAPIKey(context.Context, store.SystemAPIKey, bool, store.Audit) (store.SystemAPIKey, error)
	RevokeSystemAPIKey(context.Context, string, store.Audit) error
}

func (a *API) systemKeyStore(w http.ResponseWriter, r *http.Request) systemAPIKeyRepository {
	repo, ok := a.repo.(systemAPIKeyRepository)
	if !ok {
		fail(w, r, 503, "storage_unavailable", "system API key storage is unavailable", nil)
		return nil
	}
	return repo
}

func (a *API) listSystemAPIKeys(w http.ResponseWriter, r *http.Request) {
	repo := a.systemKeyStore(w, r)
	if repo == nil {
		return
	}
	keys, e := repo.SystemAPIKeys(r.Context())
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	for i := range keys {
		keys[i].AdminID = ""
		keys[i].Plaintext = ""
	}
	writeJSON(w, 200, map[string]any{"data": keys})
}

func (a *API) createSystemAPIKey(w http.ResponseWriter, r *http.Request) {
	repo := a.systemKeyStore(w, r)
	if repo == nil {
		return
	}
	var body struct {
		Name   string   `json:"name"`
		Scopes []string `json:"scopes"`
	}
	if !decode(w, r, &body, "name", "scopes") {
		return
	}
	if !validName(body.Name, 128) {
		fail(w, r, 422, "validation_failed", "invalid system API key", detail("name", "must contain 1 to 128 characters"))
		return
	}
	if len(body.Scopes) == 0 {
		fail(w, r, 422, "validation_failed", "invalid system API key", detail("scopes", "must contain at least one scope"))
		return
	}
	seen := map[string]bool{}
	scopes := make([]string, 0, len(body.Scopes))
	for i, scope := range body.Scopes {
		if !systemAPIKeyScopes[scope] {
			fail(w, r, 422, "validation_failed", "invalid system API key", detail("scopes["+strconv.Itoa(i)+"]", "unknown scope"))
			return
		}
		if seen[scope] {
			fail(w, r, 422, "validation_failed", "invalid system API key", detail("scopes["+strconv.Itoa(i)+"]", "must be unique"))
			return
		}
		seen[scope] = true
		scopes = append(scopes, scope)
	}
	plaintext, _, hash, e := auth.NewKey()
	if e != nil {
		fail(w, r, 500, "internal_error", "system API key generation failed", nil)
		return
	}
	key := store.SystemAPIKey{
		ID:        uuid.NewString(),
		AdminID:   currentAdmin(r).ID,
		Name:      body.Name,
		Scopes:    scopes,
		Hash:      hash,
		Plaintext: plaintext,
	}
	audi := auditFor(r, "system_api_key.create", "system_api_key", key.ID)
	summary := key
	summary.Plaintext = ""
	audi.Payload = mutationPayload(map[string]any{"system_api_key": summary})
	saved, e := repo.SaveSystemAPIKey(r.Context(), key, true, audi)
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	writeJSON(w, 201, saved)
}

func (a *API) revokeSystemAPIKey(w http.ResponseWriter, r *http.Request) {
	repo := a.systemKeyStore(w, r)
	if repo == nil {
		return
	}
	if !validUUID(w, r, "key_id") {
		return
	}
	id := r.PathValue("key_id")
	audi := auditFor(r, "system_api_key.revoke", "system_api_key", id)
	audi.Payload = mutationPayload(nil)
	if e := repo.RevokeSystemAPIKey(r.Context(), id, audi); e != nil {
		storageError(w, r, e, "")
		return
	}
	w.WriteHeader(204)
}
