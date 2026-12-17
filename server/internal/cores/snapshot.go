package cores

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	featuredefs "github.com/IvanLi-CN/token-ne/server/internal/features"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/jackc/pgx/v5"
)

type Snapshots struct {
	DB                                                    Database
	Master                                                []byte
	Token, SigningKey, SignatureMode, BaseURL, PolicyPath string
	// SpoolDir is where a core writes its usage spool. The compose default is
	// the container path; a bare-metal or e2e core points it at its own state
	// directory.
	SpoolDir string
	// StreamUsageInjection mirrors the deployment switch for
	// stream_options.include_usage injection; nil means enabled.
	StreamUsageInjection     *bool
	ImageMaxRequestBodyBytes int64
	// imageFeatureRegistered overrides the compiled registry lookup for the
	// post-deletion branch in tests. Nil uses the compiled registry.
	imageFeatureRegistered     func() bool
	ImageFirstByteTimeoutMS    int64
	ImageIdleTimeoutMS         int64
	ImageNonstreamInspectBytes int64
	ImageSSEEventBytes         int64
	RejectionBudgetPerMinute   int
	RejectionBurst             int
	warnMu                     sync.Mutex
	warnHash                   string
}

func (s *Snapshots) rejectionLimits() (int, int) {
	budget, burst := s.RejectionBudgetPerMinute, s.RejectionBurst
	if budget < 1 || budget > 600 {
		budget = 60
	}
	if burst < 1 || burst > 1200 {
		burst = 120
	}
	return budget, burst
}

func (s *Snapshots) spoolDir() string {
	if s.SpoolDir != "" {
		return s.SpoolDir
	}
	return "/var/lib/token-ne/state/spool"
}

// warnPolicyOnce deduplicates policy rejection warnings across the 5-second
// publication loop without a persistent state change.
func (s *Snapshots) reportPolicyRejection(raw []byte) {
	h := Hash(raw)
	s.warnMu.Lock()
	defer s.warnMu.Unlock()
	if s.warnHash == h {
		return
	}
	s.warnHash = h
	slog.Warn("status rewrite policy rejected; keeping the previous valid policy", "path", s.PolicyPath, "content_hash", h)
}

// featuresEnabled derives snapshot capabilities. Deployment switches decide the
// injectable behaviours; the rewritten-status feature follows the policy file.
func featuresEnabled(name string, streamInjection *bool, rewrite bool) bool {
	switch name {
	case "status_rewrite":
		return rewrite
	case "stream_usage_injection":
		return streamInjection == nil || *streamInjection
	default:
		return true
	}
}

// streamUsageInjection prefers the operator's stored switch and falls back to
// the deployment default only when it was never set.
func (s *Snapshots) streamUsageInjection(ctx context.Context, tx pgx.Tx) (*bool, error) {
	var enabled bool
	e := tx.QueryRow(ctx, `select (value)::boolean from system_state where key='stream_usage_injection'`).Scan(&enabled)
	if errors.Is(e, pgx.ErrNoRows) {
		return s.StreamUsageInjection, nil
	}
	if e != nil {
		return nil, e
	}
	return &enabled, nil
}

// upstreamEgressOverride returns the administrator's stored relaxed-egress
// choice. A missing row means the deployment default stays authoritative and
// the snapshot omits the field entirely.
func (s *Snapshots) upstreamEgressOverride(ctx context.Context, tx pgx.Tx) (*bool, error) {
	var allow bool
	e := tx.QueryRow(ctx, `select (value)::boolean from system_state where key='allow_insecure_upstreams'`).Scan(&allow)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, nil
	}
	if e != nil {
		return nil, e
	}
	return &allow, nil
}

// normalizeSnapshotUpstreamBaseURL keeps snapshots compatible with cores whose
// stored upstream URL predates the base-path contract.
func normalizeSnapshotUpstreamBaseURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	path := strings.TrimRight(u.EscapedPath(), "/")
	if path != "/v1" && !strings.HasSuffix(path, "/v1") {
		return raw
	}
	path = strings.TrimSuffix(path, "/v1")
	u.RawPath = path
	u.Path, err = url.PathUnescape(path)
	if err != nil {
		return raw
	}
	return u.String()
}

type configBody struct {
	Protocol                int              `json:"protocol_version"`
	Schema                  int              `json:"config_schema_version"`
	Instance                string           `json:"instance_id"`
	Revision                int64            `json:"revision"`
	IssuedAt                time.Time        `json:"issued_at"`
	Features                map[string]bool  `json:"features"`
	AffinityManualEpoch     int64            `json:"affinity_manual_epoch,omitempty"`
	AffinityPreferences     json.RawMessage  `json:"affinity_preferences,omitempty"`
	RequestCompressionLevel string           `json:"request_compression_level,omitempty"`
	Keys                    json.RawMessage  `json:"downstream_keys"`
	Models                  json.RawMessage  `json:"models"`
	Upstreams               []boundUpstream  `json:"upstreams"`
	Capabilities            json.RawMessage  `json:"upstream_models"`
	Retry                   json.RawMessage  `json:"retry"`
	Policy                  policy           `json:"status_rewrite"`
	Usage                   map[string]any   `json:"usage"`
	Limits                  json.RawMessage  `json:"limits"`
	AllowUnsigned           bool             `json:"allow_unsigned,omitempty"`
	ModelRoutes             []routeRule      `json:"model_routes,omitempty"`
	UpstreamPolicies        []upstreamPolicy `json:"upstream_policies,omitempty"`
	EgressProxies           []egressProxy    `json:"egress_proxies,omitempty"`
	UpstreamEgress          *upstreamEgress  `json:"upstream_egress,omitempty"`
	// compatibilityGated records that this instance could not receive an
	// upstream because it lacks a declared compatibility capability. The body
	// omits that upstream, so admission must keep the instance out of the pool.
	compatibilityGated bool
}

// upstreamEgress is the snapshot projection of the relaxed-egress policy. Its
// presence is itself the override: an absent field keeps the core's deployment
// default, so an environment-only deployment never changes shape.
type upstreamEgress struct {
	AllowInsecure bool `json:"allow_insecure"`
}

// egressProxy is the snapshot projection of one proxy profile: the internal
// SOCKS5 endpoint, the profile id and the computed routing eligibility. The
// third-party protocol, server address and credentials never appear here.
type egressProxy struct {
	ID       string `json:"id"`
	Endpoint string `json:"endpoint"`
	Enabled  bool   `json:"enabled"`
}

// egressSOCKS5Host is the Compose service name of the Xray singleton on the
// egress network. Cores resolve it through container DNS; the contract fixes
// the endpoint shape as socks5h://<xray-host>:<inbound_port>.
const egressSOCKS5Host = "xray"

// routeRule and upstreamPolicy are the configuration projections of the
// management API resources. They are omitted entirely when the control plane
// holds no rows, so phase-one snapshots stay byte-compatible.
type routeRule struct {
	ID            string  `json:"id"`
	Pattern       string  `json:"pattern"`
	MatchType     string  `json:"match_type"`
	TargetModelID string  `json:"target_model_id"`
	UpstreamID    *string `json:"upstream_id"`
	Position      int     `json:"position"`
	Enabled       bool    `json:"enabled"`
	Description   *string `json:"description"`
}

type upstreamPolicy struct {
	UpstreamID    string   `json:"upstream_id"`
	DefaultAction string   `json:"default_action"`
	AllowPatterns []string `json:"allow_patterns"`
	DenyPatterns  []string `json:"deny_patterns"`
}

type upstream struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	BaseURL   string  `json:"base_url"`
	AuthStyle string  `json:"auth_style"`
	Key       string  `json:"api_key"`
	Enabled   bool    `json:"enabled"`
	Tier      *string `json:"tier,omitempty"`
	Connect   int     `json:"connect_timeout_ms"`
	FirstByte int     `json:"first_byte_timeout_ms"`
	Idle      int     `json:"idle_timeout_ms"`
	// ImageMaxAttempts is nil when the snapshot carries no budget, which the wire
	// reads as one attempt. A core that does not declare image_attempt_budget is
	// always sent nil so it never receives a value it would silently ignore.
	ImageMaxAttempts *int `json:"image_max_attempts,omitempty"`
	// WireProtocol is omitted for nil so a deployment that never declares one
	// keeps publishing the phase-one upstream shape byte for byte.
	WireProtocol *string `json:"wire_protocol,omitempty"`
	// Compatibility is omitted when the upstream has no overrides, keeping the
	// phase-one body byte-compatible for deployments that never use presets.
	Compatibility json.RawMessage `json:"compatibility,omitempty"`
}

// boundUpstream is one upstream row plus its egress binding before the
// capability gate decides whether it survives into the snapshot.
type boundUpstream struct {
	upstream
	EgressProxyID *string `json:"egress_proxy_id,omitempty"`
	// The pool shape and the legacy single-value shape are mutually exclusive on
	// the wire. The gate below rewrites one into the other per instance, so an
	// upstream carries exactly one of them.
	EgressProxyIDs  []string `json:"egress_proxy_ids,omitempty"`
	EgressSelection string   `json:"egress_selection,omitempty"`
	// The compression fields carry the raw overrides until the gate resolves
	// them into the effective policy. They are omitted entirely for a core that
	// does not declare http_compression.
	RequestCompressionAlgorithm *string `json:"request_compression_algorithm,omitempty"`
}

type generation struct {
	Revision int64
	Hash     string
	IssuedAt time.Time
	Policy   policy
}

// Image endpoint limits (docs/specs/image-generation/SPEC.md REQ-IMG-012).
// They are independent of the text limits: a base64 image body is far larger
// than a chat body, and an image generation legitimately takes minutes.
const (
	imageMaxRequestBodyBytes   = 134217728
	imageFirstByteTimeoutMS    = 300000
	imageIdleTimeoutMS         = 300000
	imageNonstreamInspectBytes = 67108864
	imageSSEEventBytes         = 67108864
)

func (s *Snapshots) imageLimits() (int64, int64, int64, int64, int64) {
	limit := func(value, fallback int64) int64 {
		if value > 0 {
			return value
		}
		return fallback
	}
	return limit(s.ImageMaxRequestBodyBytes, imageMaxRequestBodyBytes),
		limit(s.ImageFirstByteTimeoutMS, imageFirstByteTimeoutMS),
		limit(s.ImageIdleTimeoutMS, imageIdleTimeoutMS),
		limit(s.ImageNonstreamInspectBytes, imageNonstreamInspectBytes),
		limit(s.ImageSSEEventBytes, imageSSEEventBytes)
}

// featureBool resolves a registered toggle from the database, falling back to
// the compiled default when the key has no stored row.
func (s *Snapshots) featureBool(ctx context.Context, tx pgx.Tx, key string) (bool, error) {
	definition, ok := featuredefs.Lookup(key)
	if !ok {
		// A feature that has left the registry is unconditional. Conversation
		// affinity is enabled by default; keeping that fallback avoids a snapshot
		// that disagrees with Store.AffinityEnabled after removal.
		return key == featuredefs.ConversationAffinity, nil
	}
	raw, err := featuredefs.DefaultRaw(definition)
	if err != nil {
		return false, err
	}
	var stored []byte
	err = tx.QueryRow(ctx, `select value from feature_states where key=$1`, key).Scan(&stored)
	if err == nil {
		raw = stored
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return false, err
	}
	return featuredefs.DecodeBool(definition, raw)
}

// imageFeature reports whether the Images API feature is published and whether
// enabled image models must be hidden. A registered feature uses its stored
// toggle; after removal the feature is unconditional. The admission gate is
// derived later from the same model row set the snapshot publishes, so the gate
// and the published list cannot disagree under READ COMMITTED.
func (s *Snapshots) imageFeature(ctx context.Context, tx pgx.Tx) (publish, hide bool, err error) {
	registered := false
	if s.imageFeatureRegistered != nil {
		registered = s.imageFeatureRegistered()
	} else {
		_, registered = featuredefs.Lookup(featuredefs.ImagesGenerate)
	}
	if !registered {
		return true, false, nil
	}
	var raw []byte
	err = tx.QueryRow(ctx, `select value from feature_states where key=$1`, featuredefs.ImagesGenerate).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, true, nil
	}
	if err != nil {
		return false, false, err
	}
	var enabled bool
	if err = json.Unmarshal(raw, &enabled); err != nil {
		return false, false, fmt.Errorf("images.generate has an invalid stored value: %w", err)
	}
	if !enabled {
		return false, true, nil
	}
	return true, false, nil
}

// hasEnabledImageModel is the deployment-level image capability derived from the
// exact model rows in the snapshot. A chat-only deployment must not lose cores
// merely because a future image capability has been removed from the registry.
func hasEnabledImageModel(raw json.RawMessage) (bool, error) {
	var models []struct {
		Enabled bool   `json:"enabled"`
		Kind    string `json:"kind"`
	}
	if err := json.Unmarshal(raw, &models); err != nil {
		return false, ErrInvalid
	}
	for _, model := range models {
		if model.Enabled && model.Kind == "image" {
			return true, nil
		}
	}
	return false, nil
}

// modelRoutes reads the enabled rules in the same order the core resolves them:
// upstream scopes first by ascending id, then the global scope, and position
// inside each. The array order is the resolution order, so the global scope must
// not come first even though the schema stores it as the zero-UUID scope key.
// The partial unique (scope, position) index makes the order total.
func (s *Snapshots) modelRoutes(ctx context.Context, tx pgx.Tx) ([]routeRule, error) {
	rows, e := tx.Query(ctx, `select id::text,pattern,match_type,target_model_id,upstream_id::text,position,enabled,description
from model_route_rules r
where enabled and r.archived_at is null
  and (upstream_id is null or exists(select 1 from upstreams u where u.id=r.upstream_id and u.archived_at is null))
  and exists(select 1 from models m where m.model_id=r.target_model_id and m.archived_at is null)
order by (upstream_id is null),upstream_id,position`)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	var out []routeRule
	for rows.Next() {
		var r routeRule
		if e = rows.Scan(&r.ID, &r.Pattern, &r.MatchType, &r.TargetModelID, &r.UpstreamID, &r.Position, &r.Enabled, &r.Description); e != nil {
			return nil, e
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// upstreamPolicies publishes every stored row: omitting an upstream means it
// has no policy row, which is equivalent to default_action=allow.
func (s *Snapshots) upstreamPolicies(ctx context.Context, tx pgx.Tx) ([]upstreamPolicy, error) {
	rows, e := tx.Query(ctx, `select p.upstream_id::text,p.default_action,p.allow_patterns,p.deny_patterns
from upstream_model_policies p join upstreams u on u.id=p.upstream_id
where u.archived_at is null order by p.upstream_id`)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	var out []upstreamPolicy
	for rows.Next() {
		var p upstreamPolicy
		var allow, deny []byte
		if e = rows.Scan(&p.UpstreamID, &p.DefaultAction, &allow, &deny); e != nil {
			return nil, e
		}
		p.AllowPatterns, p.DenyPatterns = []string{}, []string{}
		if e = json.Unmarshal(allow, &p.AllowPatterns); e != nil {
			return nil, e
		}
		if e = json.Unmarshal(deny, &p.DenyPatterns); e != nil {
			return nil, e
		}
		// A JSON null resets the slice to nil; the core's Vec<String> rejects
		// null, so normalize it back to the empty array the schema promises.
		if p.AllowPatterns == nil {
			p.AllowPatterns = []string{}
		}
		if p.DenyPatterns == nil {
			p.DenyPatterns = []string{}
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// declaredFeatures reads the capability set the instance reports through its
// latest heartbeat, which is the same set its meta endpoint publishes. Missing
// instance is ErrUnknown; a malformed declaration is ErrInvalid.
func declaredFeatures(ctx context.Context, tx pgx.Tx, instance string) ([]string, error) {
	var stored []byte
	e := tx.QueryRow(ctx, `select coalesce(control_status->'features','[]'::jsonb) from core_instances where id=$1`, instance).Scan(&stored)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, ErrUnknown
	}
	if e != nil {
		return nil, e
	}
	declared := []string{}
	if len(stored) > 0 {
		if e = json.Unmarshal(stored, &declared); e != nil {
			return nil, fmt.Errorf("%w: invalid declared features", ErrInvalid)
		}
	}
	return declared, nil
}

func containsFeature(declared []string, name string) bool {
	for _, f := range declared {
		if f == name {
			return true
		}
	}
	return false
}

// admitSnapshot keeps a target instance out of traffic when its declared
// capabilities do not cover the routing or policy semantics the snapshot
// carries.
func (s *Snapshots) admitSnapshot(ctx context.Context, tx pgx.Tx, instance string, raw []byte) error {
	required, e := SnapshotFeatures(raw)
	if e != nil || len(required) == 0 {
		return e
	}
	declared, e := declaredFeatures(ctx, tx, instance)
	if e != nil {
		return e
	}
	return RequireSnapshotFeatures(declared, raw)
}

// egressEffective is the contract's routing eligibility (docs/protocol.md,
// "出站代理字段"): the administrator enabled the profile and its runtime state
// still holds a live routed outbound. A swap routes through an outbound that
// exists, so it stays eligible; pending, degraded and disabled do not. It is the
// same rule store.egressEffective applies to the admin projection.
func egressEffective(enabled bool, runtimeState string) bool {
	return enabled && (runtimeState == "ready" || runtimeState == "swapping")
}

// poolMembers reads an upstream's bound profile ids as one set, treating the
// legacy single value as a one-member pool. The capability gate rewrites the
// shape, so every other rule only ever sees the pool.
func poolMembers(u boundUpstream) []string {
	if len(u.EgressProxyIDs) > 0 {
		return u.EgressProxyIDs
	}
	if u.EgressProxyID != nil {
		return []string{*u.EgressProxyID}
	}
	return nil
}

// egressIDs is the set of profile ids the current upstream set binds.
func (c *configBody) egressIDs() map[string]bool {
	bound := map[string]bool{}
	for _, u := range c.Upstreams {
		for _, id := range poolMembers(u) {
			bound[id] = true
		}
	}
	return bound
}

// sortedIDs turns a set into a stable slice, so the published snapshot never
// depends on map iteration order.
func sortedIDs(set map[string]bool) []string {
	out := make([]string, 0, len(set))
	for id := range set {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// dropBound removes upstreams and every route or policy pinned to them: a
// snapshot may not reference an upstream it no longer carries.
func (c *configBody) dropBound(removed map[string]bool) error {
	c.Upstreams = c.filterBoundUpstreams(removed)
	capabilities, e := dropUpstreamRelations(c.Capabilities, removed)
	if e != nil {
		return e
	}
	c.Capabilities = capabilities
	c.ModelRoutes = dropUpstreamRoutes(c.ModelRoutes, removed)
	c.UpstreamPolicies = dropUpstreamPolicies(c.UpstreamPolicies, removed)
	return nil
}

// retiredProfiles reports which of the given profiles are retired. A retired
// profile leaves the Xray desired state and releases its port, so it cannot be
// referenced by a snapshot endpoint.
func retiredProfiles(ctx context.Context, tx pgx.Tx, ids []string) (map[string]bool, error) {
	rows, e := tx.Query(ctx, `select id::text from egress_proxies where id = any($1::uuid[]) and retired_at is not null`, ids)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	retired := map[string]bool{}
	for rows.Next() {
		var id string
		if e = rows.Scan(&id); e != nil {
			return nil, e
		}
		retired[id] = true
	}
	return retired, rows.Err()
}

// egressSection projects the egress bindings into the snapshot. It is the
// capability gate and the only place that emits egress_proxies:
//
//   - A core that does not declare egress_proxy must never receive the field,
//     because it would ignore it and route direct. Proxy-bound upstreams are
//     removed here, before filterConfig sees the capability relations, and the
//     routes and policies pinned to those upstreams go with them: keeping a
//     reference to a removed upstream would make the core reject the snapshot.
//   - For a declaring core, egress_proxies is a complete function of the
//     snapshot: one entry per profile at least one surviving upstream binds,
//     including an effectively disabled profile so the reference never dangles,
//     and no entry for a profile nothing binds. A previous snapshot's entries
//     are never carried over.
func (s *Snapshots) egressSection(ctx context.Context, tx pgx.Tx, instance string, c *configBody) (bool, error) {
	// 只有池非空的上游才需要选择策略：直连上游永远清空它，未声明池能力的 core
	// 因此不会收到一个它无法执行的字段（schema 与发布前能力断言都禁止它）。
	for i := range c.Upstreams {
		if len(poolMembers(c.Upstreams[i])) == 0 {
			c.Upstreams[i].EgressSelection = ""
		}
	}
	bound := c.egressIDs()
	if len(bound) == 0 {
		// No binding: the array stays absent, so a deployment without bindings
		// publishes byte-identical phase-one bodies.
		return false, nil
	}
	boundIDs := sortedIDs(bound)
	// A retired profile leaves the Xray desired state and releases its port, so
	// it cannot be referenced by a snapshot endpoint. A pool drops that member
	// and keeps serving with the rest; an upstream whose whole pool is retired
	// fails closed with its relations instead of being downgraded to direct.
	retired, e := retiredProfiles(ctx, tx, boundIDs)
	if e != nil {
		return true, e
	}
	if len(retired) > 0 {
		removed := map[string]bool{}
		for i := range c.Upstreams {
			u := &c.Upstreams[i]
			if len(u.EgressProxyIDs) > 0 {
				kept := make([]string, 0, len(u.EgressProxyIDs))
				for _, id := range u.EgressProxyIDs {
					if !retired[id] {
						kept = append(kept, id)
					}
				}
				if len(kept) == len(u.EgressProxyIDs) {
					continue
				}
				if len(kept) == 0 {
					// An empty pool would publish as direct egress; fail closed.
					removed[u.ID] = true
				} else {
					u.EgressProxyIDs = kept
				}
			} else if u.EgressProxyID != nil && retired[*u.EgressProxyID] {
				removed[u.ID] = true
			}
		}
		if len(removed) > 0 {
			if e = c.dropBound(removed); e != nil {
				return true, e
			}
		}
		if bound = c.egressIDs(); len(bound) == 0 {
			return false, nil
		}
		boundIDs = sortedIDs(bound)
	}
	declared, e := declaredFeatures(ctx, tx, instance)
	if e != nil {
		return false, e
	}
	if !containsFeature(declared, FeatureEgressProxy) {
		removed := map[string]bool{}
		for _, u := range c.Upstreams {
			if len(poolMembers(u)) > 0 {
				removed[u.ID] = true
			}
		}
		if e = c.dropBound(removed); e != nil {
			return false, e
		}
		return true, nil
	}
	// A core that does not declare the pool capability receives the equivalent
	// single-value shape, and only for a one-member pool. A larger pool is
	// omitted with its relations: publishing one member, or direct egress, would
	// silently change the administrator's routing.
	if !containsFeature(declared, FeatureEgressProxyPool) {
		dropped := map[string]bool{}
		for i := range c.Upstreams {
			members := poolMembers(c.Upstreams[i])
			switch {
			case len(members) > 1:
				dropped[c.Upstreams[i].ID] = true
			case len(members) == 1:
				id := members[0]
				c.Upstreams[i].EgressProxyIDs = nil
				c.Upstreams[i].EgressSelection = ""
				c.Upstreams[i].EgressProxyID = &id
			}
		}
		if len(dropped) > 0 {
			if e = c.dropBound(dropped); e != nil {
				return true, e
			}
			if bound = c.egressIDs(); len(bound) == 0 {
				return true, nil
			}
			boundIDs = sortedIDs(bound)
		}
	}

	rows, e := tx.Query(ctx, `select id::text,enabled,runtime_state,inbound_port from egress_proxies where id = any($1::uuid[]) and retired_at is null order by id`, boundIDs)
	if e != nil {
		return true, e
	}
	defer rows.Close()
	seen := make(map[string]bool, len(bound))
	for rows.Next() {
		var id, runtimeState string
		var enabled bool
		var port *int
		if e = rows.Scan(&id, &enabled, &runtimeState, &port); e != nil {
			return true, e
		}
		if !bound[id] {
			continue
		}
		seen[id] = true
		if port == nil {
			// A bound profile must own a port. Returning a partially bound
			// snapshot would either fail core validation or silently route to a
			// placeholder; fail closed and let reconciliation repair the invariant.
			return true, fmt.Errorf("bound egress profile %s has no inbound port", id)
		}
		c.EgressProxies = append(c.EgressProxies, egressProxy{ID: id, Endpoint: fmt.Sprintf("socks5h://%s:%d", egressSOCKS5Host, *port),
			Enabled: egressEffective(enabled, runtimeState)})
	}
	if e = rows.Err(); e != nil {
		return true, e
	}
	for id := range bound {
		if !seen[id] {
			// The foreign key prevents deleting a bound profile, so this is a
			// corrupt state. Fail closed instead of publishing a dangling binding.
			return true, fmt.Errorf("bound egress profile %s is missing", id)
		}
	}
	// The contract keys the flag on a non-empty array or any non-null binding;
	// a binding whose profile row is missing leaves neither, so the snapshot is
	// rejected by the publisher instead of published half-bound.
	if len(c.EgressProxies) > 0 || len(bound) > 0 {
		c.Features[FeatureEgressProxy] = true
	}
	for _, u := range c.Upstreams {
		if len(u.EgressProxyIDs) > 0 {
			c.Features[FeatureEgressProxyPool] = true
			break
		}
	}
	return true, nil
}

// httpCompressionSection is the capability gate for request compression. A core
// that does not declare http_compression receives neither the feature flag nor
// any per-upstream field, so it keeps the identity behaviour it was built with.
// For a declaring core every upstream carries the resolved algorithm (the
// upstream override wins, otherwise the stored global default) and the snapshot
// carries the single global level. The core never infers inheritance itself.
func (s *Snapshots) httpCompressionSection(ctx context.Context, tx pgx.Tx, instance string, c *configBody) error {
	declared, e := declaredFeatures(ctx, tx, instance)
	if e != nil {
		return e
	}
	if !containsFeature(declared, FeatureHTTPCompression) {
		for i := range c.Upstreams {
			c.Upstreams[i].RequestCompressionAlgorithm = nil
		}
		c.RequestCompressionLevel = ""
		return nil
	}
	defaults, e := store.RequestCompressionDefaultsInTx(ctx, tx)
	if e != nil {
		return e
	}
	c.Features[FeatureHTTPCompression] = true
	c.RequestCompressionLevel = defaults.Level
	for i := range c.Upstreams {
		algorithm := defaults.Algorithm
		if override := c.Upstreams[i].RequestCompressionAlgorithm; override != nil {
			algorithm = *override
		}
		c.Upstreams[i].RequestCompressionAlgorithm = &algorithm
	}
	return nil
}

// protocolSection is the capability gate for upstream wire protocols. Unlike
// egress, a non-declaring core cannot fall back to a safe default: omitting the
// field would make it speak the downstream protocol to an upstream that expects
// another one. The snapshot is therefore rejected, which the publication path
// reports as 409 unsupported_feature and which keeps that core out of traffic.
func (s *Snapshots) protocolSection(ctx context.Context, tx pgx.Tx, instance string, c *configBody) error {
	required := false
	for _, u := range c.Upstreams {
		if u.WireProtocol != nil {
			required = true
			break
		}
	}
	if !required {
		return nil
	}
	declared, e := declaredFeatures(ctx, tx, instance)
	if e != nil {
		return e
	}
	if !containsFeature(declared, FeatureProtocolConversion) {
		return fmt.Errorf("%w: %s carries wire protocols but the core does not declare %s", ErrFeature, instance, FeatureProtocolConversion)
	}
	c.Features[FeatureProtocolConversion] = true
	return nil
}

// FeatureImageAttemptBudget is the core capability that makes an upstream image
// attempt budget above 1 meaningful. It mirrors the store constant the
// management API gates the write with.
const FeatureImageAttemptBudget = store.FeatureImageAttemptBudget

// imageAttemptBudgetSection is the capability gate for the per-upstream image
// attempt budget. A core that does not declare image_attempt_budget must not
// receive a value above 1: omission means one attempt, so the field is dropped
// and the core keeps its single-attempt behaviour instead of silently ignoring
// the budget. The management API refuses to store a value above 1 while such a
// core is serving; this section covers a core that is registered but not
// serving, which the write gate does not see.
func (s *Snapshots) imageAttemptBudgetSection(ctx context.Context, tx pgx.Tx, instance string, c *configBody) error {
	declared, e := declaredFeatures(ctx, tx, instance)
	if e != nil {
		return e
	}
	if containsFeature(declared, FeatureImageAttemptBudget) {
		c.Features[FeatureImageAttemptBudget] = true
		return nil
	}
	for i := range c.Upstreams {
		c.Upstreams[i].ImageMaxAttempts = nil
	}
	return nil
}

// filterBoundUpstreams removes the upstreams a non-declaring core must not see.
func (c *configBody) filterBoundUpstreams(removed map[string]bool) []boundUpstream {
	kept := make([]boundUpstream, 0, len(c.Upstreams))
	for _, u := range c.Upstreams {
		if !removed[u.ID] {
			kept = append(kept, u)
		}
	}
	return kept
}
