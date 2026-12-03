package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/config"
	"github.com/IvanLi-CN/token-ne/server/internal/metrics"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/google/uuid"
	"github.com/santhosh-tekuri/jsonschema/v6"
	"go.yaml.in/yaml/v3"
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
	keys              map[string]store.Key
	systemKeys        map[string]store.SystemAPIKey
	audits            []store.Audit
	pingErr           error
	deleteErr         error
	saveModelErr      error
	lastSavedModel    *store.Model
	ingestFn          func(context.Context, usage.Batch) (usage.Result, error)
	requests          []store.RequestSummary
	overview          store.UsageOverview
	points            []store.UsagePoint
	groups            []store.UsageGroup
	sources           []store.UsageSource
	breakdownGroup    string
	queryErr          error
	injection         *bool
	compression       *store.RequestCompressionDefaults
	featureStates     map[string]store.FeatureState
	coreFeatures      map[string]bool
}

func (f *fakeRepo) Ping(context.Context) error { return f.pingErr }
func (f *fakeRepo) StreamUsageInjection(context.Context) (bool, error) {
	if f.injection == nil {
		return false, store.ErrNotFound
	}
	return *f.injection, nil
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

func (f *fakeRepo) SetDataPlaneSettings(_ context.Context, enabled bool, algorithm, level *string, a store.Audit) error {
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
	a.Created = time.Now().UTC()
	f.audits = append(f.audits, a)
	return nil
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
	return f.overview, f.queryErr
}
func (f *fakeRepo) UsageTimeseries(context.Context, store.UsageRange, string) ([]store.UsagePoint, error) {
	return append([]store.UsagePoint{}, f.points...), f.queryErr
}
func (f *fakeRepo) UsageBreakdown(_ context.Context, _ store.UsageRange, group string) ([]store.UsageGroup, error) {
	f.breakdownGroup = group
	return append([]store.UsageGroup{}, f.groups...), f.queryErr
}
func (f *fakeRepo) UsageSources(context.Context) ([]store.UsageSource, error) {
	return append([]store.UsageSource{}, f.sources...), f.queryErr
}
func (f *fakeRepo) UsageRequests(_ context.Context, q store.RequestFilter) ([]store.RequestSummary, error) {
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
		out = append(out, m)
	}
	return out, nil
}
func (f *fakeRepo) Model(_ context.Context, id string) (store.Model, error) {
	m, ok := f.models[id]
	if !ok {
		return m, store.ErrNotFound
	}
	return m, nil
}
func (f *fakeRepo) SaveModel(_ context.Context, m store.Model, create bool, a store.Audit) (store.Model, error) {
	f.lastSavedModel = &m
	if f.saveModelErr != nil {
		return m, f.saveModelErr
	}
	if _, ok := f.models[m.ID]; ok && create {
		return m, store.ErrConflict
	}
	m.Created = time.Now().UTC()
	m.Updated = m.Created
	if m.BillingState == nil {
		m.BillingState = &store.PriceRevisionState{
			Source: "manual", PriceRevisionID: uuid.NewString(),
			RevisionCreatedAt: m.Created, UpdatedAt: m.Created,
		}
	}
	f.models[m.ID] = m
	f.audits = append(f.audits, a)
	return m, nil
}
func (f *fakeRepo) Upstreams(context.Context) ([]store.Upstream, error) {
	out := []store.Upstream{}
	for _, u := range f.upstreams {
		out = append(out, u)
	}
	return out, nil
}
func (f *fakeRepo) Upstream(_ context.Context, id string) (store.Upstream, error) {
	u, ok := f.upstreams[id]
	if !ok {
		return u, store.ErrNotFound
	}
	return u, nil
}
func (f *fakeRepo) SaveUpstream(_ context.Context, u store.Upstream, create bool, a store.Audit) (store.Upstream, error) {
	if u.Source.Type == "" {
		u.Source = store.UpstreamSource{Type: "manual"}
	}
	u.Created = time.Now().UTC()
	u.Updated = u.Created
	f.upstreams[u.ID] = u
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

func (f *fakeRepo) SaveUpstreamPhaseTwo(ctx context.Context, u store.Upstream, _ int64, a store.Audit) (store.Upstream, int64, error) {
	v, err := f.SaveUpstream(ctx, u, false, a)
	return v, 1, err
}

func (f *fakeRepo) CapabilitiesRevisions(_ context.Context, ids []string) (map[string]int64, error) {
	out := make(map[string]int64, len(ids))
	for _, id := range ids {
		out[id] = 1
	}
	return out, nil
}
func (f *fakeRepo) Keys(context.Context) ([]store.Key, error) {
	out := []store.Key{}
	for _, k := range f.keys {
		k.Plaintext = ""
		out = append(out, k)
	}
	return out, nil
}
func (f *fakeRepo) Key(_ context.Context, id string) (store.Key, error) {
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
func testAPI(t *testing.T) (http.Handler, *fakeRepo, config.Config, *http.Cookie) {
	t.Helper()
	cfg := config.Config{PublicOrigin: "https://admin.example", SessionSecret: strings.Repeat("s", 32), MasterKey: make([]byte, 32), AllowPrivateUpstreams: true, LocalLoginEnabled: true, SessionTTLHours: 720, OIDCScopes: []string{"openid", "profile", "email"}, StreamUsageInjection: true}
	hash, e := auth.HashPassword("password")
	if e != nil {
		t.Fatal(e)
	}
	f := &fakeRepo{admin: store.Admin{ID: uuid.NewString(), Username: "admin", PasswordHash: hash, SessionVersion: 1}, models: map[string]store.Model{}, upstreams: map[string]store.Upstream{}, keys: map[string]store.Key{}, audits: []store.Audit{}}
	token, _ := auth.EncodeSession([]byte(cfg.SessionSecret), auth.Session{AdminID: f.admin.ID, Expires: time.Now().Add(time.Hour).Unix(), Version: 1})
	return NewRouter(cfg, f), f, cfg, &http.Cookie{Name: auth.CookieName, Value: token}
}

func TestUsageIngestContract(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	fixture, err := os.ReadFile("../../../docs/fixtures/usage-batch.v1.json")
	if err != nil {
		t.Fatal(err)
	}
	body := strings.ReplaceAll(string(fixture), "2026-11-21T10:00:00Z", now.Format(time.RFC3339))
	body = strings.ReplaceAll(body, "2026-11-21T09:59:59Z", now.Add(-time.Second).Format(time.RFC3339))
	f := &fakeRepo{admin: store.Admin{ID: uuid.NewString(), Username: "admin", SessionVersion: 1}, models: map[string]store.Model{}, upstreams: map[string]store.Upstream{}, keys: map[string]store.Key{}}
	cfg := config.Config{CoreControlToken: strings.Repeat("c", 32), PublicOrigin: "https://admin.example", SessionSecret: strings.Repeat("s", 32), MasterKey: make([]byte, 32)}
	registry := metrics.New()
	h := NewRouterWithUsage(cfg, f, registry)
	request := func(payload string, headers bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/internal/v1/usage/batch", strings.NewReader(payload))
		r.Header.Set("Content-Type", "application/json")
		if headers {
			r.Header.Set("Authorization", "Bearer "+cfg.CoreControlToken)
			r.Header.Set("X-Token-Ne-Protocol-Version", "1")
			r.Header.Set("X-Token-Ne-Request-Id", "0193f0c2-7b1a-7c3e-9f00-000000000006")
			r.Header.Set("Idempotency-Key", "0193f0c2-7b1a-7c3e-9f00-000000000007")
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	f.ingestFn = func(_ context.Context, b usage.Batch) (usage.Result, error) {
		if len(b.Events) != 1 {
			t.Fatalf("unexpected events: %d", len(b.Events))
		}
		return usage.Result{Inserted: []usage.AcceptedEvent{{Event: b.Events[0]}}}, nil
	}
	w := request(body, true)
	if w.Code != 202 || !strings.Contains(w.Body.String(), `"accepted":1`) {
		t.Fatalf("valid batch: %d %s", w.Code, w.Body.String())
	}
	unknownTokens := strings.Replace(body, `"input_tokens": 1200`, `"input_tokens": null`, 1)
	unknownTokens = strings.Replace(unknownTokens, `"output_tokens": 350`, `"output_tokens": null`, 1)
	f.ingestFn = func(_ context.Context, b usage.Batch) (usage.Result, error) {
		if b.Events[0].InputTokens != nil || b.Events[0].OutputTokens != nil {
			t.Fatal("null token counts must remain unknown")
		}
		return usage.Result{Inserted: []usage.AcceptedEvent{{Event: b.Events[0]}}}, nil
	}
	w = request(unknownTokens, true)
	if w.Code != 202 || !strings.Contains(w.Body.String(), `"accepted":1`) {
		t.Fatalf("unknown token counts: %d %s", w.Code, w.Body.String())
	}
	f.ingestFn = func(context.Context, usage.Batch) (usage.Result, error) { return usage.Result{Duplicates: 1}, nil }
	w = request(body, true)
	if w.Code != 202 || !strings.Contains(w.Body.String(), `"duplicates":1`) {
		t.Fatalf("duplicate batch: %d %s", w.Code, w.Body.String())
	}
	w = request(body, false)
	if w.Code != 401 {
		t.Fatalf("missing control token: %d", w.Code)
	}
	malformed := strings.Replace(body, `"attempt_count": 1`, `"attempt_count": -1`, 1)
	w = request(malformed, true)
	if w.Code != 422 || !strings.Contains(w.Body.String(), `events[0].attempt_count`) {
		t.Fatalf("event path: %d %s", w.Code, w.Body.String())
	}
	f.ingestFn = func(context.Context, usage.Batch) (usage.Result, error) {
		return usage.Result{}, errors.New("database failure")
	}
	w = request(body, true)
	if w.Code != 503 || w.Header().Get("Retry-After") == "" {
		t.Fatalf("database failure: %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "database failure") {
		t.Fatal("database error leaked")
	}
	large := strings.Repeat(" ", (4<<20)+1)
	w = request(large, true)
	if w.Code != 413 {
		t.Fatalf("oversize batch: %d", w.Code)
	}
}

func TestUsageRequestCursorPagination(t *testing.T) {
	_, repo, cfg, cookie := testAPI(t)
	h := NewRouterWithUsage(cfg, repo, metrics.New())
	at := time.Now().UTC().Truncate(time.Second)
	repo.requests = []store.RequestSummary{
		{EventID: "0193f0c2-7b1a-7c3e-9f00-000000000003", RequestID: "c", OccurredAt: at},
		{EventID: "0193f0c2-7b1a-7c3e-9f00-000000000002", RequestID: "b", OccurredAt: at},
		{EventID: "0193f0c2-7b1a-7c3e-9f00-000000000001", RequestID: "a", OccurredAt: at},
	}
	first := request(h, cfg, cookie, "GET", "/api/requests?limit=2&from="+url.QueryEscape(at.Add(-time.Hour).Format(time.RFC3339))+"&to="+url.QueryEscape(at.Add(time.Second).Format(time.RFC3339)), "")
	if first.Code != 200 {
		t.Fatalf("first page: %d %s", first.Code, first.Body.String())
	}
	var page struct {
		Data []store.RequestSummary `json:"data"`
		Next *string                `json:"next_cursor"`
	}
	if err := json.Unmarshal(first.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Data) != 2 || page.Next == nil {
		t.Fatalf("missing cursor: %+v", page)
	}
	second := request(h, cfg, cookie, "GET", "/api/requests?limit=2&cursor="+url.QueryEscape(*page.Next)+"&from="+url.QueryEscape(at.Add(-time.Hour).Format(time.RFC3339))+"&to="+url.QueryEscape(at.Add(time.Second).Format(time.RFC3339)), "")
	if second.Code != 200 {
		t.Fatalf("second page: %d %s", second.Code, second.Body.String())
	}
	var nextPage struct {
		Data []store.RequestSummary `json:"data"`
		Next *string                `json:"next_cursor"`
	}
	if err := json.Unmarshal(second.Body.Bytes(), &nextPage); err != nil {
		t.Fatal(err)
	}
	if len(nextPage.Data) != 1 || nextPage.Data[0].RequestID != "a" || nextPage.Next != nil {
		t.Fatalf("cursor did not return the last record: %+v", nextPage)
	}
	if strings.Contains(second.Body.String(), "request body") || strings.Contains(second.Body.String(), "messages") {
		t.Fatal("request body must not be returned")
	}
}

// Imported history rows use UUIDv5 (stable per source fact), while gateway rows
// use UUIDv7. Paging must accept either: requiring v7 rejected the next page as
// soon as a page ended on an imported event.
func TestUsageRequestCursorPaginationAcceptsImportedUUIDv5(t *testing.T) {
	_, repo, cfg, cookie := testAPI(t)
	h := NewRouterWithUsage(cfg, repo, metrics.New())
	at := time.Now().UTC().Truncate(time.Second)
	repo.requests = []store.RequestSummary{
		{EventID: "efad7623-23b3-569f-8650-938b56394645", RequestID: "imported", OccurredAt: at},
		{EventID: "0193f0c2-7b1a-7c3e-9f00-000000000001", RequestID: "gateway", OccurredAt: at},
	}
	from := url.QueryEscape(at.Add(-time.Hour).Format(time.RFC3339))
	to := url.QueryEscape(at.Add(time.Second).Format(time.RFC3339))
	first := request(h, cfg, cookie, "GET", "/api/requests?limit=1&from="+from+"&to="+to, "")
	if first.Code != 200 {
		t.Fatalf("first page: %d %s", first.Code, first.Body.String())
	}
	var page struct {
		Data []store.RequestSummary `json:"data"`
		Next *string                `json:"next_cursor"`
	}
	if err := json.Unmarshal(first.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if page.Next == nil {
		t.Fatal("missing cursor")
	}
	second := request(h, cfg, cookie, "GET", "/api/requests?limit=1&cursor="+url.QueryEscape(*page.Next)+"&from="+from+"&to="+to, "")
	if second.Code != 200 {
		t.Fatalf("second page with UUIDv5 cursor: %d %s", second.Code, second.Body.String())
	}
}

func TestUsageQueryResponseShapes(t *testing.T) {
	_, repo, cfg, cookie := testAPI(t)
	h := NewRouterWithUsage(cfg, repo, metrics.New())
	at := time.Now().UTC().Truncate(time.Second)
	totals := store.UsageTotals{Requests: 4, TotalTokens: json.Number("1500"), CostUSD: new(0.25),
		CostKnownRequests: 3, SuccessRequests: 3, InputTokens: 900, TextInputTokens: 700, CachedInputTokens: 400,
		CacheWriteTokens: 50, AudioInputTokens: 20, OutputTokens: 600, TextOutputTokens: 500, ReasoningTokens: 80,
		AudioOutputTokens: 10}
	repo.overview = store.UsageOverview{UsageTotals: totals, SuccessRate: 0.75, P95Latency: new(900),
		P95TTFT: new(300), P50Latency: new(500), LatencySamples: 4, P50TTFT: new(120), TTFTSamples: 3}
	repo.points = []store.UsagePoint{{Bucket: at, UsageTotals: totals}}
	repo.groups = []store.UsageGroup{{Key: "model-a", UsageTotals: totals, CostPerMillionTokens: new(166.67)}}
	repo.sources = []store.UsageSource{{Source: "core", Requests: 4, FirstOccurredAt: at, LastOccurredAt: at}}
	dims := []string{"cost_known_requests", "cost_unknown_requests", "success_requests", "failure_requests",
		"input_tokens", "text_input_tokens", "cached_input_tokens", "cache_write_tokens", "audio_input_tokens",
		"output_tokens", "text_output_tokens", "reasoning_tokens", "audio_output_tokens"}
	dimsWith := func(extra ...string) []string {
		return append(append([]string{}, dims...), extra...)
	}
	for _, tc := range []struct {
		path string
		want []string
	}{
		{"/api/overview", dimsWith("success_rate", "p95_latency_ms", "p95_ttft_ms", "p50_latency_ms", "latency_samples", "p50_ttft_ms", "ttft_samples")},
		{"/api/usage/timeseries", dimsWith("bucket")},
		{"/api/usage/breakdown?group_by=model", dimsWith("key", "cost_per_million_tokens")},
		{"/api/usage/breakdown?group_by=source", dimsWith("key", "cost_per_million_tokens")},
		{"/api/usage/sources", []string{"source", "requests", "first_occurred_at", "last_occurred_at"}},
	} {
		w := request(h, cfg, cookie, "GET", tc.path, "")
		if w.Code != 200 {
			t.Fatalf("%s: %d %s", tc.path, w.Code, w.Body.String())
		}
		for _, want := range tc.want {
			if !strings.Contains(w.Body.String(), `"`+want+`"`) {
				t.Fatalf("%s missing %q: %s", tc.path, want, w.Body.String())
			}
		}
		if strings.Contains(w.Body.String(), "messages") || strings.Contains(w.Body.String(), "request_body") {
			t.Fatal("usage query exposed message content")
		}
		contract(t, strings.Split(tc.path, "?")[0], "GET", w)
		if tc.path == "/api/usage/breakdown?group_by=source" && repo.breakdownGroup != "source" {
			t.Fatalf("breakdown group not forwarded: %q", repo.breakdownGroup)
		}
	}

	repo.groups, repo.points, repo.sources = nil, nil, nil
	repo.overview = store.UsageOverview{}
	for _, path := range []string{"/api/overview", "/api/usage/timeseries", "/api/usage/breakdown?group_by=source", "/api/usage/sources"} {
		w := request(h, cfg, cookie, "GET", path, "")
		if w.Code != 200 || path != "/api/overview" && !strings.Contains(w.Body.String(), `"data":[]`) {
			t.Fatalf("%s empty result must be an array: %d %s", path, w.Code, w.Body.String())
		}
		contract(t, strings.Split(path, "?")[0], "GET", w)
	}

	w := request(h, cfg, cookie, "GET", "/api/requests/missing-request", "")
	if w.Code != 404 || !strings.Contains(w.Body.String(), `"code":"not_found"`) {
		t.Fatalf("missing request: %d %s", w.Code, w.Body.String())
	}
}

func request(h http.Handler, cfg config.Config, cookie *http.Cookie, method, path, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.RemoteAddr = "192.0.2.5:1234"
	r.Header.Set("Origin", cfg.PublicOrigin)
	r.Header.Set("Sec-Fetch-Site", "same-origin")
	r.Header.Set("Content-Type", "application/json")
	if cookie != nil {
		r.AddCookie(cookie)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}
func contract(t *testing.T, path, method string, w *httptest.ResponseRecorder) {
	t.Helper()
	b, e := os.ReadFile("../../../openapi.yaml")
	if e != nil {
		t.Fatal(e)
	}
	var spec map[string]any
	if e = yaml.Unmarshal(b, &spec); e != nil {
		t.Fatal(e)
	}
	components := spec["components"].(map[string]any)
	response := spec["paths"].(map[string]any)[path].(map[string]any)[strings.ToLower(method)].(map[string]any)["responses"].(map[string]any)[strconv.Itoa(w.Code)]
	if response == nil {
		t.Fatalf("undocumented status %s %s: %d %s", method, path, w.Code, w.Body.String())
	}
	res := response.(map[string]any)
	if ref, ok := res["$ref"].(string); ok {
		res = components["responses"].(map[string]any)[strings.TrimPrefix(ref, "#/components/responses/")].(map[string]any)
	}
	if w.Code == 204 {
		if w.Body.Len() != 0 {
			t.Fatal("204 response body")
		}
		return
	}
	schema := res["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)
	doc := map[string]any{"components": components, "allOf": []any{schema}}
	c := jsonschema.NewCompiler()
	if e = c.AddResource("https://contract.test/admin.json", doc); e != nil {
		t.Fatal(e)
	}
	s, e := c.Compile("https://contract.test/admin.json")
	if e != nil {
		t.Fatal(e)
	}
	value, e := jsonschema.UnmarshalJSON(strings.NewReader(w.Body.String()))
	if e != nil {
		t.Fatal(e)
	}
	if e = s.Validate(value); e != nil {
		t.Fatalf("%s %s: %s\n%v", method, path, w.Body.String(), e)
	}
}

func TestConfigSchemaRestrictsGlobRoutes(t *testing.T) {
	b, e := os.ReadFile("../../../docs/schemas/config.schema.json")
	if e != nil {
		t.Fatal(e)
	}
	var schema map[string]any
	if e = json.Unmarshal(b, &schema); e != nil {
		t.Fatal(e)
	}
	defs := schema["$defs"].(map[string]any)
	c := jsonschema.NewCompiler()
	if e = c.AddResource("https://contract.test/config-route.json", map[string]any{"$defs": defs, "allOf": []any{defs["modelRoute"]}}); e != nil {
		t.Fatal(e)
	}
	s, e := c.Compile("https://contract.test/config-route.json")
	if e != nil {
		t.Fatal(e)
	}
	route := `{"id":"0192f2f4-0000-7000-8000-000000000001","match_type":"%s","pattern":"%s","target_model_id":"gpt-4o","position":0,"enabled":true}`
	for _, tc := range []struct {
		matchType string
		pattern   string
		valid     bool
	}{
		{"glob", "gpt-[45]", false},
		{"glob", "gpt-4o*", true},
		{"exact", "gpt-[45]", true},
	} {
		value, e := jsonschema.UnmarshalJSON(strings.NewReader(fmt.Sprintf(route, tc.matchType, tc.pattern)))
		if e != nil {
			t.Fatal(e)
		}
		if got := s.Validate(value) == nil; got != tc.valid {
			t.Fatalf("%s %q: valid=%v, want %v", tc.matchType, tc.pattern, got, tc.valid)
		}
	}
}

func TestUpstreamUpdateInputSchema(t *testing.T) {
	b, e := os.ReadFile("../../../openapi.yaml")
	if e != nil {
		t.Fatal(e)
	}
	var spec map[string]any
	if e = yaml.Unmarshal(b, &spec); e != nil {
		t.Fatal(e)
	}
	components := spec["components"].(map[string]any)
	schema := map[string]any{"$ref": "#/components/schemas/UpstreamUpdateInput"}
	base := `{"name":"upstream-a","kind":"api_key","base_url":"https://api.example/v1","auth_style":"bearer","api_key":null,"enabled":true,"models":[]}`
	withRevision := `{"name":"upstream-a","kind":"api_key","base_url":"https://api.example/v1","auth_style":"bearer","api_key":null,"enabled":true,"models":[],"capabilities_revision":3}`
	for _, tc := range []struct {
		name  string
		raw   string
		valid bool
	}{
		{"missing revision", base, false},
		{"with revision", withRevision, true},
	} {
		doc := map[string]any{"components": components, "allOf": []any{schema}}
		c := jsonschema.NewCompiler()
		if e = c.AddResource("https://contract.test/upstream-update.json", doc); e != nil {
			t.Fatal(e)
		}
		s, e := c.Compile("https://contract.test/upstream-update.json")
		if e != nil {
			t.Fatal(e)
		}
		value, e := jsonschema.UnmarshalJSON(strings.NewReader(tc.raw))
		if e != nil {
			t.Fatal(e)
		}
		if got := s.Validate(value) == nil; got != tc.valid {
			t.Fatalf("%s: valid=%v, want %v", tc.name, got, tc.valid)
		}
	}
}

func TestFeatureUpdateInputSchema(t *testing.T) {
	b, e := os.ReadFile("../../../openapi.yaml")
	if e != nil {
		t.Fatal(e)
	}
	var spec map[string]any
	if e = yaml.Unmarshal(b, &spec); e != nil {
		t.Fatal(e)
	}
	components := spec["components"].(map[string]any)
	doc := map[string]any{
		"components": components,
		"allOf":      []any{map[string]any{"$ref": "#/components/schemas/FeatureUpdateInput"}},
	}
	c := jsonschema.NewCompiler()
	if e = c.AddResource("https://contract.test/feature-update.json", doc); e != nil {
		t.Fatal(e)
	}
	s, e := c.Compile("https://contract.test/feature-update.json")
	if e != nil {
		t.Fatal(e)
	}
	for _, tc := range []struct {
		name  string
		raw   string
		valid bool
	}{
		{"value", `{"value":true,"expected_revision":0}`, true},
		{"legacy enabled", `{"enabled":true,"expected_revision":1}`, true},
		{"both", `{"value":true,"enabled":true,"expected_revision":0}`, false},
		{"null value", `{"value":null,"expected_revision":0}`, false},
		{"missing value", `{"expected_revision":0}`, false},
		{"missing revision", `{"value":true}`, false},
	} {
		value, err := jsonschema.UnmarshalJSON(strings.NewReader(tc.raw))
		if err != nil {
			t.Fatal(err)
		}
		if got := s.Validate(value) == nil; got != tc.valid {
			t.Fatalf("%s: valid=%v, want %v", tc.name, got, tc.valid)
		}
	}
}

func TestAdminOpenAPIContracts(t *testing.T) {
	h, f, cfg, cookie := testAPI(t)
	run := func(method, path, contractPath, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		w := request(h, cfg, cookie, method, path, body)
		if w.Code != status {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body.String())
		}
		contract(t, contractPath, method, w)
		return w
	}
	run("GET", "/api/auth/me", "/api/auth/me", "", 200)
	run("POST", "/api/models", "/api/models", `{"model_id":"model-a","enabled":true,"billing":{"input_usd_per_mtok":1.2,"cached_input_usd_per_mtok":null,"output_usd_per_mtok":3}}`, 201)
	run("GET", "/api/models", "/api/models", "", 200)
	run("GET", "/api/models/model-a", "/api/models/{model_id}", "", 200)
	run("PUT", "/api/models/model-a", "/api/models/{model_id}", `{"enabled":false,"shutdown_date":"2027-01-01"}`, 200)
	w := run("POST", "/api/upstreams", "/api/upstreams", `{"name":"upstream-a","kind":"api_key","base_url":"https://api.example/v1","auth_style":"bearer","api_key":"secret-value-1234","enabled":true,"models":[{"upstream_model_id":"model-a","model_id":"model-a","enabled":true}]}`, 201)
	var u store.Upstream
	_ = json.Unmarshal(w.Body.Bytes(), &u)
	if strings.Contains(w.Body.String(), "secret-value") || u.LastFour != "1234" {
		t.Fatal("secret leak or missing hint")
	}
	if u.BaseURL != "https://api.example" || f.upstreams[u.ID].BaseURL != "https://api.example" {
		t.Fatalf("implicit version segment was not canonicalized: response=%q stored=%q", u.BaseURL, f.upstreams[u.ID].BaseURL)
	}
	run("GET", "/api/upstreams", "/api/upstreams", "", 200)
	run("GET", "/api/upstreams/"+u.ID, "/api/upstreams/{upstream_id}", "", 200)
	run("PUT", "/api/upstreams/"+u.ID, "/api/upstreams/{upstream_id}", `{"name":"upstream-a","kind":"api_key","base_url":"https://api.example/v1","auth_style":"bearer","api_key":null,"enabled":true,"models":[],"capabilities_revision":1}`, 200)
	if len(f.upstreams[u.ID].Models) != 0 {
		t.Fatal("capabilities not replaced")
	}
	if plain, e := auth.Decrypt(cfg.MasterKey, f.upstreams[u.ID].Ciphertext, f.upstreams[u.ID].Nonce); e != nil || plain != "secret-value-1234" {
		t.Fatal("secret not preserved")
	}
	w = run("POST", "/api/downstream-keys", "/api/downstream-keys", `{"name":"client","allowed_models":["*"],"max_inflight":64}`, 201)
	var k store.Key
	_ = json.Unmarshal(w.Body.Bytes(), &k)
	if k.Plaintext == "" {
		t.Fatal("missing one-time plaintext")
	}
	run("GET", "/api/downstream-keys", "/api/downstream-keys", "", 200)
	run("PUT", "/api/downstream-keys/"+k.ID, "/api/downstream-keys/{key_id}", `{"enabled":false,"allowed_models":[]}`, 200)
	w = run("POST", "/api/downstream-keys/"+k.ID+"/rotate", "/api/downstream-keys/{key_id}/rotate", "", 200)
	var rotated store.Key
	_ = json.Unmarshal(w.Body.Bytes(), &rotated)
	if rotated.ID == k.ID || rotated.Plaintext == k.Plaintext || len(f.keys) != 2 || len(f.keys[k.ID].Hash) != 32 {
		t.Fatal("rotation must create a distinct key and retain the old key")
	}
	for _, a := range f.audits {
		if strings.Contains(string(a.Payload), "secret-value") || strings.Contains(string(a.Payload), k.Plaintext) || strings.Contains(string(a.Payload), rotated.Plaintext) {
			t.Fatal("audit contains plaintext key")
		}
	}
	run("GET", "/api/audit", "/api/audit", "", 200)
	run("DELETE", "/api/upstreams/"+u.ID, "/api/upstreams/{upstream_id}", "", 204)
	run("DELETE", "/api/models/model-a", "/api/models/{model_id}", "", 204)
	run("DELETE", "/api/downstream-keys/"+k.ID, "/api/downstream-keys/{key_id}", "", 204)
}
func TestAuthAndErrors(t *testing.T) {
	h, f, cfg, cookie := testAPI(t)
	w := request(h, cfg, nil, "POST", "/api/auth/login", `{"username":"admin","password":"password"}`)
	if w.Code != 200 || len(w.Result().Cookies()) != 1 || !w.Result().Cookies()[0].Secure {
		t.Fatalf("login: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/auth/login", "POST", w)
	w = request(h, cfg, nil, "GET", "/api/models", "")
	if w.Code != 401 {
		t.Fatal(w.Code)
	}
	contract(t, "/api/models", "GET", w)
	r := httptest.NewRequest("POST", "/api/auth/login", strings.NewReader(`{"username":"admin","password":"password"}`))
	r.Header.Set("Origin", "https://evil.example")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatal("CSRF accepted")
	}
	contract(t, "/api/auth/login", "POST", w)
	f.deleteErr = store.ErrConflict
	w = request(h, cfg, cookie, "DELETE", "/api/models/model-a", "")
	if w.Code != 409 {
		t.Fatal("delete restriction")
	}
	contract(t, "/api/models/{model_id}", "DELETE", w)
	f.pingErr = errors.New("db down")
	w = request(h, cfg, nil, "GET", "/readyz", "")
	if w.Code != 503 {
		t.Fatal("readiness did not check database")
	}
	w = request(h, cfg, cookie, "POST", "/api/auth/logout", "")
	if w.Code != 204 {
		t.Fatal("logout")
	}
	contract(t, "/api/auth/logout", "POST", w)
	if request(h, cfg, cookie, "GET", "/api/auth/me", "").Code != 401 {
		t.Fatal("session version not checked")
	}
}
func TestUpstreamProbe(t *testing.T) {
	seen := 0
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen++
		if r.URL.Path != "/step_plan/v1/models" || r.Header.Get("Authorization") != "Bearer probe-secret" {
			t.Error("invalid probe request")
		}
		w.WriteHeader(200)
	}))
	defer up.Close()
	h, f, cfg, cookie := testAPI(t)
	cipher, nonce, _ := auth.Encrypt(cfg.MasterKey, "probe-secret")
	id := uuid.NewString()
	f.upstreams[id] = store.Upstream{ID: id, Name: "probe", Kind: "api_key", BaseURL: up.URL + "/step_plan/v1", AuthStyle: "bearer", Connect: 1000, FirstByte: 1000, Idle: 1000, Models: []store.Capability{}, Ciphertext: cipher, Nonce: nonce}
	w := request(h, cfg, cookie, "POST", "/api/upstreams/"+id+"/test", "")
	if w.Code != 200 || seen != 1 {
		t.Fatalf("probe %d %s requests=%d", w.Code, w.Body.String(), seen)
	}
	contract(t, "/api/upstreams/{upstream_id}/test", "POST", w)
}

func TestMalformedAndInvalidWrites(t *testing.T) {
	h, _, cfg, cookie := testAPI(t)
	for _, tc := range []struct {
		path, body, field string
		status            int
	}{{"/api/models", `{"enabled":true,"billing":{}}`, "model_id", 422}, {"/api/models", `{"model_id":"m","enabled":true,"kind":null,"billing":{}}`, "kind", 422}, {"/api/models", `{"model_id":"m","enabled":true,"billing":{"input_usd_per_mtok":-1,"cached_input_usd_per_mtok":null,"output_usd_per_mtok":null}}`, "billing.input_usd_per_mtok", 422}, {"/api/upstreams", `{"name":"u","kind":"api_key","base_url":"https://example.com","auth_style":"bearer","api_key":"secret","enabled":true,"models":[{"model_id":"m"}]}`, "models[0].upstream_model_id", 422}, {"/api/downstream-keys", `{"name":"key","allowed_models":null}`, "allowed_models", 422}, {"/api/downstream-keys", `{"name":"key","allowed_models":[],"max_inflight":10001}`, "max_inflight", 422}, {"/api/models", "{", "", 400}, {"/api/models", strings.Repeat("x", (1<<20)+1), "", 413}} {
		w := request(h, cfg, cookie, "POST", tc.path, tc.body)
		if w.Code != tc.status {
			t.Fatalf("%s: %d %s", tc.path, w.Code, w.Body.String())
		}
		contract(t, tc.path, "POST", w)
		if tc.field != "" && !strings.Contains(w.Body.String(), tc.field) {
			t.Fatalf("missing field path %s: %s", tc.field, w.Body.String())
		}
	}
}

func TestUnknownV1EndpointIsNotProxied(t *testing.T) {
	h, _, _, _ := testAPI(t)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("POST", "/v1/unknown", nil))
	if w.Code != 404 || !strings.Contains(w.Body.String(), `"code":"unknown_endpoint"`) {
		t.Fatalf("unknown endpoint: %d %s", w.Code, w.Body.String())
	}
}
func TestFailedLoginIsAudited(t *testing.T) {
	h, repo, cfg, _ := testAPI(t)
	w := request(h, cfg, nil, "POST", "/api/auth/login", `{"username":"admin","password":"wrong"}`)
	if w.Code != 401 {
		t.Fatalf("rejected login returned %d", w.Code)
	}
	if len(repo.audits) != 1 || repo.audits[0].Action != "auth.login_failed" || repo.audits[0].Actor != "admin" {
		t.Fatalf("login failure not audited: %+v", repo.audits)
	}
}

func TestDataPlaneSettingsDefaultAndConfirmedUpdate(t *testing.T) {
	h, repo, cfg, cookie := testAPI(t)
	get := func() string { return request(h, cfg, cookie, "GET", "/api/data-plane-settings", "").Body.String() }
	if body := get(); !strings.Contains(body, `"stream_usage_injection":true`) {
		t.Fatalf("default must stay enabled: %s", body)
	}
	if w := request(h, cfg, cookie, "PUT", "/api/data-plane-settings", `{"stream_usage_injection":null}`); w.Code != 422 {
		t.Fatalf("null switch accepted: %d %s", w.Code, w.Body.String())
	}
	if w := request(h, cfg, cookie, "PUT", "/api/data-plane-settings", `{"stream_usage_injection":false}`); w.Code != 200 {
		t.Fatalf("disable switch failed: %d %s", w.Code, w.Body.String())
	}
	if body := get(); !strings.Contains(body, `"stream_usage_injection":false`) {
		t.Fatalf("stored switch not returned: %s", body)
	}
	last := repo.audits[len(repo.audits)-1]
	if last.Action != "settings.data_plane.update" || last.Actor != "admin" || !strings.Contains(string(last.Payload), `"stream_usage_injection":false`) {
		t.Fatalf("switch change not audited: %+v", last)
	}
}

func TestModelMetadataOnlyLockDoesNotProvideBilling(t *testing.T) {
	h, repo, cfg, cookie := testAPI(t)
	repo.models["example"] = store.Model{
		ID: "example", Enabled: true, Billing: store.Billing{Input: ptrFloat(1)},
		BillingState: &store.PriceRevisionState{Source: "manual", PriceRevisionID: uuid.NewString()},
	}
	w := request(h, cfg, cookie, "PUT", "/api/models/example", `{"billing_locked":true}`)
	if w.Code != 200 {
		t.Fatalf("status = %d %s", w.Code, w.Body.String())
	}
	if repo.lastSavedModel == nil || repo.lastSavedModel.BillingProvided == nil || *repo.lastSavedModel.BillingProvided {
		t.Fatalf("BillingProvided = %+v", repo.lastSavedModel)
	}
}

func ptrFloat(v float64) *float64 { return &v }
