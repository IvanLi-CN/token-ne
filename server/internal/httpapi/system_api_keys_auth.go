package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

type systemAPIKeyPrincipal = store.SystemAPIKey

type systemAPIKeyAuthRepository interface {
	SystemAPIKeyByHash(context.Context, []byte) (store.SystemAPIKey, error)
	TouchSystemAPIKey(context.Context, string) error
}

func bearerToken(r *http.Request) (string, bool) {
	h := strings.TrimSpace(r.Header.Get("Authorization"))
	if h == "" {
		return "", false
	}
	parts := strings.Fields(h)
	if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
		return "", true
	}
	return parts[1], true
}

func systemPrincipal(r *http.Request) (store.SystemAPIKey, bool) {
	k, ok := r.Context().Value(systemAPIKeyKey).(store.SystemAPIKey)
	return k, ok
}

func hasScope(scopes []string, want string) bool {
	for _, scope := range scopes {
		if scope == want {
			return true
		}
	}
	return false
}

// access accepts either the administrator session or a scoped System API Key.
// The Bearer token is checked before Cookie parsing so a malformed Authorization
// header cannot silently fall back to an administrator session.
func (a *API) access(scope string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		raw, present := bearerToken(r)
		if !present {
			a.protect(next)(w, r)
			return
		}
		if raw == "" {
			fail(w, r, 401, "unauthorized", "invalid system API key", nil)
			return
		}
		repo, ok := a.repo.(systemAPIKeyAuthRepository)
		if !ok {
			fail(w, r, 503, "storage_unavailable", "system API key storage is unavailable", nil)
			return
		}
		key, e := repo.SystemAPIKeyByHash(r.Context(), auth.KeyHash(raw))
		if errors.Is(e, store.ErrNotFound) {
			fail(w, r, 401, "unauthorized", "invalid or revoked system API key", nil)
			return
		}
		if e != nil {
			storageError(w, r, e, "")
			return
		}
		if !hasScope(key.Scopes, scope) {
			fail(w, r, 403, "forbidden", "system API key lacks required scope", detail("scope", scope))
			return
		}
		admin, e := a.repo.AdminByID(r.Context(), key.AdminID)
		if e != nil {
			storageError(w, r, e, "")
			return
		}
		_ = repo.TouchSystemAPIKey(r.Context(), key.ID)
		ctx := context.WithValue(r.Context(), adminKey, admin)
		ctx = context.WithValue(ctx, systemAPIKeyKey, key)
		next(w, r.WithContext(ctx))
	}
}

func systemAPIKeyPath(r *http.Request) bool {
	if !isWrite(r.Method) {
		return false
	}
	if _, present := bearerToken(r); !present {
		return false
	}
	switch r.URL.Path {
	case "/api/upstreams", "/api/upstreams/models/fetch", "/api/conversation-reports":
		return true
	}
	// HUB Companion archives the upstream behind a HUB LLM Key it just archived.
	// Keep the write surface to that one shape; restore and purge stay admin-only.
	id, ok := strings.CutPrefix(r.URL.Path, "/api/upstreams/")
	if !ok {
		return false
	}
	id, ok = strings.CutSuffix(id, "/archive")
	if !ok {
		return false
	}
	_, err := uuid.Parse(id)
	return err == nil
}

func mergeSystemAudit(r *http.Request, payload json.RawMessage) json.RawMessage {
	key, ok := systemPrincipal(r)
	if !ok {
		return payload
	}
	fields := map[string]any{}
	_ = json.Unmarshal(payload, &fields)
	fields["system_api_key_id"] = key.ID
	fields["system_api_key_name"] = key.Name
	fields["admin_id"] = key.AdminID
	out, _ := json.Marshal(fields)
	return out
}
