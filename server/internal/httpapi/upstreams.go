package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/IvanLi-CN/token-ne/server/internal/upstreampolicy"
	"github.com/IvanLi-CN/token-ne/server/internal/upstreamproviders"
	"github.com/google/uuid"
)

func (a *API) listUpstreams(w http.ResponseWriter, r *http.Request) {
	source := r.URL.Query().Get("source")
	if source != "" && source != "manual" && source != "hub_companion" && source != "system_api_key" {
		fail(w, r, 422, "validation_failed", "invalid source filter", detail("source", "must be manual, hub_companion or system_api_key"))
		return
	}
	state := r.URL.Query().Get("state")
	if state == "" {
		state = store.UpstreamStateActive
	}
	switch state {
	case store.UpstreamStateActive:
	case store.UpstreamStateArchived, store.UpstreamStateAll:
		// Both the recycle-bin list and the full list expose archived rows, so
		// they stay administrator-only; a scoped System API Key keeps the live
		// default.
		if _, ok := systemPrincipal(r); ok {
			fail(w, r, 403, "forbidden", "archived upstreams require an administrator session", nil)
			return
		}
	default:
		fail(w, r, 422, "validation_failed", "invalid state filter", detail("state", "must be active, archived or all"))
		return
	}
	if state == store.UpstreamStateArchived {
		trash, e := a.repo.ArchivedUpstreams(r.Context())
		if e != nil {
			storageError(w, r, e, "")
			return
		}
		if source != "" {
			filtered := trash[:0]
			for _, u := range trash {
				if u.Source.Type == source {
					filtered = append(filtered, u)
				}
			}
			trash = filtered
		}
		views, e := a.decorateUpstreamTrash(r.Context(), trash)
		if e != nil {
			writeUpstreamError(w, r, e)
			return
		}
		writeJSON(w, 200, map[string]any{"data": views})
		return
	}
	v, e := a.repo.UpstreamsByState(r.Context(), state)
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	if source != "" {
		filtered := v[:0]
		for _, u := range v {
			if u.Source.Type == source {
				filtered = append(filtered, u)
			}
		}
		v = filtered
	}
	views, e := a.decorateUpstreams(r.Context(), v)
	if e != nil {
		writeUpstreamError(w, r, e)
		return
	}
	writeJSON(w, 200, map[string]any{"data": views})
}

func (a *API) listUpstreamNames(w http.ResponseWriter, r *http.Request) {
	const maxIDs = 100
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		fail(w, r, 422, "validation_failed", "invalid query string", detail("id", "must use valid URL query encoding"))
		return
	}
	values := query["id"]
	if len(values) == 0 || len(values) > maxIDs {
		fail(w, r, 422, "validation_failed", "invalid upstream ID count", detail("id", "must contain 1 to 100 IDs"))
		return
	}
	ids := make([]string, 0, len(values))
	seen := make(map[string]struct{}, len(values))
	for _, value := range values {
		id, err := uuid.Parse(value)
		if err != nil || id.String() != value {
			fail(w, r, 422, "validation_failed", "invalid upstream ID", detail("id", "must be a canonical UUID"))
			return
		}
		if _, ok := seen[value]; !ok {
			ids = append(ids, value)
			seen[value] = struct{}{}
		}
	}
	names, err := a.repo.UpstreamNames(r.Context(), ids)
	if err != nil {
		storageError(w, r, err, "")
		return
	}
	writeJSON(w, 200, map[string]any{"data": names})
}

func (a *API) getUpstream(w http.ResponseWriter, r *http.Request) {
	if !validUUID(w, r, "upstream_id") {
		return
	}
	var v store.Upstream
	var e error
	if r.URL.Query().Get("include_archived") == "true" {
		v, e = a.repo.UpstreamIncludingArchived(r.Context(), r.PathValue("upstream_id"))
	} else {
		v, e = a.repo.Upstream(r.Context(), r.PathValue("upstream_id"))
	}
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	view, e := a.decorateUpstream(r.Context(), v)
	if e != nil {
		writeUpstreamError(w, r, e)
		return
	}
	writeJSON(w, 200, view)
}
func normalizeProviderPreset(preset *string) *string {
	if preset == nil {
		return nil
	}
	trimmed := strings.TrimSpace(*preset)
	if trimmed == "" {
		return nil
	}
	return &trimmed
}

func (a *API) requireUpstreamCapabilities(w http.ResponseWriter, r *http.Request, u store.Upstream) bool {
	for _, feature := range store.CompatibilityFeatures(u.Compatibility) {
		if !a.requireCoreFeature(w, r, feature, "compatibility") {
			return false
		}
	}
	// A non-null wire protocol is only meaningful to a core that knows the
	// converter. Reject the save while any serving core lacks the capability so a
	// legacy core can never publish or serve the upstream with the wrong shape.
	if u.WireProtocol != nil && !a.requireCoreFeature(w, r, store.FeatureProtocolConversion, "wire_protocol") {
		return false
	}
	// A budget above 1 only means anything to a core that retries image endpoints
	// on uncharged failures. Reject the write while any serving core lacks the
	// capability so the administrator cannot believe retries are on while the
	// fleet ignores the budget.
	if u.ImageMaxAttempts > 1 && !a.requireCoreFeature(w, r, store.FeatureImageAttemptBudget, "image_max_attempts") {
		return false
	}
	return true
}

// applyMultiBindingPolicy tells the store whether the serving fleet can consume
// repeated upstream models. The store re-checks the final shape under its lock.
func (a *API) applyMultiBindingPolicy(w http.ResponseWriter, r *http.Request, u *store.Upstream) bool {
	if !store.HasRepeatedUpstreamModel(u.Models) {
		return true
	}
	available, e := a.coreFeatureAvailable(r.Context(), store.FeatureUpstreamMultiBinding)
	if errors.Is(e, errCoreFeatureRepository) {
		fail(w, r, 500, "storage_unavailable", "storage operation unavailable", nil)
		return false
	}
	if e != nil {
		storageError(w, r, e, "")
		return false
	}
	u.RejectRepeatedUpstreamModel = !available
	return true
}

func (a *API) validateUpstreamBaseURL(w http.ResponseWriter, r *http.Request, u *store.Upstream, allowInsecure bool) bool {
	u.BaseURL = normalizeUpstreamBaseURL(u.BaseURL)
	if allowInsecure {
		return true
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	err := validatePublicHost(ctx, u.BaseURL, net.DefaultResolver.LookupIPAddr)
	cancel()
	if err != nil {
		fail(w, r, 422, "validation_failed", "invalid upstream address", detail("base_url", err.Error()))
		return false
	}
	return true
}

func (a *API) requireKnownProviderPreset(w http.ResponseWriter, r *http.Request, u store.Upstream, old store.Upstream, create bool) bool {
	if u.ProviderPreset == nil {
		return true
	}
	_, known := upstreamproviders.Find(*u.ProviderPreset)
	unchanged := !create && old.ProviderPreset != nil && *old.ProviderPreset == *u.ProviderPreset
	if !known && !unchanged {
		fail(w, r, 422, "validation_failed", "unknown upstream provider preset", detail("provider_preset", "must name a catalog preset"))
		return false
	}
	return true
}

func (a *API) applyUpstreamAPIKey(w http.ResponseWriter, r *http.Request, apiKey *string, u *store.Upstream) bool {
	if apiKey == nil || *apiKey == "" {
		return true
	}
	if len(*apiKey) > 16384 || strings.ContainsFunc(*apiKey, unicode.IsControl) {
		fail(w, r, 422, "validation_failed", "invalid API key", detail("api_key", "invalid length or control characters"))
		return false
	}
	ciphertext, nonce, err := auth.Encrypt(a.cfg.MasterKey, *apiKey)
	if err != nil {
		fail(w, r, 500, "internal_error", "key encryption failed", nil)
		return false
	}
	u.Ciphertext, u.Nonce, u.Hint = ciphertext, nonce, auth.Hint(*apiKey)
	return true
}

// validPoolWireFields 拒绝旧单值绑定与显式 null：旧字段被静默忽略会清空已有池
// 并把上游变成直连；策略的 null 会解码成零值，悄悄回退成 sticky。
func validPoolWireFields(w http.ResponseWriter, r *http.Request, obj map[string]json.RawMessage) bool {
	if _, present := obj["egress_proxy_id"]; present {
		fail(w, r, 422, "validation_failed", "egress_proxy_id is no longer accepted", detail("egress_proxy_ids", "send egress_proxy_ids instead"))
		return false
	}
	for _, field := range []struct{ name, reason string }{
		{"egress_proxy_ids", "cannot be null; send an empty array for direct egress"},
		{"egress_selection", "cannot be null; omit it or send sticky/lru/load_balance"},
	} {
		if value, present := obj[field.name]; present && string(value) == "null" {
			fail(w, r, 422, "validation_failed", "field cannot be null", detail(field.name, field.reason))
			return false
		}
	}
	return true
}

func needsUpstreamPort(create bool, u store.Upstream, old store.Upstream) bool {
	if create {
		return len(u.EgressProxyIDs) > 0
	}
	// Only a member the old pool did not have needs a port; members that stay
	// keep the one they already hold.
	held := make(map[string]bool, len(old.EgressProxyIDs))
	for _, id := range old.EgressProxyIDs {
		held[id] = true
	}
	for _, id := range u.EgressProxyIDs {
		if !held[id] {
			return true
		}
	}
	return false
}

func upstreamAuditPayload(u store.Upstream) json.RawMessage {
	payload, _ := json.Marshal(u)
	if u.ProviderPreset == nil {
		return payload
	}
	var object map[string]json.RawMessage
	if json.Unmarshal(payload, &object) != nil {
		return payload
	}
	version, _ := json.Marshal(upstreamproviders.CatalogVersion)
	object["provider_catalog_version"] = version
	encoded, _ := json.Marshal(object)
	return encoded
}

// normalizeEgressPool validates the pool shape of a write and applies the
// contract defaults: an absent pool is the empty array, an absent policy is
// sticky. It writes the 422 itself and reports whether the request may go on.
func normalizeEgressPool(w http.ResponseWriter, r *http.Request, u *store.Upstream) bool {
	if u.EgressProxyIDs == nil {
		u.EgressProxyIDs = []string{}
	}
	seen := make(map[string]bool, len(u.EgressProxyIDs))
	for _, id := range u.EgressProxyIDs {
		if _, e := uuid.Parse(id); e != nil {
			fail(w, r, 422, "validation_failed", "invalid egress proxy reference", detail("egress_proxy_ids", "must be UUIDs"))
			return false
		}
		if seen[id] {
			fail(w, r, 422, "validation_failed", "duplicate egress proxy member", detail("egress_proxy_ids", "must not repeat a member"))
			return false
		}
		seen[id] = true
	}
	switch u.EgressSelection {
	case "", "sticky", "lru", "load_balance":
	default:
		fail(w, r, 422, "validation_failed", "invalid egress selection", detail("egress_selection", "must be sticky, lru or load_balance"))
		return false
	}
	// 省略即默认：写库与响应都落在同一个显式值上，而不是空串。
	if u.EgressSelection == "" {
		u.EgressSelection = "sticky"
	}
	return true
}

func (a *API) saveUpstream(w http.ResponseWriter, r *http.Request) {
	create := r.Method == "POST"
	var body struct {
		store.Upstream
		APIKey               *string `json:"api_key"`
		CapabilitiesRevision *int64  `json:"capabilities_revision"`
	}
	body.Connect = 10000
	body.FirstByte = 90000
	body.Idle = 300000
	// A create that omits the image attempt budget takes 1; an update must name
	// it explicitly, so the default only covers the create path.
	body.ImageMaxAttempts = 1
	required := []string{"name", "kind", "base_url", "auth_style", "models"}
	if create {
		required = append(required, "api_key")
	} else if !validUUID(w, r, "upstream_id") {
		return
	} else {
		required = append(required, "capabilities_revision", "image_max_attempts")
	}
	obj, raw, ok := readObject(w, r)
	if !ok {
		return
	}
	if !validPoolWireFields(w, r, obj) {
		return
	}
	// JSON null decodes into an int as a no-op, which would leave the pre-seeded
	// default in place instead of failing, so it is rejected explicitly.
	if value, present := obj["image_max_attempts"]; present && string(value) == "null" {
		fail(w, r, 422, "validation_failed", "field cannot be null", detail("image_max_attempts", "cannot be null"))
		return
	}
	if !decodeObject(w, r, obj, raw, &body, required, nil) {
		return
	}
	if !requireBindingTierFields(w, r, obj) {
		return
	}
	if !validTierInput(w, r, obj, body.Tier) {
		return
	}
	if !create && (body.CapabilitiesRevision == nil || *body.CapabilitiesRevision < 1) {
		fail(w, r, 422, "validation_failed", "capabilities revision is invalid", detail("capabilities_revision", "must be at least 1"))
		return
	}
	u := body.Upstream
	u.Tier, u.Enabled = store.NormalizeTier(u.Tier, u.Enabled)
	u.Compatibility = store.NormalizeCompatibility(u.Compatibility)
	u.ProviderPreset = normalizeProviderPreset(u.ProviderPreset)
	if create {
		source, d := deriveUpstreamSource(r, body.Source)
		if len(d) > 0 {
			fail(w, r, 422, "validation_failed", "invalid upstream source", d)
			return
		}
		u.Source = source
	}
	if u.Models == nil {
		fail(w, r, 422, "validation_failed", "models must be an array", detail("models", "must be an array"))
		return
	}
	if !normalizeEgressPool(w, r, &u) {
		return
	}
	policy, policyErr := a.upstreamEgress(r.Context())
	if policyErr != nil {
		storageError(w, r, policyErr, "")
		return
	}
	if d := ValidateUpstream(u, policy.AllowInsecure); len(d) > 0 {
		fail(w, r, 422, "validation_failed", "invalid upstream", d)
		return
	}
	if !a.applyMultiBindingPolicy(w, r, &u) {
		return
	}
	if !a.requireUpstreamCapabilities(w, r, u) {
		return
	}
	if !a.validateUpstreamBaseURL(w, r, &u, policy.AllowInsecure) {
		return
	}
	var oldUpstream store.Upstream
	if create {
		u.ID = uuid.NewString()
		if body.APIKey == nil || *body.APIKey == "" {
			fail(w, r, 422, "validation_failed", "API key required", detail("api_key", "is required"))
			return
		}
	} else {
		u.ID = r.PathValue("upstream_id")
		old, e := a.repo.Upstream(r.Context(), u.ID)
		oldUpstream = old
		if e != nil {
			storageError(w, r, e, "")
			return
		}
		u.Ciphertext = oldUpstream.Ciphertext
		u.Nonce = oldUpstream.Nonce
		u.Hint = oldUpstream.Hint
		u.Source = old.Source
	}
	if !a.requireKnownProviderPreset(w, r, u, oldUpstream, create) {
		return
	}
	if !a.applyUpstreamAPIKey(w, r, body.APIKey, &u) {
		return
	}
	u.Masked = auth.Mask(u.Hint)
	u.LastFour = u.Hint
	action := "upstream.update"
	status := 200
	if create {
		action = "upstream.create"
		status = 201
	}
	audi := auditFor(r, action, "upstream", u.ID)
	auditUpstream := u
	auditUpstream.Compatibility = store.CompatibilityAuditChange(oldUpstream.Compatibility, u.Compatibility)
	audi.Payload = upstreamAuditPayload(auditUpstream)
	audi.Payload = mergeSystemAudit(r, audi.Payload)
	needsPort := needsUpstreamPort(create, u, oldUpstream)
	if !create {
		saver, ok := a.repo.(upstreamRevisionRepository)
		if !ok {
			fail(w, r, 500, "storage_unavailable", "storage operation unavailable", nil)
			return
		}
		var v store.Upstream
		var revision int64
		var e error
		if needsPort {
			if bound, ok := a.repo.(interface {
				SaveUpstreamPhaseTwoWithPort(context.Context, store.Upstream, int64, store.PortRange, store.Audit, bool) (store.Upstream, int64, error)
			}); ok {
				v, revision, e = bound.SaveUpstreamPhaseTwoWithPort(r.Context(), u, *body.CapabilitiesRevision, a.egressPorts(), audi, a.cfg.AllowPrivateUpstreams)
			} else {
				fail(w, r, 500, "storage_unavailable", "atomic upstream binding is unavailable", nil)
				return
			}
		} else {
			v, revision, e = saver.SaveUpstreamPhaseTwo(r.Context(), u, *body.CapabilitiesRevision, audi, a.cfg.AllowPrivateUpstreams)
		}
		if e != nil {
			if errors.Is(e, store.ErrUpstreamMultiBindingUnavailable) {
				failMultiBinding(w, r, "models")
				return
			}
			if a.writePortAllocationError(w, r, e, "egress_proxy_ids") {
				return
			}
			if writeUpstreamEgressConflict(w, r, e) {
				return
			}
			var field *store.FieldError
			if errors.As(e, &field) {
				writeFieldFailure(w, r, e)
				return
			}
			if errors.Is(e, store.ErrUpstreamNameTaken) {
				// A distinct code lets HUB Companion advance its `_<n>` sequence instead of
				// mistaking this for the hub_key_id conflict or another 422.
				fail(w, r, 422, "upstream_name_taken", "upstream name is already in use", detail("name", "must be unique"))
				return
			}
			catalogError(w, r, e)
			return
		}
		writeJSON(w, status, upstreamView{Upstream: v, CapabilitiesRevision: &revision})
		return
	}
	var v store.Upstream
	var e error
	if needsPort {
		if bound, ok := a.repo.(interface {
			SaveUpstreamWithPort(context.Context, store.Upstream, bool, store.PortRange, store.Audit, bool) (store.Upstream, error)
		}); ok {
			v, e = bound.SaveUpstreamWithPort(r.Context(), u, create, a.egressPorts(), audi, a.cfg.AllowPrivateUpstreams)
		} else {
			fail(w, r, 500, "storage_unavailable", "atomic upstream binding is unavailable", nil)
			return
		}
	} else {
		v, e = a.repo.SaveUpstream(r.Context(), u, create, audi, a.cfg.AllowPrivateUpstreams)
	}
	if e != nil {
		if errors.Is(e, store.ErrUpstreamMultiBindingUnavailable) {
			failMultiBinding(w, r, "models")
			return
		}
		if a.writePortAllocationError(w, r, e, "egress_proxy_ids") {
			return
		}
		if writeUpstreamEgressConflict(w, r, e) {
			return
		}
		var field *store.FieldError
		if errors.As(e, &field) {
			writeFieldFailure(w, r, e)
			return
		}
		if errors.Is(e, store.ErrConflict) {
			fail(w, r, 422, "validation_failed", "upstream name is already in use", detail("name", "must be unique"))
			return
		}
		storageError(w, r, e, "models")
		return
	}
	view, e := a.decorateUpstream(r.Context(), v)
	if e != nil {
		writeUpstreamError(w, r, e)
		return
	}
	writeJSON(w, status, view)
}

// validTierInput keeps the old `enabled` client compatible without letting an
// omitted pair silently mean disabled. The tier itself is validated only when
// present; omission derives it from enabled in store.NormalizeTier.
func validTierInput(w http.ResponseWriter, r *http.Request, obj map[string]json.RawMessage, tier string) bool {
	_, hasTier := obj["tier"]
	_, hasEnabled := obj["enabled"]
	if !hasTier && !hasEnabled {
		fail(w, r, 422, "validation_failed", "tier or enabled is required", detail("tier", "tier or enabled is required"))
		return false
	}
	if hasTier && !store.ValidTier(tier) {
		fail(w, r, 422, "validation_failed", "invalid upstream tier", detail("tier", "must be primary, standard, last_resort, blocked or disabled"))
		return false
	}
	return true
}

// requireBindingTierFields enforces the OpenAPI contract that every binding
// names tier explicitly (null means inherit); an omitted key would otherwise
// silently clear an existing override.
func requireBindingTierFields(w http.ResponseWriter, r *http.Request, obj map[string]json.RawMessage) bool {
	raw, ok := obj["models"]
	if !ok {
		return true
	}
	var items []map[string]json.RawMessage
	if e := json.Unmarshal(raw, &items); e != nil {
		fail(w, r, 422, "validation_failed", "models must be an array", detail("models", "must be an array"))
		return false
	}
	for i, item := range items {
		if _, ok := item["tier"]; !ok {
			fail(w, r, 422, "validation_failed", "binding tier is required", detail(fmt.Sprintf("models[%d].tier", i), "must be a tier or null"))
			return false
		}
	}
	return true
}

// setBindingTier writes one (upstream, system model) tier. The board uses this
// narrow endpoint so a drag never rewrites the rest of the binding set.
func (a *API) setBindingTier(w http.ResponseWriter, r *http.Request) {
	if !validUUID(w, r, "upstream_id") {
		return
	}
	modelID := r.PathValue("model_id")
	if strings.TrimSpace(modelID) == "" {
		fail(w, r, 422, "validation_failed", "invalid model ID", detail("model_id", "must not be empty"))
		return
	}
	obj, raw, ok := readObject(w, r)
	if !ok {
		return
	}
	var body struct {
		Tier                 json.RawMessage `json:"tier"`
		CapabilitiesRevision *int64          `json:"capabilities_revision"`
	}
	if !decodeObject(w, r, obj, raw, &body, []string{"tier", "capabilities_revision"}, map[string]bool{"tier": true}) {
		return
	}
	if _, present := obj["tier"]; !present {
		fail(w, r, 422, "validation_failed", "tier is required", detail("tier", "must be a tier or null"))
		return
	}
	var tier *string
	if string(body.Tier) != "null" {
		var value string
		if e := json.Unmarshal(body.Tier, &value); e != nil || !store.ValidTier(value) {
			fail(w, r, 422, "validation_failed", "invalid binding tier", detail("tier", "must be primary, standard, last_resort, blocked, disabled or null"))
			return
		}
		tier = &value
	}
	if body.CapabilitiesRevision == nil || *body.CapabilitiesRevision < 1 {
		fail(w, r, 422, "validation_failed", "capabilities revision is invalid", detail("capabilities_revision", "must be at least 1"))
		return
	}
	setter, ok := a.repo.(interface {
		SetBindingTier(context.Context, string, string, *string, int64, store.Audit) (store.Upstream, error)
	})
	if !ok {
		fail(w, r, 500, "storage_unavailable", "storage operation unavailable", nil)
		return
	}
	u, e := setter.SetBindingTier(r.Context(), r.PathValue("upstream_id"), modelID, tier, *body.CapabilitiesRevision, auditFor(r, "upstream.binding.tier", "upstream", r.PathValue("upstream_id")))
	if e != nil {
		switch {
		case errors.Is(e, store.ErrCapabilitiesRevisionStale):
			fail(w, r, 409, "conflict", "capabilities revision is stale", detail("capabilities_revision", "version is stale; reload the upstream and merge capabilities"))
		case errors.Is(e, store.ErrNotFound):
			fail(w, r, 404, "not_found", "upstream binding not found", nil)
		default:
			storageError(w, r, e, "")
		}
		return
	}
	view, e := a.decorateUpstream(r.Context(), u)
	if e != nil {
		writeUpstreamError(w, r, e)
		return
	}
	writeJSON(w, 200, view)
}

func (a *API) deleteUpstream(w http.ResponseWriter, r *http.Request) {
	if !validUUID(w, r, "upstream_id") {
		return
	}
	id := r.PathValue("upstream_id")
	if _, e := a.repo.ArchiveUpstream(r.Context(), id, nil, auditFor(r, "upstream.archive", "upstream", id)); e != nil {
		storageError(w, r, e, "")
		return
	}
	a.invalidateAffinity(r.Context(), store.AffinityKey{}, true)
	w.WriteHeader(204)
}

func (a *API) archiveUpstream(w http.ResponseWriter, r *http.Request) {
	if !validUUID(w, r, "upstream_id") {
		return
	}
	reason, ok := readArchiveReason(w, r)
	if !ok {
		return
	}
	id := r.PathValue("upstream_id")
	// A scoped System API Key may only archive the upstreams it created; an admin
	// session keeps full reach. Without this, any `upstreams:write` key could take
	// arbitrary upstreams out of routing.
	if key, ok := systemPrincipal(r); ok {
		// Including-archived keeps the documented idempotency: re-archiving returns
		// 204 instead of 404.
		upstream, e := a.repo.UpstreamIncludingArchived(r.Context(), id)
		if e != nil {
			storageError(w, r, e, "")
			return
		}
		if upstream.Source.SystemAPIKeyID == nil || *upstream.Source.SystemAPIKeyID != key.ID {
			fail(w, r, 403, "forbidden", "system API key may only archive the upstreams it created", nil)
			return
		}
	}
	if _, e := a.repo.ArchiveUpstream(r.Context(), id, reason, auditFor(r, "upstream.archive", "upstream", id)); e != nil {
		storageError(w, r, e, "")
		return
	}
	a.invalidateAffinity(r.Context(), store.AffinityKey{}, true)
	w.WriteHeader(204)
}

func (a *API) restoreUpstream(w http.ResponseWriter, r *http.Request) {
	if !validUUID(w, r, "upstream_id") {
		return
	}
	reason, ok := readArchiveReason(w, r)
	if !ok {
		return
	}
	id := r.PathValue("upstream_id")
	policy, e := a.upstreamEgress(r.Context())
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	archived, e := a.repo.UpstreamIncludingArchived(r.Context(), id)
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	// The store guard only enforces the strict policy. Restore must also apply
	// the relaxed deny-list, which create and update already enforce.
	if d := ValidateUpstream(archived, policy.AllowInsecure); len(d) > 0 {
		fail(w, r, 422, "validation_failed", "invalid upstream", d)
		return
	}
	if _, e := a.repo.RestoreUpstream(r.Context(), id, reason, auditFor(r, "upstream.restore", "upstream", id), a.cfg.AllowPrivateUpstreams); e != nil {
		if writeUpstreamEgressConflict(w, r, e) {
			return
		}
		storageError(w, r, e, "")
		return
	}
	w.WriteHeader(204)
}

func (a *API) purgeUpstream(w http.ResponseWriter, r *http.Request) {
	if !validUUID(w, r, "upstream_id") {
		return
	}
	reason, ok := readArchiveReason(w, r)
	if !ok {
		return
	}
	id := r.PathValue("upstream_id")
	if e := a.repo.PurgeUpstream(r.Context(), id, reason, auditFor(r, "upstream.purge", "upstream", id)); e != nil {
		storageError(w, r, e, "")
		return
	}
	a.invalidateAffinity(r.Context(), store.AffinityKey{}, true)
	w.WriteHeader(204)
}

// readArchiveReason accepts an absent body or {"reason": "..."} for the
// explicit archive actions. DELETE archives without a reason and never calls it.
func readArchiveReason(w http.ResponseWriter, r *http.Request) (*string, bool) {
	if r.Body == nil || r.ContentLength == 0 {
		return nil, true
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	b, e := io.ReadAll(r.Body)
	if e != nil {
		var max *http.MaxBytesError
		if errors.As(e, &max) {
			fail(w, r, 413, "payload_too_large", "request exceeds 1 MiB", nil)
		} else {
			fail(w, r, 400, "malformed_request", "cannot read request", nil)
		}
		return nil, false
	}
	if len(strings.TrimSpace(string(b))) == 0 {
		return nil, true
	}
	ct, _, e := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if e != nil || ct != "application/json" {
		fail(w, r, 400, "malformed_request", "Content-Type must be application/json", nil)
		return nil, false
	}
	var body struct {
		Reason *string `json:"reason"`
	}
	if e = json.Unmarshal(b, &body); e != nil || body.Reason == nil {
		if body.Reason == nil && e == nil {
			return nil, true
		}
		fail(w, r, 400, "malformed_request", "request must be a JSON object", nil)
		return nil, false
	}
	reason := strings.TrimSpace(*body.Reason)
	if reason == "" {
		return nil, true
	}
	if utf8.RuneCountInString(reason) > 1024 {
		fail(w, r, 422, "validation_failed", "archive reason is too long", detail("reason", "maximum length is 1024"))
		return nil, false
	}
	return &reason, true
}

// Resolve and verify at dial time, pinning the dial to the checked IP to prevent DNS rebinding.
func safeDial(allow bool) func(context.Context, string, string) (net.Conn, error) {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, e := net.SplitHostPort(address)
		if e != nil {
			return nil, e
		}
		ips, e := net.DefaultResolver.LookupIPAddr(ctx, host)
		if e != nil {
			return nil, errors.New("upstream DNS resolution failed")
		}
		for _, ip := range ips {
			if !allowedUpstreamAddress(ip.IP, allow) {
				return nil, errors.New("upstream address is blocked")
			}
		}
		for _, ip := range ips {
			conn, e := (&net.Dialer{}).DialContext(ctx, network, net.JoinHostPort(ip.IP.String(), port))
			if e == nil {
				return conn, nil
			}
		}
		return nil, errors.New("upstream connection failed")
	}
}

// allowedUpstreamAddress is the per-dial check. The relaxed policy admits
// private, loopback and ULA targets but keeps link-local metadata and the
// other hard-blocked classes out.
func allowedUpstreamAddress(ip net.IP, allowInsecure bool) bool {
	if allowInsecure {
		return !upstreampolicy.BlockedInsecureIP(ip)
	}
	return upstreampolicy.PublicIP(ip)
}
func (a *API) testUpstream(w http.ResponseWriter, r *http.Request) {
	if !validUUID(w, r, "upstream_id") {
		return
	}
	u, e := a.repo.Upstream(r.Context(), r.PathValue("upstream_id"))
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	policy, e := a.upstreamEgress(r.Context())
	if e != nil {
		storageError(w, r, e, "")
		return
	}
	if d := ValidateUpstream(u, policy.AllowInsecure); len(d) > 0 {
		fail(w, r, 422, "validation_failed", "invalid upstream", d)
		return
	}
	key, e := auth.Decrypt(a.cfg.MasterKey, u.Ciphertext, u.Nonce)
	if e != nil {
		fail(w, r, 500, "internal_error", "key decryption failed", nil)
		return
	}
	base, _ := url.Parse(normalizeUpstreamBaseURL(u.BaseURL))
	base.Path = strings.TrimRight(base.Path, "/") + "/v1/models"
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(u.Connect+u.FirstByte)*time.Millisecond)
	defer cancel()
	req, e := http.NewRequestWithContext(ctx, "GET", base.String(), nil)
	if e != nil {
		fail(w, r, 500, "internal_error", "test request failed", nil)
		return
	}
	if u.AuthStyle == "bearer" {
		req.Header.Set("Authorization", "Bearer "+key)
	} else {
		req.Header.Set("x-api-key", key)
	}
	// The test must exercise the same egress the request path would use.
	tr, member, trErr := a.upstreamTransport(r.Context(), u, policy.AllowInsecure)
	if trErr != nil {
		fail(w, r, 503, "no_upstream_available", "bound egress proxy is unavailable", nil)
		return
	}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	start := time.Now()
	res, e := client.Do(req)
	var status *int
	var summary *string
	ok := false
	if e == nil {
		defer res.Body.Close()
		status = &res.StatusCode
		ok = res.StatusCode >= 200 && res.StatusCode < 300
		if !ok {
			s := "upstream returned a non-success status"
			summary = &s
		}
	} else {
		s := "upstream connection or response timeout failure"
		summary = &s
	}
	if a.egress.ProbeSink != nil {
		a.egress.ProbeSink("upstream", u.ID, ok, time.Now().UTC(), summary)
	}
	if e = a.repo.RecordAudit(r.Context(), auditFor(r, "upstream.test", "upstream", u.ID)); e != nil {
		storageError(w, r, e, "")
		return
	}
	payload := map[string]any{"ok": ok, "status": status, "duration_ms": time.Since(start).Milliseconds(), "error": summary}
	if member != "" {
		payload["egress_proxy_id"] = member
	}
	writeJSON(w, 200, payload)
}

// DNS is validated when storing a public upstream; the transport revalidates and pins each connection.
func validatePublicHost(ctx context.Context, raw string, lookup func(context.Context, string) ([]net.IPAddr, error)) error {
	u, e := url.Parse(raw)
	if e != nil {
		return errors.New("invalid upstream URL")
	}
	ips, e := lookup(ctx, u.Hostname())
	if e != nil || len(ips) == 0 {
		return errors.New("upstream hostname cannot be resolved")
	}
	for _, ip := range ips {
		if !upstreampolicy.PublicIP(ip.IP) {
			return errors.New("upstream hostname resolves to a blocked address")
		}
	}
	return nil
}
