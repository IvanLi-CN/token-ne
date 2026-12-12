package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/google/uuid"
)

type fakeRepo struct {
	store.Repository
	admin             store.Admin
	authSettings      store.AuthSettings
	authSettingsFound bool
	oidcBinding       *store.OIDCBinding
	authFlows         []store.AuthFlow
	models            map[string]store.Model
	upstreams         map[string]store.Upstream
	revisions         map[string]int64
	trash             map[string]store.UpstreamTrash
	keys              map[string]store.Key
	systemKeys        map[string]store.SystemAPIKey
	audits            []store.Audit
	pingErr           error
	deleteErr         error
	saveErr           error
	restoreErr        error
	saveModelErr      error
	lastSavedModel    *store.Model
	ingestFn          func(context.Context, usage.Batch) (usage.Result, error)
	requests          []store.RequestSummary
	requestFilter     store.RequestFilter
	overview          store.UsageOverview
	points            []store.UsagePoint
	groups            []store.UsageGroup
	sources           []store.UsageSource
	breakdownGroup    string
	rollupLimit       int
	overviewRaw       int
	overviewRollup    int
	timeseriesRaw     int
	timeseriesRollup  int
	breakdownRaw      int
	breakdownRollup   int
	queryErr          error
	injection         *bool
	upstreamEgress    *bool
	compression       *store.RequestCompressionDefaults
	affinity          *store.AffinityPreferences
	businessTimezone  string
	featureStates     map[string]store.FeatureState
	coreFeatures      map[string]bool
	purgeErr          error
}

func (f *fakeRepo) Ping(context.Context) error { return f.pingErr }

func (f *fakeRepo) BusinessTimezone(context.Context) (string, bool, error) {
	if f.businessTimezone == "" {
		return "", false, nil
	}
	return f.businessTimezone, true, nil
}

func (f *fakeRepo) SetBusinessTimezone(_ context.Context, name string, a store.Audit) error {
	f.businessTimezone = name
	a.Created = time.Now().UTC()
	f.audits = append(f.audits, a)
	return nil
}

func (f *fakeRepo) StreamUsageInjection(context.Context) (bool, error) {
	if f.injection == nil {
		return false, store.ErrNotFound
	}
	return *f.injection, nil
}

func (f *fakeRepo) UpstreamEgress(context.Context) (bool, bool, error) {
	if f.upstreamEgress == nil {
		return false, false, nil
	}
	return *f.upstreamEgress, true, nil
}

func (f *fakeRepo) SetUpstreamEgress(ctx context.Context, allow *bool, a store.Audit, check func([]store.Upstream) ([]store.UpstreamEgressConflict, error)) ([]store.UpstreamEgressConflict, error) {
	if check != nil {
		rows, err := f.Upstreams(ctx)
		if err != nil {
			return nil, err
		}
		conflicts, err := check(rows)
		if err != nil || len(conflicts) > 0 {
			return conflicts, err
		}
	}
	f.upstreamEgress = allow
	a.Created = time.Now().UTC()
	f.audits = append(f.audits, a)
	return nil, nil
}

// coreFeatures is the fake fleet declaration used by the wire-protocol gate.
// A missing feature reads as declared so unrelated handler tests keep working.
func (f *fakeRepo) ServingCoresDeclare(_ context.Context, feature string) (bool, error) {
	declared, ok := f.coreFeatures[feature]
	return !ok || declared, nil
}

func (f *fakeRepo) SetStreamUsageInjection(_ context.Context, enabled bool, a store.Audit) error {
	f.injection = &enabled
	a.Created = time.Now().UTC()
	f.audits = append(f.audits, a)
	return nil
}

func (f *fakeRepo) SetDataPlaneSettings(_ context.Context, enabled bool, algorithm, level *string, affinityLastResort, affinityStandard *int64, a store.Audit) error {
	f.injection = &enabled
	compression := store.DefaultRequestCompressionDefaults()
	if f.compression != nil {
		compression = *f.compression
	}
	if algorithm != nil {
		compression.Algorithm = *algorithm
	}
	if level != nil {
		compression.Level = *level
	}
	f.compression = &compression
	affinity := store.DefaultAffinityPreferences()
	if f.affinity != nil {
		affinity = *f.affinity
	}
	if affinityLastResort != nil {
		affinity.LastResortMaxContextTokens = *affinityLastResort
	}
	if affinityStandard != nil {
		affinity.StandardMaxContextTokens = *affinityStandard
	}
	f.affinity = &affinity
	a.Created = time.Now().UTC()
	f.audits = append(f.audits, a)
	return nil
}

func (f *fakeRepo) AffinityPreferences(context.Context) (store.AffinityPreferences, error) {
	if f.affinity == nil {
		return store.DefaultAffinityPreferences(), nil
	}
	return *f.affinity, nil
}

func (f *fakeRepo) RequestCompressionDefaults(context.Context) (store.RequestCompressionDefaults, error) {
	if f.compression == nil {
		return store.DefaultRequestCompressionDefaults(), nil
	}
	return *f.compression, nil
}

func (f *fakeRepo) SetRequestCompressionDefaults(_ context.Context, d store.RequestCompressionDefaults, a store.Audit) error {
	f.compression = &d
	a.Created = time.Now().UTC()
	f.audits = append(f.audits, a)
	return nil
}

func (f *fakeRepo) FeatureStates(context.Context) (map[string]store.FeatureState, error) {
	out := make(map[string]store.FeatureState, len(f.featureStates))
	for key, state := range f.featureStates {
		out[key] = state
	}
	return out, nil
}

func (f *fakeRepo) SetFeatureState(_ context.Context, key string, value json.RawMessage, expected int64, updatedBy string, a store.Audit) (store.FeatureState, error) {
	current, ok := f.featureStates[key]
	if expected != current.Revision {
		return store.FeatureState{}, store.ErrConflict
	}
	if !ok {
		current = store.FeatureState{Key: key, Revision: 0}
	}
	current.Value = append(json.RawMessage(nil), value...)
	current.Revision++
	current.UpdatedAt = time.Now().UTC()
	current.UpdatedBy = &updatedBy
	if f.featureStates == nil {
		f.featureStates = map[string]store.FeatureState{}
	}
	f.featureStates[key] = current
	a.Created = time.Now().UTC()
	f.audits = append(f.audits, a)
	return current, nil
}
func (f *fakeRepo) IngestUsage(ctx context.Context, b usage.Batch) (usage.Result, error) {
	if f.ingestFn != nil {
		return f.ingestFn(ctx, b)
	}
	return usage.Result{}, nil
}
func (f *fakeRepo) UsageOverview(context.Context, store.UsageRange) (store.UsageOverview, error) {
	f.overviewRaw++
	return f.overview, f.queryErr
}
func (f *fakeRepo) UsageOverviewRollup(context.Context, store.UsageRange) (store.UsageOverview, error) {
	f.overviewRollup++
	return f.overview, f.queryErr
}
func (f *fakeRepo) UsageTimeseries(context.Context, store.UsageRange, string) ([]store.UsagePoint, error) {
	f.timeseriesRaw++
	return append([]store.UsagePoint{}, f.points...), f.queryErr
}
func (f *fakeRepo) UsageTimeseriesRollup(context.Context, store.UsageRange, string) ([]store.UsagePoint, error) {
	f.timeseriesRollup++
	return append([]store.UsagePoint{}, f.points...), f.queryErr
}
func (f *fakeRepo) UsageBreakdown(_ context.Context, _ store.UsageRange, group string) ([]store.UsageGroup, error) {
	f.breakdownGroup, f.breakdownRaw = group, f.breakdownRaw+1
	return append([]store.UsageGroup{}, f.groups...), f.queryErr
}
func (f *fakeRepo) UsageBreakdownRollup(_ context.Context, _ store.UsageRange, group string) ([]store.UsageGroup, error) {
	f.breakdownGroup, f.breakdownRollup = group, f.breakdownRollup+1
	return append([]store.UsageGroup{}, f.groups...), f.queryErr
}
func (f *fakeRepo) UsageRollupBreakdown(_ context.Context, _ store.UsageRange, group string, limit int) ([]store.UsageGroup, error) {
	f.breakdownGroup, f.rollupLimit = group, limit
	return append([]store.UsageGroup{}, f.groups...), f.queryErr
}
func (f *fakeRepo) UsageSources(context.Context) ([]store.UsageSource, error) {
	return append([]store.UsageSource{}, f.sources...), f.queryErr
}
func (f *fakeRepo) UsageRequests(_ context.Context, q store.RequestFilter) ([]store.RequestSummary, error) {
	f.requestFilter = q
	if f.queryErr != nil {
		return nil, f.queryErr
	}
	out := append([]store.RequestSummary{}, f.requests...)
	if q.Cursor != nil {
		filtered := out[:0]
		for _, row := range out {
			if row.OccurredAt.Before(q.Cursor.Time) || row.OccurredAt.Equal(q.Cursor.Time) && row.EventID < q.Cursor.ID {
				filtered = append(filtered, row)
			}
		}
		out = filtered
	}
	if len(out) > q.Limit {
		out = out[:q.Limit]
	}
	return out, nil
}
func (f *fakeRepo) UsageRequest(context.Context, string) (store.RequestDetail, error) {
	return store.RequestDetail{}, store.ErrNotFound
}
func (f *fakeRepo) AdminByID(_ context.Context, id string) (store.Admin, error) {
	if id != f.admin.ID {
		return store.Admin{}, store.ErrNotFound
	}
	return f.admin, nil
}
func (f *fakeRepo) AdminByUsername(_ context.Context, name string) (store.Admin, error) {
	if name != f.admin.Username {
		return store.Admin{}, store.ErrNotFound
	}
	return f.admin, nil
}
func (f *fakeRepo) InvalidateSession(_ context.Context, id string, a store.Audit) error {
	f.admin.SessionVersion++
	f.audits = append(f.audits, a)
	return nil
}
func (f *fakeRepo) Models(context.Context) ([]store.Model, error) {
	out := []store.Model{}
	for _, m := range f.models {
		if m.ArchivedAt != nil {
			continue
		}
		out = append(out, m)
	}
	return out, nil
}
func (f *fakeRepo) Model(_ context.Context, id string) (store.Model, error) {
	m, ok := f.models[id]
	if !ok || m.ArchivedAt != nil {
		return m, store.ErrNotFound
	}
	return m, nil
}
func (f *fakeRepo) ModelIncludingArchived(_ context.Context, id string) (store.Model, error) {
	m, ok := f.models[id]
	if !ok {
		return m, store.ErrNotFound
	}
	return m, nil
}
func (f *fakeRepo) SaveModelWithLedger(ctx context.Context, m store.Model, create bool, ledgerID *string, a store.Audit) (store.Model, error) {
	out, err := f.SaveModel(ctx, m, create, a)
	if err != nil || ledgerID == nil {
		return out, err
	}
	out.PriceLedgerID = ledgerID
	return out, nil
}

func (f *fakeRepo) SaveModel(_ context.Context, m store.Model, create bool, a store.Audit) (store.Model, error) {
	if f.saveModelErr != nil {
		return m, f.saveModelErr
	}
	if existing, ok := f.models[m.ID]; ok {
		if create {
			if existing.ArchivedAt == nil {
				return m, store.ErrConflict
			}
			m.Created = existing.Created
			m.ArchivedAt, m.ArchivedBy, m.ArchiveReason = nil, nil, nil
		}
	}
	if m.Created.IsZero() {
		m.Created = time.Now().UTC()
	}
	m.Updated = m.Created
	if m.BillingState == nil {
		m.BillingState = &store.PriceRevisionState{
			Source: "manual", PriceRevisionID: uuid.NewString(),
			RevisionCreatedAt: m.Created, UpdatedAt: m.Created,
		}
	}
	f.models[m.ID] = m
	f.lastSavedModel = &m
	f.audits = append(f.audits, a)
	return m, nil
}
func (f *fakeRepo) ArchiveModel(_ context.Context, id string, reason *string, a store.Audit) (store.Model, error) {
	if f.deleteErr != nil {
		return store.Model{}, f.deleteErr
	}
	m, ok := f.models[id]
	if !ok {
		return m, store.ErrNotFound
	}
	if m.ArchivedAt == nil {
		now := time.Now().UTC()
		actor := a.Actor
		m.ArchivedAt, m.ArchivedBy, m.ArchiveReason = &now, &actor, reason
		f.models[id] = m
	}
	f.audits = append(f.audits, a)
	return m, nil
}
func (f *fakeRepo) RestoreModel(_ context.Context, id string, _ *string, a store.Audit) (store.Model, error) {
	if f.deleteErr != nil {
		return store.Model{}, f.deleteErr
	}
	m, ok := f.models[id]
	if !ok {
		return m, store.ErrNotFound
	}
	if m.ArchivedAt == nil {
		return m, store.ErrConflict
	}
	m.ArchivedAt, m.ArchivedBy, m.ArchiveReason = nil, nil, nil
	f.models[id] = m
	f.audits = append(f.audits, a)
	return m, nil
}
func (f *fakeRepo) PurgeModel(_ context.Context, id string, _ *string, a store.Audit) error {
	if f.deleteErr != nil {
		return f.deleteErr
	}
	m, ok := f.models[id]
	if !ok {
		return store.ErrNotFound
	}
	if m.ArchivedAt == nil {
		return store.ErrConflict
	}
	delete(f.models, id)
	f.audits = append(f.audits, a)
	return nil
}
func (f *fakeRepo) Upstreams(ctx context.Context) ([]store.Upstream, error) {
	return f.UpstreamsByState(ctx, store.UpstreamStateActive)
}
func (f *fakeRepo) UpstreamsByState(_ context.Context, state string) ([]store.Upstream, error) {
	if state == "" {
		state = store.UpstreamStateActive
	}
	if state != store.UpstreamStateActive && state != store.UpstreamStateArchived && state != store.UpstreamStateAll {
		return nil, &store.FieldError{Path: "state", Reason: "must be active, archived or all", Kind: store.ErrReference}
	}
	out := []store.Upstream{}
	for _, u := range f.upstreams {
		archived := u.ArchivedAt != nil
		if state == store.UpstreamStateActive && archived || state == store.UpstreamStateArchived && !archived {
			continue
		}
		out = append(out, u)
	}
	return out, nil
}
func (f *fakeRepo) UpstreamNames(_ context.Context, ids []string) ([]store.UpstreamName, error) {
	out := make([]store.UpstreamName, 0, len(ids))
	for _, id := range ids {
		if u, ok := f.upstreams[id]; ok && u.ArchivedAt == nil {
			out = append(out, store.UpstreamName{ID: id, Name: u.Name})
		}
	}
	return out, nil
}
func (f *fakeRepo) ArchivedUpstreams(_ context.Context) ([]store.UpstreamTrash, error) {
	out := []store.UpstreamTrash{}
	for _, u := range f.upstreams {
		if u.ArchivedAt == nil {
			continue
		}
		item, ok := f.trash[u.ID]
		if !ok {
			item = store.UpstreamTrash{Upstream: u}
		} else {
			item.Upstream = u
		}
		out = append(out, item)
	}
	return out, nil
}
func (f *fakeRepo) Upstream(_ context.Context, id string) (store.Upstream, error) {
	u, ok := f.upstreams[id]
	if !ok || u.ArchivedAt != nil {
		return store.Upstream{}, store.ErrNotFound
	}
	return u, nil
}
func (f *fakeRepo) UpstreamIncludingArchived(_ context.Context, id string) (store.Upstream, error) {
	u, ok := f.upstreams[id]
	if !ok {
		return u, store.ErrNotFound
	}
	return u, nil
}

func fakeUpstreamAudit(reason *string, before store.Upstream) json.RawMessage {
	payload := map[string]any{"before": before}
	if reason != nil {
		payload["reason"] = *reason
	}
	raw, _ := json.Marshal(payload)
	return raw
}

func (f *fakeRepo) ArchiveUpstream(_ context.Context, id string, reason *string, a store.Audit) (store.Upstream, error) {
	u, ok := f.upstreams[id]
	if !ok {
		return store.Upstream{}, store.ErrNotFound
	}
	a.Payload = fakeUpstreamAudit(reason, u)
	if u.ArchivedAt == nil {
		now := time.Now().UTC()
		u.ArchivedAt, u.ArchivedBy, u.ArchiveReason = &now, &a.Actor, reason
		f.upstreams[id] = u
	}
	f.audits = append(f.audits, a)
	return u, nil
}

func (f *fakeRepo) RestoreUpstream(_ context.Context, id string, reason *string, a store.Audit, _ bool) (store.Upstream, error) {
	if f.restoreErr != nil {
		return store.Upstream{}, f.restoreErr
	}
	u, ok := f.upstreams[id]
	if !ok {
		return store.Upstream{}, store.ErrNotFound
	}
	a.Payload = fakeUpstreamAudit(reason, u)
	if u.ArchivedAt == nil {
		return store.Upstream{}, store.ErrConflict
	}
	u.ArchivedAt, u.ArchivedBy, u.ArchiveReason = nil, nil, nil
	f.upstreams[id] = u
	f.audits = append(f.audits, a)
	return u, nil
}

func (f *fakeRepo) PurgeUpstream(_ context.Context, id string, reason *string, a store.Audit) error {
	u, ok := f.upstreams[id]
	if !ok {
		return store.ErrNotFound
	}
	a.Payload = fakeUpstreamAudit(reason, u)
	if u.ArchivedAt == nil {
		return store.ErrConflict
	}
	if f.purgeErr != nil {
		return f.purgeErr
	}
	delete(f.upstreams, id)
	f.audits = append(f.audits, a)
	return nil
}
func (f *fakeRepo) SaveUpstream(_ context.Context, u store.Upstream, create bool, a store.Audit, _ bool) (store.Upstream, error) {
	if f.saveErr != nil {
		return store.Upstream{}, f.saveErr
	}
	if u.Source.Type == "" {
		u.Source = store.UpstreamSource{Type: "manual"}
	}
	u.Created = time.Now().UTC()
	u.Updated = u.Created
	if f.revisions == nil {
		f.revisions = map[string]int64{}
	}
	if f.revisions[u.ID] == 0 {
		f.revisions[u.ID] = 1
	}
	f.upstreams[u.ID] = u
	f.audits = append(f.audits, a)
	return u, nil
}

func (f *fakeRepo) SetBindingTier(_ context.Context, upstreamID, modelID string, tier *string, expected int64, a store.Audit) (store.Upstream, error) {
	u, ok := f.upstreams[upstreamID]
	if !ok || u.ArchivedAt != nil {
		return store.Upstream{}, store.ErrNotFound
	}
	if expected != f.revisions[upstreamID] {
		return store.Upstream{}, store.ErrCapabilitiesRevisionStale
	}
	found := false
	for i := range u.Models {
		if u.Models[i].ModelID == modelID {
			u.Models[i].Tier = tier
			found = true
			break
		}
	}
	if !found {
		return store.Upstream{}, store.ErrNotFound
	}
	f.revisions[upstreamID]++
	f.upstreams[upstreamID] = u
	f.audits = append(f.audits, a)
	return u, nil
}

func (f *fakeRepo) SystemAPIKeys(context.Context) ([]store.SystemAPIKey, error) {
	out := []store.SystemAPIKey{}
	for _, k := range f.systemKeys {
		k.Plaintext = ""
		out = append(out, k)
	}
	return out, nil
}

func (f *fakeRepo) SystemAPIKeyByHash(_ context.Context, hash []byte) (store.SystemAPIKey, error) {
	for _, k := range f.systemKeys {
		if k.Revoked == nil && bytes.Equal(k.Hash, hash) {
			k.Plaintext = ""
			return k, nil
		}
	}
	return store.SystemAPIKey{}, store.ErrNotFound
}

func (f *fakeRepo) SaveSystemAPIKey(_ context.Context, k store.SystemAPIKey, create bool, a store.Audit) (store.SystemAPIKey, error) {
	if create {
		k.Created = time.Now().UTC()
	}
	if f.systemKeys == nil {
		f.systemKeys = map[string]store.SystemAPIKey{}
	}
	f.systemKeys[k.ID] = k
	f.audits = append(f.audits, a)
	return k, nil
}

func (f *fakeRepo) RevokeSystemAPIKey(_ context.Context, id string, a store.Audit) error {
	k, ok := f.systemKeys[id]
	if !ok {
		return store.ErrNotFound
	}
	if k.Revoked == nil {
		now := time.Now().UTC()
		k.Revoked = &now
		f.systemKeys[id] = k
	}
	f.audits = append(f.audits, a)
	return nil
}

func (f *fakeRepo) TouchSystemAPIKey(_ context.Context, id string) error {
	k, ok := f.systemKeys[id]
	if !ok {
		return store.ErrNotFound
	}
	now := time.Now().UTC()
	k.LastUsed = &now
	f.systemKeys[id] = k
	return nil
}

func (f *fakeRepo) SaveUpstreamPhaseTwo(ctx context.Context, u store.Upstream, _ int64, a store.Audit, defaultAllowInsecure bool) (store.Upstream, int64, error) {
	v, err := f.SaveUpstream(ctx, u, false, a, defaultAllowInsecure)
	return v, 1, err
}

func (f *fakeRepo) CapabilitiesRevisions(_ context.Context, ids []string) (map[string]int64, error) {
	out := make(map[string]int64, len(ids))
	for _, id := range ids {
		if revision, ok := f.revisions[id]; ok {
			out[id] = revision
		} else {
			out[id] = 1
		}
	}
	return out, nil
}
func (f *fakeRepo) Keys(context.Context) ([]store.Key, error) {
	out := []store.Key{}
	for _, k := range f.keys {
		if k.ArchivedAt != nil {
			continue
		}
		k.Plaintext = ""
		out = append(out, k)
	}
	return out, nil
}
func (f *fakeRepo) Key(_ context.Context, id string) (store.Key, error) {
	k, ok := f.keys[id]
	if !ok || k.ArchivedAt != nil {
		return k, store.ErrNotFound
	}
	k.Plaintext = ""
	return k, nil
}
func (f *fakeRepo) KeyIncludingArchived(_ context.Context, id string) (store.Key, error) {
	k, ok := f.keys[id]
	if !ok {
		return k, store.ErrNotFound
	}
	k.Plaintext = ""
	return k, nil
}
func (f *fakeRepo) SaveKey(_ context.Context, k store.Key, create bool, a store.Audit) (store.Key, error) {
	if create {
		k.Created = time.Now().UTC()
	}
	f.keys[k.ID] = k
	f.audits = append(f.audits, a)
	return k, nil
}
func (f *fakeRepo) ArchiveKey(_ context.Context, id string, reason *string, a store.Audit) (store.Key, error) {
	if f.deleteErr != nil {
		return store.Key{}, f.deleteErr
	}
	k, ok := f.keys[id]
	if !ok {
		return k, store.ErrNotFound
	}
	if k.ArchivedAt == nil {
		now := time.Now().UTC()
		actor := a.Actor
		k.ArchivedAt, k.ArchivedBy, k.ArchiveReason = &now, &actor, reason
		f.keys[id] = k
	}
	k.Plaintext = ""
	f.audits = append(f.audits, a)
	return k, nil
}
func (f *fakeRepo) RestoreKey(_ context.Context, id string, _ *string, a store.Audit) (store.Key, error) {
	if f.deleteErr != nil {
		return store.Key{}, f.deleteErr
	}
	k, ok := f.keys[id]
	if !ok {
		return k, store.ErrNotFound
	}
	if k.ArchivedAt == nil {
		return k, store.ErrConflict
	}
	k.ArchivedAt, k.ArchivedBy, k.ArchiveReason = nil, nil, nil
	k.Plaintext = ""
	f.keys[id] = k
	f.audits = append(f.audits, a)
	return k, nil
}
func (f *fakeRepo) PurgeKey(_ context.Context, id string, _ *string, a store.Audit) error {
	if f.deleteErr != nil {
		return f.deleteErr
	}
	k, ok := f.keys[id]
	if !ok {
		return store.ErrNotFound
	}
	if k.ArchivedAt == nil {
		return store.ErrConflict
	}
	delete(f.keys, id)
	f.audits = append(f.audits, a)
	return nil
}
func (f *fakeRepo) Delete(_ context.Context, kind, id string, a store.Audit) error {
	if f.deleteErr != nil {
		return f.deleteErr
	}
	switch kind {
	case "model":
		delete(f.models, id)
	case "upstream":
		delete(f.upstreams, id)
	case "downstream_key":
		delete(f.keys, id)
	}
	f.audits = append(f.audits, a)
	return nil
}
func (f *fakeRepo) RecordAudit(_ context.Context, a store.Audit) error {
	a.Created = time.Now().UTC()
	f.audits = append(f.audits, a)
	return nil
}
func (f *fakeRepo) Audits(_ context.Context, c *store.Cursor, limit int) ([]store.Audit, error) {
	return f.audits, nil
}
func (f *fakeRepo) AuthSettings(context.Context) (store.AuthSettings, error) {
	if !f.authSettingsFound {
		return store.AuthSettings{}, store.ErrNotFound
	}
	return f.authSettings, nil
}
func (f *fakeRepo) SaveAuthSettings(_ context.Context, v store.AuthSettings, expected int64, clearBinding bool, bumpAdminID string, a store.Audit) (store.AuthSettings, error) {
	if f.authSettingsFound {
		if expected != f.authSettings.Revision {
			return store.AuthSettings{}, store.ErrConflict
		}
		v.Revision = f.authSettings.Revision + 1
	} else {
		if expected != 0 {
			return store.AuthSettings{}, store.ErrConflict
		}
		v.Revision = 1
	}
	f.authSettings = v
	f.authSettingsFound = true
	if clearBinding {
		f.oidcBinding = nil
	}
	if bumpAdminID != "" {
		f.admin.SessionVersion++
	}
	f.audits = append(f.audits, a)
	return v, nil
}
func (f *fakeRepo) OIDCBinding(_ context.Context, adminID string) (store.OIDCBinding, error) {
	if f.oidcBinding == nil || f.oidcBinding.AdminID != adminID {
		return store.OIDCBinding{}, store.ErrNotFound
	}
	return *f.oidcBinding, nil
}
func (f *fakeRepo) OIDCBindingAny(context.Context) (store.OIDCBinding, error) {
	if f.oidcBinding == nil {
		return store.OIDCBinding{}, store.ErrNotFound
	}
	return *f.oidcBinding, nil
}
func (f *fakeRepo) ReplaceOIDCBinding(_ context.Context, adminID, issuer, subject string, a store.Audit) (int, error) {
	f.admin.SessionVersion++
	f.oidcBinding = &store.OIDCBinding{AdminID: adminID, Issuer: issuer, Subject: subject, BoundAt: time.Now().UTC()}
	f.audits = append(f.audits, a)
	return f.admin.SessionVersion, nil
}
func (f *fakeRepo) CreateAuthFlow(_ context.Context, flow store.AuthFlow) error {
	f.authFlows = append(f.authFlows, flow)
	return nil
}
func (f *fakeRepo) AuthFlow(_ context.Context, stateHash []byte) (store.AuthFlow, error) {
	for _, flow := range f.authFlows {
		if bytes.Equal(flow.StateHash, stateHash) {
			return flow, nil
		}
	}
	return store.AuthFlow{}, store.ErrNotFound
}
func (f *fakeRepo) ConsumeAuthFlow(_ context.Context, id string, now time.Time) error {
	for i := range f.authFlows {
		if f.authFlows[i].ID == id && f.authFlows[i].ConsumedAt == nil && now.Before(f.authFlows[i].ExpiresAt) {
			f.authFlows[i].ConsumedAt = &now
			return nil
		}
	}
	return store.ErrConflict
}
