package cores

import (
	"encoding/json"
	"fmt"
	"net"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/IvanLi-CN/token-ne/server/internal/modelglob"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/IvanLi-CN/token-ne/server/internal/upstreampolicy"
)

// SnapshotDetail is one field-level reason a configuration snapshot is
// rejected. Path uses the same indexing the core reports, so a publisher bug
// and a core rejection point at the same field.
type SnapshotDetail struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

// SnapshotValidationError is a semantic rejection. Malformed JSON is reported
// separately as ErrInvalid because the protocol maps it to 400.
type SnapshotValidationError struct {
	Details []SnapshotDetail
}

func (e *SnapshotValidationError) Error() string {
	if len(e.Details) == 0 {
		return "invalid configuration snapshot"
	}
	return fmt.Sprintf("%s: %s", e.Details[0].Path, e.Details[0].Reason)
}

// Unwrap lets callers keep using errors.Is for the shared control errors.
func (e *SnapshotValidationError) Unwrap() error { return ErrInvalid }

func snapshotReject(path, reason string) *SnapshotValidationError {
	return &SnapshotValidationError{Details: []SnapshotDetail{{Path: path, Reason: reason}}}
}

var routeFieldSet = map[string]bool{
	"id": true, "pattern": true, "match_type": true, "target_model_id": true,
	"upstream_id": true, "position": true, "enabled": true, "description": true,
}

var policyFieldSet = map[string]bool{
	"upstream_id": true, "default_action": true, "allow_patterns": true, "deny_patterns": true,
}

var proxyFieldSet = map[string]bool{"id": true, "endpoint": true, "enabled": true}

// upstreamFieldSet is the closed set the publisher emits for an upstream. The
// core tolerates unknown upstream fields for forward compatibility, so a
// misspelled `egressProxyId` would silently mean direct egress there; the
// publisher must reject it instead.
var upstreamFieldSet = map[string]bool{
	"id": true, "name": true, "base_url": true, "auth_style": true, "api_key": true, "enabled": true,
	"tier":               true,
	"connect_timeout_ms": true, "first_byte_timeout_ms": true, "idle_timeout_ms": true, "egress_proxy_id": true,
	"egress_proxy_ids":              true,
	"egress_selection":              true,
	"request_compression_algorithm": true,
	"wire_protocol":                 true,
	"image_max_attempts":            true,
	"compatibility":                 true,
}

type snapshotRoute struct {
	ID            string  `json:"id"`
	Pattern       string  `json:"pattern"`
	MatchType     string  `json:"match_type"`
	TargetModelID string  `json:"target_model_id"`
	UpstreamID    *string `json:"upstream_id"`
	Position      *int    `json:"position"`
	Enabled       *bool   `json:"enabled"`
	Description   *string `json:"description"`
}

type snapshotPolicy struct {
	UpstreamID    string   `json:"upstream_id"`
	DefaultAction string   `json:"default_action"`
	AllowPatterns []string `json:"allow_patterns"`
	DenyPatterns  []string `json:"deny_patterns"`
}

type snapshotEnvelope struct {
	Schema                  int                        `json:"config_schema_version"`
	Features                map[string]json.RawMessage `json:"features"`
	RequestCompressionLevel json.RawMessage            `json:"request_compression_level"`
	AffinityPreferences     json.RawMessage            `json:"affinity_preferences"`
	Models                  []struct {
		ModelID string `json:"model_id"`
	} `json:"models"`
	Upstreams        []map[string]json.RawMessage `json:"upstreams"`
	UpstreamModels   []map[string]json.RawMessage `json:"upstream_models"`
	ModelRoutes      []map[string]json.RawMessage `json:"model_routes"`
	UpstreamPolicies []map[string]json.RawMessage `json:"upstream_policies"`
	EgressProxies    []map[string]json.RawMessage `json:"egress_proxies"`
	UpstreamEgress   json.RawMessage              `json:"upstream_egress"`
}

type snapshotProxy struct {
	ID       string `json:"id"`
	Endpoint string `json:"endpoint"`
	Enabled  *bool  `json:"enabled"`
}

// ValidateSnapshot applies the second-phase semantic rules the core enforces
// before a snapshot may be sent. Every rejection carries details[].path. It is
// deliberately narrow: no credentials, no deployment switches and no
// phase-one fields beyond the references these rules need.
func ValidateSnapshot(body []byte) error {
	var envelope snapshotEnvelope
	if err := json.Unmarshal(body, &envelope); err != nil {
		return ErrInvalid
	}
	// The rules below are the schema 2 contract. A schema 1 body is rendered for a
	// core that predates position and upstream_model_id, so validating it against
	// these field sets would reject a body that is correct for its reader.
	if envelope.Schema == 1 {
		return validateSchemaOneEnvelope(envelope)
	}
	if err := validateSchemaTwoFields(envelope); err != nil {
		return err
	}
	if err := validateUpstreamTiers(envelope); err != nil {
		return err
	}
	if err := validateUpstreamModelTiers(envelope); err != nil {
		return err
	}
	if err := validateAffinityPreferences(envelope); err != nil {
		return err
	}
	if err := requireRoutingFeatures(envelope); err != nil {
		return err
	}
	routes, err := decodeObjects[snapshotRoute](envelope.ModelRoutes, "model_routes", "invalid route object", "invalid route field type")
	if err != nil {
		return err
	}
	policies, err := decodeObjects[snapshotPolicy](envelope.UpstreamPolicies, "upstream_policies", "invalid policy object", "invalid policy field type")
	if err != nil {
		return err
	}
	models, upstreams, err := collectReferences(envelope)
	if err != nil {
		return err
	}
	if err := validateEgress(envelope); err != nil {
		return err
	}
	if err := validateUpstreamEgress(envelope); err != nil {
		return err
	}
	if err := validateUpstreamEgressTargets(envelope); err != nil {
		return err
	}
	if err := validateSnapshotCompression(envelope); err != nil {
		return err
	}
	if err := validateProtocols(envelope); err != nil {
		return err
	}
	if err := validateCompatibility(envelope); err != nil {
		return err
	}
	if err := validateImageAttemptBudget(envelope); err != nil {
		return err
	}
	if err := validatePolicyRules(policies, upstreams); err != nil {
		return err
	}
	return validateRouteRules(routes, models, upstreams)
}

// validateUpstreamEgress keeps the relaxed-egress policy a closed object and
// requires the capability flag in the same body. A core that ignored the field
// would keep its deployment default while the administrator believes the
// override is in force.
func validateUpstreamEgress(envelope snapshotEnvelope) error {
	raw := envelope.UpstreamEgress
	if len(raw) == 0 {
		return nil
	}
	if string(raw) == "null" {
		return snapshotReject("upstream_egress", "must be an object")
	}
	var object map[string]json.RawMessage
	if json.Unmarshal(raw, &object) != nil {
		return snapshotReject("upstream_egress", "must be an object")
	}
	if field, ok := firstUnknownField(object, map[string]bool{"allow_insecure": true}); ok {
		return snapshotReject("upstream_egress."+field, "unknown field")
	}
	value, ok := object["allow_insecure"]
	if !ok {
		return snapshotReject("upstream_egress.allow_insecure", "is required")
	}
	var allow *bool
	if json.Unmarshal(value, &allow) != nil || allow == nil {
		return snapshotReject("upstream_egress.allow_insecure", "must be a boolean")
	}
	if enabled, ok := featureTrue(envelope.Features, FeatureUpstreamInsecureEgress); !ok || !enabled {
		return snapshotReject("features."+FeatureUpstreamInsecureEgress, "must be true when the snapshot carries an upstream egress policy")
	}
	return nil
}

// validateUpstreamEgressTargets keeps the strict policy and the upstream list
// consistent in the same signed body. A strict policy paired with an http or
// non-public literal target would be rejected by every core at load time, so
// the publisher must fail the build with the same field path instead.
func validateUpstreamEgressTargets(envelope snapshotEnvelope) error {
	if len(envelope.UpstreamEgress) == 0 {
		return nil
	}
	var policy struct {
		AllowInsecure *bool `json:"allow_insecure"`
	}
	if json.Unmarshal(envelope.UpstreamEgress, &policy) != nil || policy.AllowInsecure == nil || *policy.AllowInsecure {
		return nil
	}
	for i, item := range envelope.Upstreams {
		raw, ok := item["base_url"]
		if !ok {
			continue
		}
		var base string
		if json.Unmarshal(raw, &base) != nil {
			continue
		}
		if reason, _ := upstreampolicy.StrictBaseURLConflict(base); reason != "" {
			return snapshotReject(fmt.Sprintf("upstreams[%d].base_url", i), reason)
		}
	}
	return nil
}

// validateAffinityPreferences checks the incremental optional tier-handover
// block. Absence is valid and keeps the pre-preference core behavior.
func validateAffinityPreferences(envelope snapshotEnvelope) error {
	raw := envelope.AffinityPreferences
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	if enabled, ok := featureTrue(envelope.Features, FeatureConversationAffinity); !ok || !enabled {
		return snapshotReject("affinity_preferences", "requires features."+FeatureConversationAffinity+"=true")
	}
	var prefs struct {
		LastResortMaxContextTokens *int64 `json:"last_resort_max_context_tokens"`
		StandardMaxContextTokens   *int64 `json:"standard_max_context_tokens"`
	}
	if err := json.Unmarshal(raw, &prefs); err != nil {
		return snapshotReject("affinity_preferences", "invalid affinity preferences")
	}
	if prefs.LastResortMaxContextTokens == nil || prefs.StandardMaxContextTokens == nil {
		return snapshotReject("affinity_preferences", "both thresholds are required")
	}
	if *prefs.LastResortMaxContextTokens < store.MinAffinityContextTokens || *prefs.LastResortMaxContextTokens > store.MaxAffinityContextTokens {
		return snapshotReject("affinity_preferences.last_resort_max_context_tokens", "must be between 10000 and 10000000 tokens")
	}
	if *prefs.StandardMaxContextTokens < store.MinAffinityContextTokens || *prefs.StandardMaxContextTokens > store.MaxAffinityContextTokens {
		return snapshotReject("affinity_preferences.standard_max_context_tokens", "must be between 10000 and 10000000 tokens")
	}
	return nil
}

// validateUpstreamTiers keeps schema 2 byte-compatible and makes schema 3's
// tier authoritative. The snapshot's `enabled` is the core's routability flag,
// so blocked and disabled are false while last_resort is true.
func validateUpstreamTiers(envelope snapshotEnvelope) error {
	for i, item := range envelope.Upstreams {
		base := fmt.Sprintf("upstreams[%d]", i)
		var u struct {
			Enabled bool    `json:"enabled"`
			Tier    *string `json:"tier"`
		}
		if err := unmarshalObject(item, &u); err != nil {
			return snapshotReject(base, "invalid upstream field type")
		}
		if envelope.Schema < 3 {
			if u.Tier != nil {
				return snapshotReject(base+".tier", "a pre-schema-3 snapshot must not carry a tier")
			}
			continue
		}
		if u.Tier == nil {
			return snapshotReject(base+".tier", "a schema 3 snapshot must carry a tier")
		}
		if !store.ValidTier(*u.Tier) {
			return snapshotReject(base+".tier", "must be primary, standard, last_resort, blocked or disabled")
		}
		if u.Enabled != store.TierRoutable(*u.Tier) {
			return snapshotReject(base+".enabled", "must match the tier's routability")
		}
	}
	return nil
}

func upstreamTierMap(envelope snapshotEnvelope) map[string]string {
	out := make(map[string]string, len(envelope.Upstreams))
	for _, item := range envelope.Upstreams {
		var u struct {
			ID      string  `json:"id"`
			Enabled bool    `json:"enabled"`
			Tier    *string `json:"tier"`
		}
		if unmarshalObject(item, &u) != nil {
			continue
		}
		tier := ""
		if u.Tier != nil {
			tier = *u.Tier
		} else if u.Enabled {
			tier = store.TierStandard
		} else {
			tier = store.TierDisabled
		}
		out[u.ID] = tier
	}
	return out
}

// validateUpstreamModelTiers keeps schema 2/3 byte-compatible and makes schema
// 4's binding tier authoritative. A schema 4 binding always carries the key;
// null means it inherits the upstream tier.
func validateUpstreamModelTiers(envelope snapshotEnvelope) error {
	tiers := upstreamTierMap(envelope)
	for i, item := range envelope.UpstreamModels {
		base := fmt.Sprintf("upstream_models[%d]", i)
		var b struct {
			UpstreamID string `json:"upstream_id"`
			Enabled    bool   `json:"enabled"`
		}
		if err := unmarshalObject(item, &b); err != nil {
			return snapshotReject(base, "invalid binding field type")
		}
		raw, hasTier := item["tier"]
		if envelope.Schema < 4 {
			if hasTier {
				return snapshotReject(base+".tier", "a pre-schema-4 snapshot must not carry a binding tier")
			}
			continue
		}
		if !hasTier {
			return snapshotReject(base+".tier", "a schema 4 snapshot must carry a binding tier")
		}
		var tier *string
		if string(raw) != "null" {
			var value string
			if json.Unmarshal(raw, &value) != nil || !store.ValidTier(value) {
				return snapshotReject(base+".tier", "must be primary, standard, last_resort, blocked or disabled")
			}
			tier = &value
		}
		effective := store.BindingTier(tiers[b.UpstreamID], tier)
		if b.Enabled != store.TierRoutable(effective) {
			return snapshotReject(base+".enabled", "must match the binding tier's routability")
		}
	}
	return nil
}

// validateSchemaTwoFields rejects the fields a schema 2 reader would ignore or
// misread: unknown keys in the closed sets and wire enums that cannot be
// resolved later. Unknown fields are rejected first so a misspelled routing
// field does not become a silent no-op, and enum checks run before the feature
// gate so a combined violation reports the path the core's schema pass reports.
func validateSchemaTwoFields(envelope snapshotEnvelope) error {
	for i, item := range envelope.ModelRoutes {
		if field, ok := firstUnknownField(item, routeFieldSet); ok {
			return snapshotReject(fmt.Sprintf("model_routes[%d].%s", i, field), "unknown route field")
		}
		if raw, ok := item["match_type"]; ok {
			var matchType string
			if json.Unmarshal(raw, &matchType) != nil || (matchType != "exact" && matchType != "glob") {
				return snapshotReject(fmt.Sprintf("model_routes[%d].match_type", i), "must be exact or glob")
			}
		}
	}
	for i, item := range envelope.UpstreamPolicies {
		if field, ok := firstUnknownField(item, policyFieldSet); ok {
			return snapshotReject(fmt.Sprintf("upstream_policies[%d].%s", i, field), "unknown policy field")
		}
		if raw, ok := item["default_action"]; ok {
			var action string
			if json.Unmarshal(raw, &action) != nil || (action != "allow" && action != "deny") {
				return snapshotReject(fmt.Sprintf("upstream_policies[%d].default_action", i), "must be allow or deny")
			}
		}
		// An explicit JSON null is not an empty pattern list; the core's Vec
		// rejects it, so the publisher must reject it too.
		for _, field := range []string{"allow_patterns", "deny_patterns"} {
			if raw, ok := item[field]; ok && string(raw) == "null" {
				return snapshotReject(fmt.Sprintf("upstream_policies[%d].%s", i, field), "must be an array")
			}
		}
	}
	for i, item := range envelope.EgressProxies {
		if field, ok := firstUnknownField(item, proxyFieldSet); ok {
			return snapshotReject(fmt.Sprintf("egress_proxies[%d].%s", i, field), "unknown egress proxy field")
		}
	}
	return nil
}

// requireRoutingFeatures gates the two arrays a core must have declared before
// it can be sent them; a core that ignored one would silently change routing.
func requireRoutingFeatures(envelope snapshotEnvelope) error {
	if len(envelope.ModelRoutes) > 0 {
		if err := requireFeatureTrue(envelope.Features, FeatureModelNameRouting, "features."+FeatureModelNameRouting); err != nil {
			return err
		}
	}
	if len(envelope.UpstreamPolicies) > 0 {
		if err := requireFeatureTrue(envelope.Features, FeatureUpstreamModelPolicy, "features."+FeatureUpstreamModelPolicy); err != nil {
			return err
		}
	}
	return nil
}

// decodeObjects re-decodes each raw object into its typed view. The raw maps
// stay available for unknown-field and presence checks; this view is what the
// semantic rules read.
func decodeObjects[T any](items []map[string]json.RawMessage, path, invalidObject, invalidType string) ([]T, error) {
	out := make([]T, 0, len(items))
	for i, item := range items {
		raw, err := json.Marshal(item)
		if err != nil {
			return nil, snapshotReject(fmt.Sprintf("%s[%d]", path, i), invalidObject)
		}
		var value T
		if err := json.Unmarshal(raw, &value); err != nil {
			return nil, snapshotReject(fmt.Sprintf("%s[%d]", path, i), invalidType)
		}
		out = append(out, value)
	}
	return out, nil
}

// collectReferences builds the id sets the later rules resolve against. The
// upstream pass also rejects unknown fields because the core would tolerate
// them silently: a misspelled `egressProxyId` there means direct egress.
func collectReferences(envelope snapshotEnvelope) (map[string]bool, map[string]bool, error) {
	models := map[string]bool{}
	for _, m := range envelope.Models {
		models[m.ModelID] = true
	}
	upstreams := map[string]bool{}
	for i, item := range envelope.Upstreams {
		if field, ok := firstUnknownField(item, upstreamFieldSet); ok {
			return nil, nil, snapshotReject(fmt.Sprintf("upstreams[%d].%s", i, field), "unknown upstream field")
		}
		var u struct {
			ID string `json:"id"`
		}
		if err := unmarshalObject(item, &u); err != nil {
			return nil, nil, snapshotReject(fmt.Sprintf("upstreams[%d]", i), "invalid upstream field type")
		}
		upstreams[u.ID] = true
	}
	return models, upstreams, nil
}

// validateCompatibility mirrors the management validation and the core's
// capability rule: a non-empty compatibility object must be valid, and every
// feature it uses must be true in the same snapshot.
func validateCompatibility(envelope snapshotEnvelope) error {
	for i, item := range envelope.Upstreams {
		raw, ok := item["compatibility"]
		if !ok || !nonNullJSON(raw) {
			continue
		}
		if e := store.ValidateCompatibility(raw); e != nil {
			return snapshotReject(fmt.Sprintf("upstreams[%d].%s", i, e.Path), e.Reason)
		}
		for _, feature := range store.CompatibilityFeatures(raw) {
			if active, _ := featureTrue(envelope.Features, feature); !active {
				return snapshotReject(fmt.Sprintf("upstreams[%d].compatibility", i), "feature must be true: "+feature)
			}
		}
	}
	return nil
}

// validatePolicyRules resolves policy references, enforces one policy per
// upstream and validates the glob patterns. A policy that stopped applying
// would widen which upstream models a request can see.
func validatePolicyRules(policies []snapshotPolicy, upstreams map[string]bool) error {
	seenPolicies := map[string]bool{}
	for i, policy := range policies {
		base := fmt.Sprintf("upstream_policies[%d]", i)
		if seenPolicies[policy.UpstreamID] {
			return snapshotReject("upstream_policies.upstream_id", "duplicate upstream policy")
		}
		seenPolicies[policy.UpstreamID] = true
		if !upstreams[policy.UpstreamID] {
			return snapshotReject(base+".upstream_id", "referenced upstream does not exist")
		}
		if policy.DefaultAction != "allow" && policy.DefaultAction != "deny" {
			return snapshotReject(base+".default_action", "must be allow or deny")
		}
		for _, list := range []struct {
			name     string
			patterns []string
		}{{"allow_patterns", policy.AllowPatterns}, {"deny_patterns", policy.DenyPatterns}} {
			seen := map[string]bool{}
			for j, pattern := range list.patterns {
				path := fmt.Sprintf("%s.%s[%d]", base, list.name, j)
				if err := modelglob.Validate(pattern); err != nil {
					return snapshotReject(path, err.Error())
				}
				if seen[pattern] {
					return snapshotReject(path, "duplicate pattern")
				}
				seen[pattern] = true
			}
		}
	}
	return nil
}

// validateRouteRules resolves route references and enforces the ordering rules
// the core applies: one id per route, a pattern valid for its match type, a
// known model and upstream, and unique positions inside a scope.
func validateRouteRules(routes []snapshotRoute, models, upstreams map[string]bool) error {
	seenIDs := map[string]bool{}
	positions := map[string]map[int]bool{}
	for i, route := range routes {
		base := fmt.Sprintf("model_routes[%d]", i)
		if seenIDs[route.ID] {
			return snapshotReject("model_routes.id", "duplicate route id")
		}
		seenIDs[route.ID] = true
		if !UUID(route.ID, false) {
			return snapshotReject(base+".id", "must be a canonical UUID")
		}
		switch route.MatchType {
		case "exact":
			if !validSnapshotName(route.Pattern) {
				return snapshotReject(base+".pattern", "must contain 1 to 256 characters")
			}
		case "glob":
			if err := modelglob.Validate(route.Pattern); err != nil {
				return snapshotReject(base+".pattern", err.Error())
			}
		default:
			return snapshotReject(base+".match_type", "must be exact or glob")
		}
		if !models[route.TargetModelID] {
			return snapshotReject(base+".target_model_id", "referenced model does not exist")
		}
		if route.UpstreamID != nil && !upstreams[*route.UpstreamID] {
			return snapshotReject(base+".upstream_id", "referenced upstream does not exist")
		}
		if route.Position == nil || *route.Position < 0 {
			return snapshotReject(base+".position", "must be zero or greater")
		}
		if route.Enabled == nil {
			return snapshotReject(base+".enabled", "is required")
		}
		if route.Description != nil && utf8.RuneCountInString(*route.Description) > 1024 {
			return snapshotReject(base+".description", "maximum length is 1024")
		}
		// Positions are unique inside a scope only; two scopes never compete.
		// Patterns carry no uniqueness or overlap rule: order decides the winner,
		// so duplicates and overlapping Globs are legitimate.
		scope := ""
		if route.UpstreamID != nil {
			scope = *route.UpstreamID
		}
		if positions[scope] == nil {
			positions[scope] = map[int]bool{}
		}
		if positions[scope][*route.Position] {
			return snapshotReject(base+".position", "duplicate position in scope")
		}
		positions[scope][*route.Position] = true
	}
	return nil
}

// firstUnknownField returns the alphabetically first key outside allowed so the
// reported path is stable; the core reports unknown fields in map order, which
// serde keeps sorted.
func firstUnknownField(item map[string]json.RawMessage, allowed map[string]bool) (string, bool) {
	unknown := make([]string, 0, len(item))
	for field := range item {
		if !allowed[field] {
			unknown = append(unknown, field)
		}
	}
	if len(unknown) == 0 {
		return "", false
	}
	sort.Strings(unknown)
	return unknown[0], true
}

// unmarshalObject re-decodes one raw object so a typed view of it is available
// without a second parse of the whole body.
func unmarshalObject(item map[string]json.RawMessage, dst any) error {
	raw, err := json.Marshal(item)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, dst)
}

// validateProtocols mirrors the core's wire-protocol rules: a non-null value
// must be one of the two converters and requires features.protocol_conversion
// in the same body. A core that ignored the field would speak the downstream
// protocol to an upstream expecting another one.
func validateProtocols(envelope snapshotEnvelope) error {
	active, _ := featureTrue(envelope.Features, FeatureProtocolConversion)
	for i, item := range envelope.Upstreams {
		raw, ok := item["wire_protocol"]
		if !ok || !nonNullJSON(raw) {
			continue
		}
		path := fmt.Sprintf("upstreams[%d].wire_protocol", i)
		var protocol string
		if err := json.Unmarshal(raw, &protocol); err != nil {
			return snapshotReject(path, "must be a string or null")
		}
		if protocol != "openai_chat_completions" && protocol != "openai_responses" {
			return snapshotReject(path, "must be openai_chat_completions or openai_responses")
		}
		if !active {
			return snapshotReject(path, "feature must be true when an upstream declares a wire protocol")
		}
	}
	return nil
}

// validateImageAttemptBudget mirrors the core's rule for the per-upstream image
// attempt budget: the value is an integer inside the contract range, and a
// value above 1 requires features.image_attempt_budget in the same body. A core
// that ignored the field would retry image endpoints once while the
// administrator believes a larger budget is in force.
func validateImageAttemptBudget(envelope snapshotEnvelope) error {
	active, _ := featureTrue(envelope.Features, FeatureImageAttemptBudget)
	for i, item := range envelope.Upstreams {
		raw, ok := item["image_max_attempts"]
		if !ok {
			continue
		}
		path := fmt.Sprintf("upstreams[%d].image_max_attempts", i)
		var attempts int
		if explicitNullJSON(raw) || json.Unmarshal(raw, &attempts) != nil || attempts < 1 || attempts > 10 {
			return snapshotReject(path, "must be an integer between 1 and 10")
		}
		if attempts > 1 && !active {
			return snapshotReject(path, "feature must be true when an upstream allows more than one image attempt")
		}
	}
	return nil
}

// validateEgress mirrors the core's egress rules so the publisher never sends a
// snapshot the target core answers with 422. Paths are the ones the contract
// names: egress_proxies[<i>].<field> for a bad entry, egress_proxies for a
// feature disagreement on the array and upstreams[<i>].egress_proxy_id for a
// dangling binding or a feature disagreement on a binding.
func validateEgress(envelope snapshotEnvelope) error {
	proxies := make([]snapshotProxy, 0, len(envelope.EgressProxies))
	for i, item := range envelope.EgressProxies {
		var proxy snapshotProxy
		if err := unmarshalObject(item, &proxy); err != nil {
			return snapshotReject(fmt.Sprintf("egress_proxies[%d]", i), "invalid egress proxy field type")
		}
		proxies = append(proxies, proxy)
	}
	active, _ := featureTrue(envelope.Features, FeatureEgressProxy)

	defined := map[string]bool{}
	for i, proxy := range proxies {
		base := fmt.Sprintf("egress_proxies[%d]", i)
		if !UUID(proxy.ID, false) {
			return snapshotReject(base+".id", "must be a canonical lowercase UUID")
		}
		if defined[proxy.ID] {
			return snapshotReject("egress_proxies.id", "duplicate egress proxy id")
		}
		defined[proxy.ID] = true
		if !validSocks5hEndpoint(proxy.Endpoint) {
			return snapshotReject(base+".endpoint", "must be socks5h://<host>:<port> with a port between 1024 and 65535")
		}
		if proxy.Enabled == nil {
			return snapshotReject(base+".enabled", "is required")
		}
	}

	// The core checks the array/feature agreement before any binding, so a
	// snapshot that violates both reports "egress_proxies".
	if len(proxies) > 0 && !active {
		return snapshotReject("egress_proxies", "feature must be true when the array is non-empty")
	}

	for i, item := range envelope.Upstreams {
		raw, ok := item["egress_proxy_id"]
		if !ok || !nonNullJSON(raw) {
			continue
		}
		path := fmt.Sprintf("upstreams[%d].egress_proxy_id", i)
		if !active {
			return snapshotReject(path, "feature must be true when an upstream binds a proxy")
		}
		var id string
		if err := json.Unmarshal(raw, &id); err != nil {
			return snapshotReject(path, "must be a string or null")
		}
		if !defined[id] {
			return snapshotReject(path, "referenced egress proxy does not exist in this snapshot")
		}
	}
	// Pool shape: the array and the legacy single value are mutually exclusive,
	// every member must reference this snapshot's egress_proxies, and the
	// capability must be declared. A pool without egress_proxy_pool would make
	// the core ignore a routing-security field, so it is rejected instead.
	pooled, _ := featureTrue(envelope.Features, FeatureEgressProxyPool)
	for i, item := range envelope.Upstreams {
		ids := []string{}
		if raw, ok := item["egress_proxy_ids"]; ok && nonNullJSON(raw) {
			if err := json.Unmarshal(raw, &ids); err != nil {
				return snapshotReject(fmt.Sprintf("upstreams[%d].egress_proxy_ids", i), "must be an array of UUIDs")
			}
		}
		poolPath := fmt.Sprintf("upstreams[%d].egress_proxy_ids", i)
		if len(ids) > 0 {
			if !active {
				return snapshotReject(poolPath, "feature must be true when an upstream binds a proxy pool")
			}
			if !pooled {
				return snapshotReject(poolPath, "feature egress_proxy_pool must be true when an upstream binds a proxy pool")
			}
			if raw, ok := item["egress_proxy_id"]; ok && nonNullJSON(raw) {
				return snapshotReject(fmt.Sprintf("upstreams[%d]", i), "egress_proxy_id and egress_proxy_ids are mutually exclusive")
			}
			seen := make(map[string]bool, len(ids))
			for _, member := range ids {
				if !UUID(member, false) {
					return snapshotReject(poolPath, "must contain canonical lowercase UUIDs")
				}
				if seen[member] {
					return snapshotReject(poolPath, "must not repeat a member")
				}
				seen[member] = true
				if !defined[member] {
					return snapshotReject(poolPath, "referenced egress proxy does not exist in this snapshot")
				}
			}
		}
		if selection, ok := item["egress_selection"]; ok && nonNullJSON(selection) {
			selectionPath := fmt.Sprintf("upstreams[%d].egress_selection", i)
			if !pooled {
				return snapshotReject(selectionPath, "feature egress_proxy_pool must be true when an upstream carries a selection")
			}
			if len(ids) == 0 {
				return snapshotReject(selectionPath, "must be absent when the upstream binds no pool member")
			}
			var value string
			if err := json.Unmarshal(selection, &value); err != nil {
				return snapshotReject(selectionPath, "must be sticky, lru or load_balance")
			}
			if value != "sticky" && value != "lru" && value != "load_balance" {
				return snapshotReject(selectionPath, "must be sticky, lru or load_balance")
			}
		}
	}
	return nil
}

// validSocks5hEndpoint accepts exactly socks5h://<host>:<port>: lowercase
// scheme, a DNS name or a bracketed IP literal, no credentials, path, query or
// fragment and a port inside 1024 to 65535.
func validSocks5hEndpoint(raw string) bool {
	authority, ok := strings.CutPrefix(raw, "socks5h://")
	if !ok || len(raw) > 256 {
		return false
	}
	// The port is the last segment: an IPv6 literal carries colons of its own.
	i := strings.LastIndexByte(authority, ':')
	if i <= 0 || i == len(authority)-1 {
		return false
	}
	host, port := authority[:i], authority[i+1:]
	for _, r := range port {
		if r < '0' || r > '9' {
			return false
		}
	}
	// The schema pattern has no leading zero form, so accepting one here would
	// publish bytes the schema itself rejects.
	if len(port) > 1 && port[0] == '0' {
		return false
	}
	n, err := strconv.Atoi(port)
	if err != nil || n < 1024 || n > 65535 {
		return false
	}
	if inner, ok := strings.CutPrefix(host, "["); ok {
		inner, closed := strings.CutSuffix(inner, "]")
		return closed && strings.Contains(inner, ":") && net.ParseIP(inner) != nil
	}
	if !isAlnum(host[0]) || !isAlnum(host[len(host)-1]) {
		return false
	}
	for _, r := range host {
		if !isAlnum(byte(r)) && r != '.' && r != '-' {
			return false
		}
	}
	return true
}

func explicitNullJSON(raw json.RawMessage) bool {
	return strings.TrimSpace(string(raw)) == "null"
}

func isAlnum(b byte) bool {
	return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9'
}

// validateSnapshotCompression enforces the publisher side of the compression
// contract: emitted values must use the closed vocabulary and must never reach a
// core that did not declare http_compression. The level is global; only the
// algorithm is resolved per upstream.
func validateSnapshotCompression(envelope snapshotEnvelope) error {
	enabled, _ := featureTrue(envelope.Features, FeatureHTTPCompression)
	if len(envelope.RequestCompressionLevel) > 0 {
		if explicitNullJSON(envelope.RequestCompressionLevel) {
			return snapshotReject("request_compression_level", "must be fast, balanced or best")
		}
		if !enabled {
			return snapshotReject("features."+FeatureHTTPCompression, "must be true when the snapshot carries a compression level")
		}
		var level string
		if json.Unmarshal(envelope.RequestCompressionLevel, &level) != nil || !validRequestCompressionLevel(level) {
			return snapshotReject("request_compression_level", "must be fast, balanced or best")
		}
	}
	for i, item := range envelope.Upstreams {
		algorithm := item["request_compression_algorithm"]
		if len(algorithm) == 0 {
			continue
		}
		if explicitNullJSON(algorithm) {
			return snapshotReject(fmt.Sprintf("upstreams[%d].request_compression_algorithm", i), "must be follow, identity, gzip, deflate or zstd")
		}
		if !enabled {
			return snapshotReject("features."+FeatureHTTPCompression, "must be true when an upstream carries compression settings")
		}
		var value string
		if json.Unmarshal(algorithm, &value) != nil || !validRequestCompressionAlgorithm(value) {
			return snapshotReject(fmt.Sprintf("upstreams[%d].request_compression_algorithm", i), "must be follow, identity, gzip, deflate or zstd")
		}
	}
	return nil
}

// featureTrue reports whether a snapshot feature is explicitly true.
func featureTrue(features map[string]json.RawMessage, name string) (bool, bool) {
	raw, ok := features[name]
	if !ok {
		return false, false
	}
	var enabled bool
	if json.Unmarshal(raw, &enabled) != nil {
		return false, false
	}
	return enabled, true
}

// validSnapshotName mirrors the core's `text` validation for exact patterns:
// non-empty, at most 256 scalars and no control characters. The publisher must
// not accept a snapshot the target core would reject with 422.
func validSnapshotName(value string) bool {
	return value != "" && utf8.RuneCountInString(value) <= 256 && !strings.ContainsFunc(value, unicode.IsControl)
}

func requireFeatureTrue(features map[string]json.RawMessage, name, path string) error {
	raw, ok := features[name]
	if !ok {
		return snapshotReject(path, "feature must be true when the array is non-empty")
	}
	var enabled bool
	if err := json.Unmarshal(raw, &enabled); err != nil || !enabled {
		return snapshotReject(path, "feature must be true when the array is non-empty")
	}
	return nil
}

// validateSchemaOneEnvelope enforces only what both generations agree on. Routing
// is absent because the two generations resolve the same rules differently, so
// the publisher drops it; policies are present because their field set and
// `policy_allows` are unchanged, and a policy that silently stopped applying
// would widen which upstream models a request can see. The schema 2 rules about
// position, pattern uniqueness and upstream_model_id do not apply here.
func validateSchemaOneEnvelope(envelope snapshotEnvelope) error {
	if len(envelope.ModelRoutes) > 0 {
		return snapshotReject("model_routes", "a schema 1 snapshot must not carry routing")
	}
	raw, present := envelope.Features[FeatureModelNameRouting]
	if present {
		var enabled bool
		if json.Unmarshal(raw, &enabled) == nil && enabled {
			return snapshotReject("features."+FeatureModelNameRouting, "a schema 1 snapshot must not declare routing support")
		}
	}
	// Policies travel on both shapes, so the flag is allowed but must accompany
	// the array it guards.
	if len(envelope.UpstreamPolicies) > 0 {
		if err := requireFeatureTrue(envelope.Features, FeatureUpstreamModelPolicy, "features."+FeatureUpstreamModelPolicy); err != nil {
			return err
		}
	}
	for i, item := range envelope.Upstreams {
		if raw, ok := item["wire_protocol"]; ok && nonNullJSON(raw) {
			return snapshotReject(fmt.Sprintf("upstreams[%d].wire_protocol", i), "a schema 1 snapshot must not carry a wire protocol")
		}
	}
	for i, item := range envelope.Upstreams {
		if raw, ok := item["compatibility"]; ok && nonNullJSON(raw) {
			return snapshotReject(fmt.Sprintf("upstreams[%d].compatibility", i), "a schema 1 snapshot must not carry compatibility")
		}
	}
	models := map[string]bool{}
	for _, m := range envelope.Models {
		models[m.ModelID] = true
	}
	upstreams := map[string]bool{}
	for i, item := range envelope.Upstreams {
		if field, ok := firstUnknownField(item, upstreamFieldSet); ok {
			return snapshotReject(fmt.Sprintf("upstreams[%d].%s", i, field), "unknown upstream field")
		}
		var u struct {
			ID string `json:"id"`
		}
		if err := unmarshalObject(item, &u); err != nil {
			return snapshotReject(fmt.Sprintf("upstreams[%d]", i), "invalid upstream field type")
		}
		upstreams[u.ID] = true
	}
	if err := validateSnapshotCompression(envelope); err != nil {
		return err
	}
	if err := validateImageAttemptBudget(envelope); err != nil {
		return err
	}
	return nil
}
