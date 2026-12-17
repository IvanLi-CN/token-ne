package cores

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	featuredefs "github.com/IvanLi-CN/token-ne/server/internal/features"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/jackc/pgx/v5"
)

// fillAffinitySnapshot publishes the manual epoch and global tier thresholds
// only when the core declares conversation affinity.
func fillAffinitySnapshot(ctx context.Context, tx pgx.Tx, c *configBody) error {
	c.Features[FeatureConversationAffinity] = true
	if e := tx.QueryRow(ctx, `select coalesce((value #>> '{}')::bigint,0) from system_state where key='affinity_manual_epoch'`).Scan(&c.AffinityManualEpoch); e != nil && !errors.Is(e, pgx.ErrNoRows) {
		return e
	}
	preferences, e := store.AffinityPreferencesInTx(ctx, tx)
	if e != nil {
		return e
	}
	raw, e := json.Marshal(preferences)
	if e != nil {
		return e
	}
	c.AffinityPreferences = raw
	return nil
}

type encryptedUpstream struct {
	ID            string          `json:"id"`
	Name          string          `json:"name"`
	BaseURL       string          `json:"base_url"`
	AuthStyle     string          `json:"auth_style"`
	Enabled       bool            `json:"enabled"`
	Tier          string          `json:"tier"`
	Connect       int             `json:"connect_timeout_ms"`
	FirstByte     int             `json:"first_byte_timeout_ms"`
	Idle          int             `json:"idle_timeout_ms"`
	Attempts      *int            `json:"image_max_attempts"`
	Cipher        string          `json:"cipher"`
	Nonce         string          `json:"nonce"`
	Proxies       []string        `json:"egress_proxy_ids"`
	Selection     string          `json:"egress_selection"`
	Algorithm     *string         `json:"request_compression_algorithm"`
	Protocol      *string         `json:"wire_protocol"`
	Compatibility json.RawMessage `json:"compatibility"`
}

// Build serializes publication against other builders. PostgreSQL stores the
// revision and fingerprint, never the decrypted snapshot.
func (s *Snapshots) Build(ctx context.Context, instance string, override bool) (Snapshot, error) {
	if !UUID(instance, false) {
		return Snapshot{}, ErrInvalid
	}
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		return Snapshot{}, e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, `select pg_advisory_xact_lock(4927816042)`); e != nil {
		return Snapshot{}, e
	}
	var last generation
	e = tx.QueryRow(ctx, `select value from system_state where key='core_config_generation'`).Scan(&last)
	if e != nil && !errors.Is(e, pgx.ErrNoRows) {
		return Snapshot{}, e
	}
	// The fingerprint this instance last received. Two instances can legitimately
	// build different bodies from the same database (a core that does not declare
	// egress_proxy gets the proxy-bound upstreams removed), so a single shared
	// fingerprint would make a mixed-version fleet bump the revision on every pass:
	// A publishes, B does not match A, B publishes, A no longer matches B, forever.
	// The revision stays global and monotonic for the wire protocol; only the
	// comparison is per instance.
	var previous generation
	previousKey := "core_config_generation:" + instance
	e = tx.QueryRow(ctx, `select value from system_state where key=$1`, previousKey).Scan(&previous)
	if e != nil && !errors.Is(e, pgx.ErrNoRows) {
		return Snapshot{}, e
	}
	var min, max, protocol int
	e = tx.QueryRow(ctx, `select v.config_schema_min,v.config_schema_max,v.protocol_version from core_instances i join core_versions v on v.id=i.version_id where i.id=$1 and i.state not in ('pruned','pruning')`, instance).Scan(&min, &max, &protocol)
	if errors.Is(e, pgx.ErrNoRows) {
		return Snapshot{}, ErrUnknown
	}
	if e != nil {
		return Snapshot{}, e
	}
	if protocol != Protocol {
		return Snapshot{}, ErrCompatibility
	}
	// The instance's declared range decides the shape, so a mixed deployment keeps
	// running: older cores get the older body while the rest get the newest.
	schema, e := SchemaFor(min, max)
	if e != nil {
		return Snapshot{}, e
	}
	p := s.readPolicy(last.Policy)
	injection, e := s.streamUsageInjection(ctx, tx)
	if e != nil {
		return Snapshot{}, e
	}
	affinityEnabled, e := s.featureBool(ctx, tx, featuredefs.ConversationAffinity)
	if e != nil {
		return Snapshot{}, e
	}
	routeTraceEnabled, e := s.featureBool(ctx, tx, featuredefs.RouteTrace)
	if e != nil {
		return Snapshot{}, e
	}
	imagePublish, hideImages, declared, e := s.buildFeatureState(ctx, tx, instance, affinityEnabled, routeTraceEnabled)
	if e != nil {
		return Snapshot{}, e
	}
	imageBody, imageFirst, imageIdle, imageInspect, imageSSE := s.imageLimits()
	rejectionBudget, rejectionBurst := s.rejectionLimits()
	var hiddenModels map[string]bool
	c := configBody{Protocol: Protocol, Schema: schema, Features: map[string]bool{}, Upstreams: []boundUpstream{}, Policy: p,
		Retry: json.RawMessage(`{"max_attempts":4,"retry_statuses":[408,429,500,502,503,504],"backoff_ms":[100,300],"respect_retry_after":true,"retry_after_max_ms":2000}`),
		Limits: json.RawMessage(fmt.Sprintf(`{"max_request_body_bytes":33554432,"max_inflight":512,"per_key_max_inflight":64,"request_max_duration_ms":1800000,"shutdown_grace_ms":1800000,"precommit_buffer_bytes":262144,"nonstream_inspect_bytes":1048576,"image_max_request_body_bytes":%d,"image_first_byte_timeout_ms":%d,"image_idle_timeout_ms":%d,"image_nonstream_inspect_bytes":%d,"image_sse_event_bytes":%d}`,
			imageBody, imageFirst, imageIdle, imageInspect, imageSSE)),
		Usage: map[string]any{"endpoint": strings.TrimRight(s.BaseURL, "/") + "/internal/v1/usage/batch", "token": s.Token, "batch_max_events": 500, "queue_max_events": 10000, "rejection_budget_per_minute": rejectionBudget, "rejection_burst": rejectionBurst,
			"spool": map[string]any{"dir": s.spoolDir(), "max_bytes": int64(8589934592), "min_free_bytes": 1073741824, "max_age_hours": 24, "segment_bytes": 67108864, "fsync_interval_ms": 1000}},
	}
	for _, f := range features {
		c.Features[f] = featuresEnabled(f, injection, *p.Enabled)
	}
	allowInsecure, e := s.upstreamEgressOverride(ctx, tx)
	if e != nil {
		return Snapshot{}, e
	}
	if allowInsecure != nil {
		c.UpstreamEgress = &upstreamEgress{AllowInsecure: *allowInsecure}
		c.Features[FeatureUpstreamInsecureEgress] = true
	}
	// A non-declaring core keeps features.images=false so its snapshot stays
	// publishable, while the admission gate holds it at weight zero whenever the
	// image feature is active and it cannot serve the capability.
	c.Features[FeatureImages] = false
	if imagePublish && containsFeature(declared, FeatureImages) {
		c.Features[FeatureImages] = true
	}
	// 会话亲和是产品能力与核心声明的交集；关闭时核心完全跳过亲和路径。
	if affinityEnabled && containsFeature(declared, FeatureConversationAffinity) {
		if e = fillAffinitySnapshot(ctx, tx, &c); e != nil {
			return Snapshot{}, e
		}
	}
	applyRouteTraceFeature(&c, routeTraceEnabled, declared)
	if c.ModelRoutes, e = s.modelRoutes(ctx, tx); e != nil {
		return Snapshot{}, e
	}
	if c.UpstreamPolicies, e = s.upstreamPolicies(ctx, tx); e != nil {
		return Snapshot{}, e
	}
	if len(c.UpstreamPolicies) > 0 {
		c.Features[FeatureUpstreamModelPolicy] = true
	}
	// One database statement gives models, keys, upstreams and capabilities a single MVCC view.
	var encrypted []encryptedUpstream

	var entries []byte
	e = tx.QueryRow(ctx, `select
 (select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name,'sha256',encode(key_sha256,'hex'),'enabled',enabled,'allowed_models',allowed_models,'max_inflight',max_inflight) order by id),'[]') from downstream_api_keys where archived_at is null),
 (select coalesce(jsonb_agg(jsonb_build_object('model_id',model_id,'enabled',enabled,'kind',kind,'shutdown_date',to_char(shutdown_date,'YYYY-MM-DD'),
  'created_at',extract(epoch from created_at)::bigint,
  'billing',jsonb_build_object('input_usd_per_mtok',input_usd_per_mtok,'cached_input_usd_per_mtok',cached_input_usd_per_mtok,'output_usd_per_mtok',output_usd_per_mtok)) order by model_id),'[]') from models where archived_at is null),
	 (select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name,'base_url',base_url,'auth_style',auth_style,'enabled',enabled,'tier',tier,'connect_timeout_ms',connect_timeout_ms,'first_byte_timeout_ms',first_byte_timeout_ms,'idle_timeout_ms',idle_timeout_ms,'image_max_attempts',image_max_attempts,'egress_proxy_ids',(select coalesce(jsonb_agg(b.proxy_id::text order by b.proxy_id),'[]'::jsonb) from upstream_egress_proxies b where b.upstream_id=upstreams.id),'egress_selection',egress_selection,'request_compression_algorithm',request_compression_algorithm,'wire_protocol',wire_protocol,'compatibility',compatibility,
  'cipher',encode(api_key_ciphertext,'base64'),'nonce',encode(api_key_nonce,'base64')) order by id),'[]') from upstreams where archived_at is null),
 (select coalesce(jsonb_agg(jsonb_build_object('upstream_id',m.upstream_id,'model_id',m.model_id,'upstream_model_id',m.upstream_model_id,'enabled',coalesce(m.tier,u.tier) in ('primary','standard','last_resort'),'tier',m.tier) order by m.upstream_id,m.upstream_model_id,m.model_id),'[]') from upstream_models m join upstreams u on u.id=m.upstream_id join models lm on lm.model_id=m.model_id and lm.archived_at is null where u.archived_at is null and m.archived_at is null)`).Scan(&c.Keys, &c.Models, &entries, &c.Capabilities)
	if e != nil {
		return Snapshot{}, e
	}
	if e = json.Unmarshal(entries, &encrypted); e != nil {
		return Snapshot{}, errors.New("invalid stored upstream data")
	}
	var bindingGated bool
	c.Capabilities, bindingGated, e = applyBindingTierCompatibility(c.Capabilities, encrypted, schema)
	if e != nil {
		return Snapshot{}, e
	}
	imageActive := imagePublish
	if imageActive {
		imageActive, e = hasEnabledImageModel(c.Models)
		if e != nil {
			return Snapshot{}, e
		}
	}
	if hideImages {
		c.Models, hiddenModels, e = hideEnabledImageModels(c.Models)
		if e != nil {
			return Snapshot{}, e
		}
	}
	if len(hiddenModels) > 0 {
		c.ModelRoutes = filterRoutes(c.ModelRoutes, hiddenModels)
	}
	if len(c.ModelRoutes) > 0 {
		c.Features[FeatureModelNameRouting] = true
	}
	var tierGated bool
	c.Upstreams, tierGated, e = s.decryptUpstreams(encrypted, schema)
	if e != nil {
		return Snapshot{}, e
	}
	tierGated = tierGated || bindingGated
	if e = s.compatibilitySection(ctx, tx, instance, &c); e != nil {
		return Snapshot{}, e
	}
	proxyBound, e := s.egressSection(ctx, tx, instance, &c)
	if e != nil {
		return Snapshot{}, e
	}
	if e = s.httpCompressionSection(ctx, tx, instance, &c); e != nil {
		return Snapshot{}, e
	}
	if e = s.imageAttemptBudgetSection(ctx, tx, instance, &c); e != nil {
		return Snapshot{}, e
	}
	if e = s.protocolSection(ctx, tx, instance, &c); e != nil {
		return Snapshot{}, e
	}
	c.Models, c.Keys, c.Capabilities, e = filterConfig(c.Models, c.Keys, c.Capabilities)
	if e != nil {
		return Snapshot{}, e
	}
	raw, e := json.Marshal(c)
	if e != nil {
		return Snapshot{}, e
	}
	if !override {
		if e = s.admitSnapshot(ctx, tx, instance, raw); e != nil {
			return Snapshot{}, e
		}
	}
	fingerprint := Hash(raw)
	if previous.Hash != fingerprint {
		previous = generation{Revision: last.Revision + 1, Hash: fingerprint, IssuedAt: time.Now().UTC(), Policy: p}
		// The shared counter advances with the instance that caused the bump.
		last = previous
	}
	c.Instance, c.Revision, c.IssuedAt, c.AllowUnsigned = instance, previous.Revision, previous.IssuedAt, override
	if schema == 1 {
		// A schema 1 core cannot decode position, upstream_model_id or the absence of
		// the old naming fields. Rendering the older shape keeps that core serving
		// models and upstreams during a rolling upgrade.
		//
		// Routing and policy are deliberately dropped rather than translated. The two
		// generations resolve the same rules differently — v1 puts every exact rule
		// ahead of every Glob and reads upstream_id as a candidate filter, v2 tries
		// scopes in order — so a translated rule set would route some requests to a
		// different model on the old core than on the new one. A name that no longer
		// resolves fails with 404, which is visible and reversible; a silently
		// different model is not.
		if e = renderSchemaOne(&c); e != nil {
			return Snapshot{}, e
		}
	}
	raw, e = json.Marshal(c)
	if e != nil {
		return Snapshot{}, e
	}
	// The publisher applies the same second-phase semantics the core enforces;
	// a builder regression must fail here instead of being sent to a core that
	// refuses it.
	if e = ValidateSnapshot(raw); e != nil {
		return Snapshot{}, e
	}
	if len(raw) > MaxSnapshot {
		return Snapshot{}, fmt.Errorf("%w: snapshot exceeds 8 MiB", ErrInvalid)
	}
	result := Snapshot{Revision: c.Revision, Hash: Hash(raw), Body: raw, Schema: schema, ProxyBound: proxyBound, ImagesEnabled: imageActive, TierGated: tierGated, CompatibilityGated: c.compatibilityGated}
	if override {
		return result, nil
	}
	if s.SigningKey != "" && s.SignatureMode != "off" {
		result.Signature = "sha256=" + auth.Sign([]byte(s.SigningKey), string(raw))
	}
	if _, e = tx.Exec(ctx, `insert into system_state(key,value) values('core_config_generation',$1)
 on conflict(key) do update set value=excluded.value, updated_at=now() where system_state.value is distinct from excluded.value`, last); e != nil {
		return Snapshot{}, e
	}
	if _, e = tx.Exec(ctx, `insert into system_state(key,value) values($1,$2)
 on conflict(key) do update set value=excluded.value, updated_at=now() where system_state.value is distinct from excluded.value`, previousKey, previous); e != nil {
		return Snapshot{}, e
	}
	tag, e := tx.Exec(ctx, `update core_instances set config_revision_desired=$2,config_hash_desired=$3 where id=$1 and state not in ('pruned','pruning')`, instance, result.Revision, result.Hash)
	if e != nil {
		return Snapshot{}, e
	}
	if tag.RowsAffected() != 1 {
		return Snapshot{}, ErrUnknown
	}
	return result, tx.Commit(ctx)
}

// applyBindingTierCompatibility projects the binding tier into the shape the
// target core understands. Schema 4 keeps the nullable tier; older readers get
// enabled derived from the effective tier and no tier key. When the effective
// tier would route differently from what the older reader can express, the
// snapshot is gated instead of silently changing traffic.
func applyBindingTierCompatibility(raw json.RawMessage, upstreams []encryptedUpstream, schema int) (json.RawMessage, bool, error) {
	if len(raw) == 0 {
		return raw, false, nil
	}
	var items []map[string]json.RawMessage
	if e := json.Unmarshal(raw, &items); e != nil {
		return nil, false, errors.New("invalid stored capability data")
	}
	tiers := make(map[string]string, len(upstreams))
	for _, u := range upstreams {
		tier := u.Tier
		if tier == "" {
			if u.Enabled {
				tier = store.TierStandard
			} else {
				tier = store.TierDisabled
			}
		}
		tiers[u.ID] = tier
	}
	gated := false
	for _, item := range items {
		var upstreamID string
		_ = json.Unmarshal(item["upstream_id"], &upstreamID)
		var tier *string
		if rawTier, ok := item["tier"]; ok {
			_ = json.Unmarshal(rawTier, &tier)
		}
		upstreamTier := tiers[upstreamID]
		effective := store.BindingTier(upstreamTier, tier)
		switch {
		case schema >= 4:
			// The SQL always projects tier; a missing key must fail validation.
		case schema == 3:
			if tier != nil && store.TierRoutable(*tier) && *tier != upstreamTier {
				gated = true
			}
			delete(item, "tier")
		default:
			if upstreamTier != store.TierStandard && upstreamTier != store.TierDisabled {
				gated = true
			}
			if tier != nil && store.TierRoutable(*tier) && (*tier != store.TierStandard || !store.TierRoutable(upstreamTier)) {
				gated = true
			}
			delete(item, "tier")
		}
		if store.TierRoutable(effective) {
			item["enabled"] = json.RawMessage("true")
		} else {
			item["enabled"] = json.RawMessage("false")
		}
	}
	out, e := json.Marshal(items)
	return out, gated, e
}

// decryptUpstreams keeps the per-upstream decryption and tier projection out of
// Build; the helper preserves the schema-one tier gate and the original error
// messages so a bad credential still fails publication.
func (s *Snapshots) decryptUpstreams(encrypted []encryptedUpstream, schema int) ([]boundUpstream, bool, error) {
	upstreams := []boundUpstream{}
	tierGated := false
	for _, v := range encrypted {
		ciphertext, e := base64.StdEncoding.DecodeString(v.Cipher)
		if e != nil {
			return nil, false, errors.New("invalid encrypted upstream credential")
		}
		nonce, e := base64.StdEncoding.DecodeString(v.Nonce)
		if e != nil {
			return nil, false, errors.New("invalid encrypted upstream nonce")
		}
		key, e := auth.Decrypt(s.Master, ciphertext, nonce)
		if e != nil {
			return nil, false, errors.New("decrypt core upstream credential")
		}
		tier := v.Tier
		if tier == "" {
			if v.Enabled {
				tier = store.TierStandard
			} else {
				tier = store.TierDisabled
			}
		}
		var publishedTier *string
		if schema >= 3 {
			value := tier
			publishedTier = &value
		} else if tier != store.TierStandard && tier != store.TierDisabled {
			tierGated = true
		}
		upstreams = append(upstreams, boundUpstream{
			upstream:                    upstream{ID: v.ID, Name: v.Name, BaseURL: normalizeSnapshotUpstreamBaseURL(v.BaseURL), AuthStyle: v.AuthStyle, Key: key, Enabled: store.TierRoutable(tier), Tier: publishedTier, Connect: v.Connect, FirstByte: v.FirstByte, Idle: v.Idle, ImageMaxAttempts: v.Attempts, WireProtocol: v.Protocol, Compatibility: store.NormalizeCompatibility(v.Compatibility)},
			EgressProxyIDs:              v.Proxies,
			EgressSelection:             v.Selection,
			RequestCompressionAlgorithm: v.Algorithm,
		})
	}
	return upstreams, tierGated, nil
}

func needsDeclaredFeatures(image, affinity, routeTrace bool) bool {
	return image || affinity || routeTrace
}

func (s *Snapshots) buildFeatureState(ctx context.Context, tx pgx.Tx, instance string, affinity, routeTrace bool) (bool, bool, []string, error) {
	imagePublish, hideImages, err := s.imageFeature(ctx, tx)
	if err != nil {
		return false, false, nil, err
	}
	var declared []string
	if needsDeclaredFeatures(imagePublish, affinity, routeTrace) {
		declared, err = declaredFeatures(ctx, tx, instance)
		if err != nil {
			return false, false, nil, err
		}
	}
	return imagePublish, hideImages, declared, nil
}

func applyRouteTraceFeature(c *configBody, enabled bool, declared []string) {
	if enabled && containsFeature(declared, FeatureRouteTrace) {
		c.Features[FeatureRouteTrace] = true
	}
}
