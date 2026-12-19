package httpapi

import (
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

func testAPI(t *testing.T) (http.Handler, *fakeRepo, config.Config, *http.Cookie) {
	t.Helper()
	cfg := config.Config{PublicOrigin: "https://admin.example", SessionSecret: strings.Repeat("s", 32), MasterKey: make([]byte, 32), AllowPrivateUpstreams: true, LocalLoginEnabled: true, SessionTTLHours: 720, OIDCScopes: []string{"openid", "profile", "email"}, StreamUsageInjection: true}
	h, f, cookie := testAPIWithConfig(t, cfg)
	return h, f, cfg, cookie
}

func testAPIWithConfig(t *testing.T, cfg config.Config) (http.Handler, *fakeRepo, *http.Cookie) {
	t.Helper()
	hash, e := auth.HashPassword("password")
	if e != nil {
		t.Fatal(e)
	}
	f := &fakeRepo{admin: store.Admin{ID: uuid.NewString(), Username: "admin", PasswordHash: hash, SessionVersion: 1}, models: map[string]store.Model{}, upstreams: map[string]store.Upstream{}, keys: map[string]store.Key{}, audits: []store.Audit{}}
	token, _ := auth.EncodeSession([]byte(cfg.SessionSecret), auth.Session{AdminID: f.admin.ID, Expires: time.Now().Add(time.Hour).Unix(), Version: 1})
	return NewRouter(cfg, f), f, &http.Cookie{Name: auth.CookieName, Value: token}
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
		"input_tokens", "text_input_tokens", "cached_input_tokens", "cached_input_tokens_paired", "input_tokens_paired", "cache_write_tokens", "audio_input_tokens",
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
	attemptsOnly := `{"name":"upstream-a","kind":"api_key","base_url":"https://api.example/v1","auth_style":"bearer","api_key":null,"enabled":true,"models":[],"image_max_attempts":1}`
	revisionOnly := `{"name":"upstream-a","kind":"api_key","base_url":"https://api.example/v1","auth_style":"bearer","api_key":null,"enabled":true,"models":[],"capabilities_revision":3}`
	withRevision := `{"name":"upstream-a","kind":"api_key","base_url":"https://api.example/v1","auth_style":"bearer","api_key":null,"enabled":true,"models":[],"capabilities_revision":3,"image_max_attempts":1}`
	for _, tc := range []struct {
		name  string
		raw   string
		valid bool
	}{
		{"missing revision", attemptsOnly, false},
		{"missing revision and attempts", base, false},
		{"missing image attempts", revisionOnly, false},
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
	w := run("POST", "/api/upstreams", "/api/upstreams", `{"name":"upstream-a","kind":"api_key","base_url":"https://api.example/v1","auth_style":"bearer","api_key":"secret-value-1234","enabled":true,"models":[{"upstream_model_id":"model-a","model_id":"model-a","tier":"standard"}]}`, 201)
	run("POST", "/api/upstreams", "/api/upstreams", `{"name":"upstream-missing-tier","kind":"api_key","base_url":"https://api.example/v1","auth_style":"bearer","api_key":"secret-value-1234","enabled":true,"models":[{"upstream_model_id":"model-a","model_id":"model-a"}]}`, 422)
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
	run("PUT", "/api/upstreams/"+u.ID, "/api/upstreams/{upstream_id}", `{"name":"upstream-a","kind":"api_key","base_url":"https://api.example/v1","auth_style":"bearer","api_key":null,"enabled":true,"models":[],"capabilities_revision":1,"image_max_attempts":1}`, 200)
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
	f.upstreams[id] = store.Upstream{ID: id, Name: "probe", Kind: "api_key", BaseURL: up.URL + "/step_plan/v1", AuthStyle: "bearer", Connect: 1000, FirstByte: 1000, Idle: 1000, ImageMaxAttempts: 1, Models: []store.Capability{}, Ciphertext: cipher, Nonce: nonce}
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

func TestDataPlaneSettingsAffinityValidation(t *testing.T) {
	h, repo, cfg, cookie := testAPI(t)
	for _, tc := range []struct {
		name string
		body string
		code int
	}{
		{"null", `{"stream_usage_injection":true,"affinity_last_resort_max_context_tokens":null}`, 422},
		{"float", `{"stream_usage_injection":true,"affinity_last_resort_max_context_tokens":100000.5}`, 400},
		{"low", `{"stream_usage_injection":true,"affinity_last_resort_max_context_tokens":9999}`, 422},
		{"high", `{"stream_usage_injection":true,"affinity_standard_max_context_tokens":10000001}`, 422},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if w := request(h, cfg, cookie, "PUT", "/api/data-plane-settings", tc.body); w.Code != tc.code {
				t.Fatalf("status = %d, want %d: %s", w.Code, tc.code, w.Body.String())
			}
		})
	}
	body := `{"stream_usage_injection":true,"affinity_last_resort_max_context_tokens":120000,"affinity_standard_max_context_tokens":60000}`
	if w := request(h, cfg, cookie, "PUT", "/api/data-plane-settings", body); w.Code != 200 {
		t.Fatalf("valid affinity update: %d %s", w.Code, w.Body.String())
	}
	got := request(h, cfg, cookie, "GET", "/api/data-plane-settings", "").Body.String()
	if !strings.Contains(got, `"affinity_last_resort_max_context_tokens":120000`) ||
		!strings.Contains(got, `"affinity_standard_max_context_tokens":60000`) {
		t.Fatalf("stored affinity not returned: %s", got)
	}
	last := repo.audits[len(repo.audits)-1]
	if !strings.Contains(string(last.Payload), `"affinity_last_resort_max_context_tokens":120000`) ||
		!strings.Contains(string(last.Payload), `"affinity_standard_max_context_tokens":60000`) {
		t.Fatalf("affinity change not audited: %+v", last)
	}
}

func TestModelMetadataOnlyLockDoesNotProvideBilling(t *testing.T) {
	h, repo, cfg, cookie := testAPI(t)
	repo.models["example"] = store.Model{
		ID: "example", Enabled: true, Billing: store.Billing{Input: new(1.0)},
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

func TestUsageRequestListAcceptsRepeatedFilters(t *testing.T) {
	_, repo, cfg, cookie := testAPI(t)
	h := NewRouterWithUsage(cfg, repo, metrics.New())
	upstreamA, upstreamB := uuid.NewString(), uuid.NewString()
	keyA, keyB := uuid.NewString(), uuid.NewString()
	w := request(h, cfg, cookie, "GET", "/api/requests?model=a&model=b&upstream="+upstreamA+"&upstream="+upstreamB+"&status=200&status=503&downstream_key="+keyA+"&downstream_key="+keyB+"&outcome=success&outcome=upstream_error", "")
	if w.Code != 200 {
		t.Fatalf("request list: %d %s", w.Code, w.Body.String())
	}
	q := repo.requestFilter
	if len(q.Models) != 2 || q.Models[0] != "a" || q.Models[1] != "b" {
		t.Fatalf("models = %#v", q.Models)
	}
	if len(q.Upstreams) != 2 || q.Upstreams[0] != upstreamA || q.Upstreams[1] != upstreamB {
		t.Fatalf("upstreams = %#v", q.Upstreams)
	}
	if len(q.Statuses) != 2 || q.Statuses[0] != 200 || q.Statuses[1] != 503 {
		t.Fatalf("statuses = %#v", q.Statuses)
	}
	if len(q.DownstreamKeys) != 2 || q.DownstreamKeys[0] != keyA || q.DownstreamKeys[1] != keyB {
		t.Fatalf("downstream keys = %#v", q.DownstreamKeys)
	}
	if len(q.Outcomes) != 2 || q.Outcomes[0] != "success" || q.Outcomes[1] != "upstream_error" {
		t.Fatalf("outcomes = %#v", q.Outcomes)
	}
	for _, tc := range []struct {
		query string
		code  int
	}{
		{"downstream_key=not-a-uuid", 400},
		{"outcome=bogus", 400},
		{"downstream_key=&outcome=&status=&source=", 200},
	} {
		got := request(h, cfg, cookie, "GET", "/api/requests?"+tc.query, "")
		if got.Code != tc.code {
			t.Fatalf("query %s: got %d, want %d (%s)", tc.query, got.Code, tc.code, got.Body.String())
		}
		if tc.code == 200 {
			if len(repo.requestFilter.DownstreamKeys) != 0 || len(repo.requestFilter.Outcomes) != 0 || len(repo.requestFilter.Statuses) != 0 || repo.requestFilter.Source != nil {
				t.Fatalf("blank filters were not ignored: %+v", repo.requestFilter)
			}
		}
	}
}

func TestUsageRequestListAcceptsThousandLimit(t *testing.T) {
	_, repo, cfg, cookie := testAPI(t)
	h := NewRouterWithUsage(cfg, repo, metrics.New())
	w := request(h, cfg, cookie, "GET", "/api/requests?limit=1000", "")
	if w.Code != 200 {
		t.Fatalf("request list limit 1000: %d %s", w.Code, w.Body.String())
	}
	if repo.requestFilter.Limit != 1001 {
		t.Fatalf("repo limit = %d, want 1001", repo.requestFilter.Limit)
	}
	w = request(h, cfg, cookie, "GET", "/api/requests?limit=1001", "")
	if w.Code != 400 {
		t.Fatalf("request list limit 1001: %d %s", w.Code, w.Body.String())
	}
}

// REQ-IMG-016: the image attempt budget is per upstream. A create that omits it
// stores the default of 1, an update must name it, the value is range-checked
// with the field path, and a value above 1 is refused while a serving core
// cannot enforce it.
func TestUpstreamImageMaxAttemptsContract(t *testing.T) {
	h, f, cfg, cookie := testAPI(t)
	const base = `,"kind":"api_key","base_url":"https://api.example.com","auth_style":"bearer","api_key":"secret-value-1234","enabled":true,"models":[]`
	create := func(name, extra string) *httptest.ResponseRecorder {
		return request(h, cfg, cookie, "POST", "/api/upstreams", `{"name":"`+name+`"`+base+extra+`}`)
	}
	update := func(id, extra string) *httptest.ResponseRecorder {
		return request(h, cfg, cookie, "PUT", "/api/upstreams/"+id, `{"name":"budget"`+base+`,"capabilities_revision":1`+extra+`}`)
	}

	w := create("default-budget", "")
	if w.Code != 201 || !strings.Contains(w.Body.String(), `"image_max_attempts":1`) {
		t.Fatalf("create without budget: %d %s", w.Code, w.Body.String())
	}
	var created store.Upstream
	_ = json.Unmarshal(w.Body.Bytes(), &created)
	if f.upstreams[created.ID].ImageMaxAttempts != 1 {
		t.Fatalf("stored budget = %d, want 1", f.upstreams[created.ID].ImageMaxAttempts)
	}

	for _, tc := range []struct {
		name   string
		extra  string
		status int
		field  string
	}{
		{"null", `,"image_max_attempts":null`, 422, "image_max_attempts"},
		{"zero", `,"image_max_attempts":0`, 422, "image_max_attempts"},
		{"above range", `,"image_max_attempts":11`, 422, "image_max_attempts"},
		{"wrong type", `,"image_max_attempts":"3"`, 400, ""},
	} {
		w = create(tc.name, tc.extra)
		if w.Code != tc.status || tc.field != "" && !strings.Contains(w.Body.String(), `"path":"`+tc.field+`"`) {
			t.Fatalf("%s budget: %d %s", tc.name, w.Code, w.Body.String())
		}
	}

	w = create("ten", `,"image_max_attempts":10`)
	if w.Code != 201 || !strings.Contains(w.Body.String(), `"image_max_attempts":10`) {
		t.Fatalf("create with 10: %d %s", w.Code, w.Body.String())
	}
	var ten store.Upstream
	_ = json.Unmarshal(w.Body.Bytes(), &ten)
	if w = request(h, cfg, cookie, "GET", "/api/upstreams/"+ten.ID, ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"image_max_attempts":10`) {
		t.Fatalf("read back 10: %d %s", w.Code, w.Body.String())
	}

	// An update never preserves the previous budget, so the field is required.
	w = update(ten.ID, "")
	if w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"image_max_attempts"`) {
		t.Fatalf("update without budget: %d %s", w.Code, w.Body.String())
	}
	w = update(ten.ID, `,"image_max_attempts":null`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"image_max_attempts"`) {
		t.Fatalf("update with null budget: %d %s", w.Code, w.Body.String())
	}
	w = update(ten.ID, `,"image_max_attempts":2`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"image_max_attempts":2`) || f.upstreams[ten.ID].ImageMaxAttempts != 2 {
		t.Fatalf("update to 2: %d %s", w.Code, w.Body.String())
	}

	// A serving core without the capability blocks every write above 1 on both
	// verbs, while the default of 1 stays writable.
	f.coreFeatures = map[string]bool{store.FeatureImageAttemptBudget: false}
	w = update(ten.ID, `,"image_max_attempts":3`)
	if w.Code != 409 || !strings.Contains(w.Body.String(), `"code":"core_feature_unavailable"`) || !strings.Contains(w.Body.String(), `"path":"image_max_attempts"`) {
		t.Fatalf("gated update: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/upstreams/{upstream_id}", "PUT", w)
	w = create("gated-create", `,"image_max_attempts":3`)
	if w.Code != 409 || !strings.Contains(w.Body.String(), `"code":"core_feature_unavailable"`) {
		t.Fatalf("gated create: %d %s", w.Code, w.Body.String())
	}
	w = update(ten.ID, `,"image_max_attempts":1`)
	if w.Code != 200 || f.upstreams[ten.ID].ImageMaxAttempts != 1 {
		t.Fatalf("budget 1 must stay writable: %d %s", w.Code, w.Body.String())
	}
}

// The record tables read the per-row token dimensions and error attribution
// from the list payload; a row that never observed them stays null instead of
// collapsing to zero.
func TestUsageRequestListCarriesTokenDimensions(t *testing.T) {
	_, repo, cfg, cookie := testAPI(t)
	h := NewRouterWithUsage(cfg, repo, metrics.New())
	at := time.Now().UTC().Truncate(time.Second)
	input, cached, write, output, reasoning := int64(100), int64(40), int64(15), int64(60), int64(5)
	// Distinct values: a swap of error_class and error_code must fail this test.
	class, code := "upstream_stream_error", "conversion_failed"
	repo.requests = []store.RequestSummary{
		{EventID: uuid.NewString(), RequestID: "gateway", OccurredAt: at, Outcome: "upstream_error", AttemptCount: 1, RequestCount: 1,
			InputTokens: &input, CachedInputTokens: &cached, CacheWriteTokens: &write, OutputTokens: &output, ReasoningTokens: &reasoning,
			ErrorClass: &class, ErrorCode: &code},
		{EventID: uuid.NewString(), RequestID: "imported", OccurredAt: at.Add(-time.Second), Outcome: "success", AttemptCount: 1, RequestCount: 5, Source: "imported-history"},
	}
	w := request(h, cfg, cookie, "GET", "/api/requests?limit=10&from="+url.QueryEscape(at.Add(-time.Hour).Format(time.RFC3339))+"&to="+url.QueryEscape(at.Add(time.Second).Format(time.RFC3339)), "")
	if w.Code != 200 {
		t.Fatalf("request list: %d %s", w.Code, w.Body.String())
	}
	dimensions := []string{"input_tokens", "cached_input_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens", "error_class", "error_code"}
	var page struct {
		Data []map[string]any `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	rows := map[string]map[string]any{}
	for _, row := range page.Data {
		id, _ := row["request_id"].(string)
		rows[id] = row
	}
	if got := rows["gateway"]; got == nil {
		t.Fatalf("gateway row missing: %s", w.Body.String())
	} else if got["input_tokens"] != float64(100) || got["cached_input_tokens"] != float64(40) ||
		got["cache_write_tokens"] != float64(15) || got["output_tokens"] != float64(60) || got["reasoning_tokens"] != float64(5) ||
		got["error_class"] != "upstream_stream_error" || got["error_code"] != "conversion_failed" {
		t.Fatalf("gateway dimensions = %#v", got)
	}
	if got := rows["imported"]; got == nil {
		t.Fatalf("imported row missing: %s", w.Body.String())
	} else {
		for _, key := range dimensions {
			if value, ok := got[key]; !ok || value != nil {
				t.Fatalf("imported row %s = %#v, want null", key, value)
			}
		}
	}
	contract(t, "/api/requests", "GET", w)

	// The paired totals are serialized under these names; the pairing itself is
	// proven by the store integration test, not by this fake repository.
	repo.overview = store.UsageOverview{UsageTotals: store.UsageTotals{Requests: 10, CachedInputTokensPaired: 350, InputTokensPaired: 850}}
	w = request(h, cfg, cookie, "GET", "/api/overview", "")
	if !strings.Contains(w.Body.String(), `"cached_input_tokens_paired":350`) || !strings.Contains(w.Body.String(), `"input_tokens_paired":850`) {
		t.Fatalf("overview paired totals: %s", w.Body.String())
	}
}
