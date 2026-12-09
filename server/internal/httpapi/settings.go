package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/authsettings"
	"github.com/IvanLi-CN/token-ne/server/internal/businesstime"
	"github.com/IvanLi-CN/token-ne/server/internal/config"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

type generalSettingsView struct {
	Timezone        string            `json:"timezone"`
	EffectiveSource map[string]string `json:"effective_source"`
}

// businessZone resolves the effective business timezone for this request.
func (a *API) businessZone(ctx context.Context) (businesstime.Projection, error) {
	return businesstime.Resolve(ctx, a.repo, a.cfg.Timezone, a.cfg.TimezoneSet)
}

// businessZoneFailure keeps an unloadable stored zone out of the generic 503
// bucket: storage is reachable, the persisted value is the problem.
func businessZoneFailure(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, businesstime.ErrInvalidStored) {
		fail(w, r, 500, "invalid_business_timezone", "stored business timezone is invalid", detail("timezone", err.Error()))
		return
	}
	businessZoneFailure(w, r, err)
}

func generalSettingsViewFor(projection businesstime.Projection) generalSettingsView {
	return generalSettingsView{
		Timezone:        projection.Name,
		EffectiveSource: map[string]string{"timezone": projection.Origin},
	}
}

func (a *API) getGeneralSettings(w http.ResponseWriter, r *http.Request) {
	projection, err := a.businessZone(r.Context())
	if err != nil {
		businessZoneFailure(w, r, err)
		return
	}
	writeJSON(w, 200, generalSettingsViewFor(projection))
}

func (a *API) updateGeneralSettings(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Timezone *string `json:"timezone"`
	}
	if !decode(w, r, &body, "timezone") {
		return
	}
	if body.Timezone == nil {
		fail(w, r, 422, "validation_failed", "invalid general settings", detail("timezone", "is required"))
		return
	}
	name, err := businesstime.Normalize(*body.Timezone)
	if err != nil {
		fail(w, r, 422, "validation_failed", "invalid general settings", detail("timezone", "must be an IANA timezone region name"))
		return
	}
	audit := auditFor(r, "settings.general.update", "system_settings", "general")
	audit.Payload, _ = json.Marshal(map[string]any{"timezone": name})
	if err := a.repo.SetBusinessTimezone(r.Context(), name, audit); err != nil {
		var field *store.FieldError
		if errors.As(err, &field) {
			fail(w, r, 422, "validation_failed", "invalid general settings", detail(field.Path, field.Reason))
			return
		}
		businessZoneFailure(w, r, err)
		return
	}
	projection, err := a.businessZone(r.Context())
	if err != nil {
		businessZoneFailure(w, r, err)
		return
	}
	writeJSON(w, 200, generalSettingsViewFor(projection))
}

func (a *API) authConfig(w http.ResponseWriter, r *http.Request) {
	settings, e := authsettings.Load(r.Context(), a.repo, a.cfg)
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	configured := settings.OIDCEnabled && settings.IssuerURL != nil && settings.ClientID != nil && settings.ClientSecret != ""
	available := false
	if configured {
		_, e = a.repo.OIDCBindingAny(r.Context())
		available = e == nil
		if e != nil && !errors.Is(e, store.ErrNotFound) {
			storageError(w, r, e, "")
			return
		}
	}
	writeJSON(w, 200, map[string]any{
		"local_login_enabled":  settings.LocalLoginEnabled,
		"oidc_enabled":         settings.OIDCEnabled,
		"oidc_login_available": available,
	})
}

func (a *API) getAuthSettings(w http.ResponseWriter, r *http.Request) {
	settings, e := authsettings.LoadForAdmin(r.Context(), a.repo, a.cfg, currentAdmin(r).ID)
	if e != nil {
		settingsError(w, r, e)
		return
	}
	writeJSON(w, 200, settings)
}

func (a *API) updateAuthSettings(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Revision          int64    `json:"revision"`
		OIDCEnabled       bool     `json:"oidc_enabled"`
		IssuerURL         *string  `json:"issuer_url"`
		ClientID          *string  `json:"client_id"`
		ClientSecret      *string  `json:"client_secret"`
		CurrentPassword   *string  `json:"current_password"`
		Scopes            []string `json:"scopes"`
		LocalLoginEnabled bool     `json:"local_login_enabled"`
		SessionTTLHours   int      `json:"session_ttl_hours"`
	}
	if !decodeWithNullable(w, r, &body, []string{"revision", "oidc_enabled", "issuer_url", "client_id", "scopes", "local_login_enabled", "session_ttl_hours"}, map[string]bool{"issuer_url": true, "client_id": true}) {
		return
	}
	admin := currentAdmin(r)
	passwordOK := false
	if body.CurrentPassword != nil {
		passwordOK = auth.VerifyPassword(admin.PasswordHash, *body.CurrentPassword)
	}
	current, e := authsettings.LoadForAdmin(r.Context(), a.repo, a.cfg, admin.ID)
	if e != nil {
		settingsError(w, r, e)
		return
	}
	input := authsettings.Input{
		OIDCEnabled:       body.OIDCEnabled,
		IssuerURL:         body.IssuerURL,
		ClientID:          body.ClientID,
		ClientSecret:      body.ClientSecret,
		Scopes:            body.Scopes,
		LocalLoginEnabled: body.LocalLoginEnabled,
		SessionTTLHours:   body.SessionTTLHours,
	}
	changes := authsettings.Diff(current, input)
	audit := auditFor(r, "settings.auth.update", "auth_settings", "")
	payload := map[string]any{
		"oidc_enabled":          body.OIDCEnabled,
		"local_login_enabled":   body.LocalLoginEnabled,
		"session_ttl_hours":     body.SessionTTLHours,
		"oidc_enabled_changed":  changes.OIDCEnabled,
		"issuer_url_changed":    changes.IssuerURL,
		"client_id_changed":     changes.ClientID,
		"client_secret_changed": changes.ClientSecret,
		"scopes_changed":        changes.Scopes,
		"local_login_changed":   changes.LocalLoginEnabled,
		"session_ttl_changed":   changes.SessionTTLHours,
		"current_password":      body.CurrentPassword != nil,
	}
	if id, ok := r.Context().Value(requestKey).(string); ok {
		payload["request_id"] = id
	}
	audit.Payload, _ = json.Marshal(payload)
	settings, e := authsettings.Save(r.Context(), a.repo, a.cfg, admin.ID, passwordOK, input, body.Revision, audit)
	if e != nil {
		settingsError(w, r, e)
		return
	}
	writeJSON(w, 200, settings)
}

func (a *API) testAuthSettings(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IssuerURL string  `json:"issuer_url"`
		ClientID  *string `json:"client_id"`
	}
	if !decode(w, r, &body, "issuer_url") {
		return
	}
	type testError struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	type result struct {
		OK        bool            `json:"ok"`
		Discovery *auth.Discovery `json:"discovery,omitempty"`
		Warnings  []string        `json:"warnings,omitempty"`
		Error     *testError      `json:"error,omitempty"`
	}
	issuer := strings.TrimRight(strings.TrimSpace(body.IssuerURL), "/")
	if e := config.ValidateIssuerURL(issuer); e != nil {
		a.auditDiscovery(r, issuer, "failure", e.Error())
		fail(w, r, 422, "validation_failed", "invalid issuer URL", detail("issuer_url", e.Error()))
		return
	}
	discovery, e := a.oidc.Discover(r.Context(), issuer)
	if e != nil {
		a.oidcDiscoveryMetric("failure")
		a.auditDiscovery(r, issuer, "failure", e.Error())
		writeJSON(w, 200, result{OK: false, Error: &testError{Code: "discovery_failed", Message: e.Error()}})
		return
	}
	if discovery.Issuer != issuer {
		a.oidcDiscoveryMetric("issuer_mismatch")
		a.auditDiscovery(r, issuer, "issuer_mismatch", "discovery issuer does not match configured issuer")
		writeJSON(w, 200, result{OK: false, Discovery: &discovery, Error: &testError{Code: "issuer_mismatch", Message: "discovery issuer does not match configured issuer"}})
		return
	}
	var warnings []string
	if len(discovery.CodeChallengeMethodsSupported) > 0 && !contains(discovery.CodeChallengeMethodsSupported, "S256") {
		warnings = append(warnings, "provider does not advertise PKCE S256")
	}
	a.oidcDiscoveryMetric("success")
	a.auditDiscovery(r, issuer, "success", "")
	writeJSON(w, 200, result{OK: true, Discovery: &discovery, Warnings: warnings})
}

func (a *API) auditDiscovery(r *http.Request, issuer, result, reason string) {
	payload := map[string]string{"result": result, "issuer": issuer}
	if reason != "" {
		payload["reason"] = reason
	}
	raw, _ := json.Marshal(payload)
	audit := a.auditSubject(r, currentAdmin(r).Username, "settings.auth.discovery", "", raw)
	if e := a.repo.RecordAudit(r.Context(), audit); e != nil {
		slog.Warn("OIDC discovery audit failed", "error", e)
	}
}

func contains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

func settingsError(w http.ResponseWriter, r *http.Request, e error) {
	var validation *authsettings.ValidationError
	if errors.As(e, &validation) {
		details := make([]Detail, 0, len(validation.Fields))
		for _, field := range validation.Fields {
			details = append(details, Detail{Path: field.Path, Reason: field.Reason})
		}
		fail(w, r, 422, "validation_failed", "invalid authentication settings", details)
		return
	}
	if errors.Is(e, store.ErrConflict) {
		fail(w, r, 409, "conflict", "settings revision does not match", detail("revision", "reload settings and retry"))
		return
	}
	storageError(w, r, e, "")
}

// dataPlaneSettings exposes switches that change core request handling. The
// environment value is the default until an operator stores a choice.
func (a *API) dataPlaneSettings(w http.ResponseWriter, r *http.Request) {
	enabled, e := a.repo.StreamUsageInjection(r.Context())
	if errors.Is(e, store.ErrNotFound) {
		enabled = a.cfg.StreamUsageInjection
	} else if e != nil {
		storageError(w, r, e, "")
		return
	}
	compression, e := a.repo.RequestCompressionDefaults(r.Context())
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	affinity, e := a.repo.AffinityPreferences(r.Context())
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	writeDataPlaneSettings(w, enabled, compression, affinity)
}

func (a *API) saveDataPlaneSettings(w http.ResponseWriter, r *http.Request) {
	var body map[string]json.RawMessage
	if !decode(w, r, &body, "stream_usage_injection") {
		return
	}
	var enabled bool
	if e := json.Unmarshal(body["stream_usage_injection"], &enabled); e != nil {
		fail(w, r, 400, "malformed_request", "invalid field type", detail("stream_usage_injection", "must be a boolean"))
		return
	}
	// The compression fields are optional so a caller may change one switch
	// without restating the others; the stored value is kept otherwise.
	var algorithmPatch, levelPatch *string
	for _, field := range []struct {
		name   string
		valid  func(string) bool
		reason string
	}{
		{"default_request_compression_algorithm", store.ValidRequestCompressionAlgorithm, "must be follow, identity, gzip, deflate or zstd"},
		{"default_request_compression_level", store.ValidRequestCompressionLevel, "must be fast, balanced or best"},
	} {
		raw, ok := body[field.name]
		if !ok {
			continue
		}
		if string(raw) == "null" {
			fail(w, r, 422, "validation_failed", "field cannot be null", detail(field.name, "cannot be null"))
			return
		}
		var value string
		if e := json.Unmarshal(raw, &value); e != nil {
			fail(w, r, 400, "malformed_request", "invalid field type", detail(field.name, "must be a string"))
			return
		}
		if !field.valid(value) {
			fail(w, r, 422, "validation_failed", "invalid compression setting", detail(field.name, field.reason))
			return
		}
		switch field.name {
		case "default_request_compression_algorithm":
			algorithmPatch = &value
		case "default_request_compression_level":
			levelPatch = &value
		}
	}
	// Affinity thresholds are optional too; nil keeps the stored value.
	var affinityLastResort, affinityStandard *int64
	for _, field := range []struct {
		name   string
		target **int64
	}{
		{"affinity_last_resort_max_context_tokens", &affinityLastResort},
		{"affinity_standard_max_context_tokens", &affinityStandard},
	} {
		raw, ok := body[field.name]
		if !ok {
			continue
		}
		if string(raw) == "null" {
			fail(w, r, 422, "validation_failed", "field cannot be null", detail(field.name, "cannot be null"))
			return
		}
		var value int64
		if e := json.Unmarshal(raw, &value); e != nil {
			fail(w, r, 400, "malformed_request", "invalid field type", detail(field.name, "must be an integer"))
			return
		}
		if !store.ValidAffinityContextTokens(value) {
			fail(w, r, 422, "validation_failed", "invalid affinity threshold", detail(field.name, "must be between 10000 and 10000000 tokens"))
			return
		}
		*field.target = &value
	}
	compression := store.DefaultRequestCompressionDefaults()
	if algorithmPatch == nil || levelPatch == nil {
		current, e := a.repo.RequestCompressionDefaults(r.Context())
		if e != nil {
			storageError(w, r, e, "")
			return
		}
		compression = current
	}
	if algorithmPatch != nil {
		compression.Algorithm = *algorithmPatch
	}
	if levelPatch != nil {
		compression.Level = *levelPatch
	}
	affinity, e := a.repo.AffinityPreferences(r.Context())
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	if affinityLastResort != nil {
		affinity.LastResortMaxContextTokens = *affinityLastResort
	}
	if affinityStandard != nil {
		affinity.StandardMaxContextTokens = *affinityStandard
	}
	payload := map[string]any{"stream_usage_injection": enabled}
	if algorithmPatch != nil {
		payload["default_request_compression_algorithm"] = *algorithmPatch
	}
	if levelPatch != nil {
		payload["default_request_compression_level"] = *levelPatch
	}
	if affinityLastResort != nil {
		payload["affinity_last_resort_max_context_tokens"] = *affinityLastResort
	}
	if affinityStandard != nil {
		payload["affinity_standard_max_context_tokens"] = *affinityStandard
	}
	encoded, _ := json.Marshal(payload)
	audit := auditFor(r, "settings.data_plane.update", "settings", "data_plane")
	audit.Payload = encoded
	if e := a.repo.SetDataPlaneSettings(r.Context(), enabled, algorithmPatch, levelPatch, affinityLastResort, affinityStandard, audit); e != nil {
		var field *store.FieldError
		if errors.As(e, &field) {
			writeFieldFailure(w, r, e)
			return
		}
		storageError(w, r, e, "")
		return
	}
	writeDataPlaneSettings(w, enabled, compression, affinity)
}

func writeDataPlaneSettings(w http.ResponseWriter, enabled bool, compression store.RequestCompressionDefaults, affinity store.AffinityPreferences) {
	writeJSON(w, 200, map[string]any{
		"stream_usage_injection":                  enabled,
		"default_request_compression_algorithm":   compression.Algorithm,
		"default_request_compression_level":       compression.Level,
		"affinity_last_resort_max_context_tokens": affinity.LastResortMaxContextTokens,
		"affinity_standard_max_context_tokens":    affinity.StandardMaxContextTokens,
	})
}
