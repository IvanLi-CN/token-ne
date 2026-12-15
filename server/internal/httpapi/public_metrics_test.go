package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/config"
	"github.com/IvanLi-CN/token-ne/server/internal/metrics"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/santhosh-tekuri/jsonschema/v6"
	"go.yaml.in/yaml/v3"
)

type publicMetricsFakeRepository struct {
	store.Repository
	usage     store.PublicTokenUsage
	instances []store.LiveInstance
	err       error
}

func (f publicMetricsFakeRepository) PublicTokenUsage(context.Context, time.Time) (store.PublicTokenUsage, error) {
	return f.usage, f.err
}

func (f publicMetricsFakeRepository) PublicTokenMetricInstances(context.Context) ([]store.LiveInstance, error) {
	return f.instances, f.err
}

type publicMetricsFakePeer struct {
	active PublicCoreInflight
	err    error
}

func (f publicMetricsFakePeer) Active(context.Context, string, string) (PublicCoreInflight, error) {
	return f.active, f.err
}

func publicMetricsFixture() store.PublicTokenUsage {
	now := time.Date(2026, 12, 10, 8, 0, 0, 0, time.UTC)
	loc, _ := time.LoadLocation(store.PublicTokenMetricsTimezone)
	localNow := now.In(loc)
	dayStart := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, loc)
	currentHour := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), localNow.Hour(), 0, 0, 0, loc)
	usage := store.PublicTokenUsage{
		TokensPerMinute: make([]store.PublicTokenPoint, 12),
		TodayTokens:     make([]store.PublicTokenPoint, 25),
		TokenActivity:   make([]store.PublicTokenDay, 90),
		ActivityStatus:  "partial",
	}
	for i := range usage.TokensPerMinute {
		value := int64(i * 10)
		usage.TokensPerMinute[i] = store.PublicTokenPoint{At: now.Add(-time.Duration(11-i) * 5 * time.Minute), Value: &value}
	}
	for i := range usage.TodayTokens {
		at := dayStart.Add(time.Duration(i) * time.Hour)
		var value *int64
		if !at.After(currentHour) {
			v := int64(i * 100)
			value = &v
		}
		usage.TodayTokens[i] = store.PublicTokenPoint{At: at.UTC(), Value: value}
	}
	firstDate := time.Date(localNow.Year(), localNow.Month(), localNow.Day()-89, 0, 0, 0, 0, loc)
	for i := range usage.TokenActivity {
		day := time.Date(firstDate.Year(), firstDate.Month(), firstDate.Day()+i, 0, 0, 0, 0, loc)
		if i == len(usage.TokenActivity)-1 {
			// The current local day is never complete, so the store leaves it null.
			usage.TokenActivity[i] = store.PublicTokenDay{Date: day.Format("2006-01-02")}
			continue
		}
		value := int64(i)
		usage.TokenActivity[i] = store.PublicTokenDay{Date: day.Format("2006-01-02"), Value: &value}
	}
	return usage
}

func TestPublicTokenMetricsContractAndCors(t *testing.T) {
	usage := publicMetricsFixture()
	now := usage.TokensPerMinute[len(usage.TokensPerMinute)-1].At
	instances := []store.LiveInstance{{ID: "instance", Address: "core:8080", State: "running", Weight: 100, LiveSupported: true, HeartbeatAt: metricsTimePtr(now)}}
	peer := publicMetricsFakePeer{active: PublicCoreInflight{CapturedAt: now, Inflight: 7}}
	repo := publicMetricsFakeRepository{usage: usage, instances: instances}
	api := publicTokenMetricsAPI{repo: repo, peer: peer, now: func() time.Time { return now }, origins: publicMetricsOrigins("")}
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, publicTokenMetricsPath, nil)
	r.Header.Set("Origin", "https://ivanli.cc")
	api.get(w, r)
	if w.Code != http.StatusOK || w.Header().Get("Access-Control-Allow-Origin") != "https://ivanli.cc" || w.Header().Get("Cache-Control") != "public, max-age=15, s-maxage=30, stale-while-revalidate=30" {
		t.Fatalf("response: status=%d headers=%v body=%s", w.Code, w.Header(), w.Body.String())
	}
	contract(t, publicTokenMetricsPath, http.MethodGet, w)
	var body map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body) != 5 {
		t.Fatalf("top-level keys = %v", body)
	}
	var schema map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &schema); err != nil {
		t.Fatal(err)
	}
	if err := validatePublicOpenAPI(t, schema); err != nil {
		t.Fatalf("OpenAPI response validation: %v", err)
	}
	for _, key := range []string{"kind", "tokensPerMinute", "parallelCalls", "todayTokens", "tokenActivity90d"} {
		if _, ok := body[key]; !ok {
			t.Fatalf("missing %s", key)
		}
	}
	var response publicTokenMetricsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if response.Kind != "token-ne" || response.TokensPerMinute.Value != 110 || response.ParallelCalls.Value != 7 || response.TodayTokens.Value != 1600 {
		t.Fatalf("response values: %+v", response)
	}
	if len(response.TokensPerMinute.Trend.Points) != 12 || len(response.ParallelCalls.Trend.Points) != 12 || len(response.TodayTokens.Trend.Points) != 25 {
		t.Fatalf("trend lengths = %d/%d/%d", len(response.TokensPerMinute.Trend.Points), len(response.ParallelCalls.Trend.Points), len(response.TodayTokens.Trend.Points))
	}
	if response.TokensPerMinute.Trend.Points[11].Value == nil || *response.TokensPerMinute.Trend.Points[11].Value != response.TokensPerMinute.Value || response.ParallelCalls.Trend.Points[11].Value == nil || *response.ParallelCalls.Trend.Points[11].Value != response.ParallelCalls.Value {
		t.Fatal("recent trends do not end with the current value")
	}
	if response.TodayTokens.Trend.Points[16].Value == nil || *response.TodayTokens.Trend.Points[16].Value != response.TodayTokens.Value || response.TodayTokens.Trend.Points[17].Value != nil || response.TodayTokens.Trend.Points[24].Value != nil {
		t.Fatal("today trend current/future points are misaligned")
	}
	if len(response.TokenActivity90d.Points) != 90 || response.TokenActivity90d.Status != "partial" || response.TokenActivity90d.Points[89].Value != nil {
		t.Fatalf("activity = %+v", response.TokenActivity90d)
	}
	if strings.Contains(w.Body.String(), "request_id") || strings.Contains(w.Body.String(), "upstream") || strings.Contains(w.Body.String(), "credential") {
		t.Fatal("public aggregate leaked request or identifier data")
	}
	plain := httptest.NewRecorder()
	api.get(plain, httptest.NewRequest(http.MethodGet, publicTokenMetricsPath, nil))
	if plain.Code != http.StatusOK || plain.Header().Get("Access-Control-Allow-Origin") != "" || !strings.Contains(plain.Header().Get("Vary"), "Origin") {
		t.Fatalf("origin-less response must still vary on Origin: %d %v", plain.Code, plain.Header())
	}

	preflight := httptest.NewRecorder()
	preflightReq := httptest.NewRequest(http.MethodOptions, publicTokenMetricsPath, nil)
	preflightReq.Header.Set("Origin", "https://ivanli.cc")
	preflightReq.Header.Set("Access-Control-Request-Method", "GET")
	preflightReq.Header.Set("Access-Control-Request-Headers", "content-type, x-request-id")
	api.options(preflight, preflightReq)
	if preflight.Code != http.StatusNoContent || preflight.Header().Get("Access-Control-Allow-Origin") != "https://ivanli.cc" {
		t.Fatalf("preflight: %d %v", preflight.Code, preflight.Header())
	}
	if preflight.Header().Get("Access-Control-Allow-Headers") != "Accept, Content-Type, X-Request-Id" {
		t.Fatalf("preflight headers = %v", preflight.Header())
	}
	deniedPreflight := httptest.NewRecorder()
	deniedPreflightReq := httptest.NewRequest(http.MethodOptions, publicTokenMetricsPath, nil)
	deniedPreflightReq.Header.Set("Origin", "https://ivanli.cc")
	deniedPreflightReq.Header.Set("Access-Control-Request-Method", "POST")
	api.options(deniedPreflight, deniedPreflightReq)
	if deniedPreflight.Code != http.StatusForbidden || deniedPreflight.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("disallowed preflight method: %d", deniedPreflight.Code)
	}
	denied := httptest.NewRecorder()
	deniedReq := httptest.NewRequest(http.MethodGet, publicTokenMetricsPath, nil)
	deniedReq.Header.Set("Origin", "https://evil.example")
	api.get(denied, deniedReq)
	if denied.Code != http.StatusForbidden || denied.Header().Get("Access-Control-Allow-Origin") != "" || denied.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("disallowed origin: %d %v", denied.Code, denied.Header())
	}

	h := NewRouterWithUsage(config.Config{PublicOrigin: "https://admin.example"}, repo, metrics.New(), publicTokenMetricsRegistrar(repo, peer, func() time.Time { return now }))
	anonymous := httptest.NewRecorder()
	anonymousReq := httptest.NewRequest(http.MethodGet, publicTokenMetricsPath, nil)
	anonymousReq.Header.Set("Origin", "https://ivanli.cc")
	h.ServeHTTP(anonymous, anonymousReq)
	if anonymous.Code != http.StatusOK || anonymous.Header().Get("Cache-Control") != "public, max-age=15, s-maxage=30, stale-while-revalidate=30" {
		t.Fatalf("router response: %d headers=%v body=%s", anonymous.Code, anonymous.Header(), anonymous.Body.String())
	}
	management := httptest.NewRecorder()
	h.ServeHTTP(management, httptest.NewRequest(http.MethodGet, "/api/version", nil))
	if management.Code != http.StatusOK || management.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("management version route: %d", management.Code)
	}
	crossWrite := httptest.NewRecorder()
	crossWriteReq := httptest.NewRequest(http.MethodPost, publicTokenMetricsPath, nil)
	crossWriteReq.Header.Set("Origin", "https://evil.example")
	h.ServeHTTP(crossWrite, crossWriteReq)
	if crossWrite.Code != http.StatusForbidden {
		t.Fatalf("cross-origin write on public path: %d", crossWrite.Code)
	}
	sameWrite := httptest.NewRecorder()
	sameWriteReq := httptest.NewRequest(http.MethodPost, publicTokenMetricsPath, nil)
	sameWriteReq.Header.Set("Origin", "https://admin.example")
	h.ServeHTTP(sameWrite, sameWriteReq)
	if sameWrite.Code != http.StatusNotFound {
		t.Fatalf("same-origin write on public path: %d", sameWrite.Code)
	}
}

func TestPublicTokenMetricsRequiresCurrentTrendAndFreshGauge(t *testing.T) {
	usage := publicMetricsFixture()
	now := usage.TokensPerMinute[len(usage.TokensPerMinute)-1].At
	usage.TokensPerMinute[11].Value = nil
	repo := publicMetricsFakeRepository{usage: usage}
	api := publicTokenMetricsAPI{repo: repo, peer: publicMetricsFakePeer{active: PublicCoreInflight{CapturedAt: now, Inflight: 1}}, now: func() time.Time { return now }, origins: publicMetricsOrigins("")}
	w := httptest.NewRecorder()
	api.get(w, httptest.NewRequest(http.MethodGet, publicTokenMetricsPath, nil))
	if w.Code != http.StatusServiceUnavailable || strings.Contains(w.Body.String(), "database") {
		t.Fatalf("missing current point: %d %s", w.Code, w.Body.String())
	}

	usage = publicMetricsFixture()
	repo.usage = usage
	repo.instances = []store.LiveInstance{{ID: "instance", Address: "core:8080", State: "running", Weight: 100, LiveSupported: true, HeartbeatAt: metricsTimePtr(now.Add(-31 * time.Second))}}
	api.repo = repo
	w = httptest.NewRecorder()
	api.get(w, httptest.NewRequest(http.MethodGet, publicTokenMetricsPath, nil))
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("stale in-flight observation: %d %s", w.Code, w.Body.String())
	}

	repo.instances = []store.LiveInstance{{ID: "instance", Address: "core:8080", State: "running", Weight: 100, LiveSupported: true, HeartbeatAt: metricsTimePtr(now)}}
	api.repo = repo
	api.peer = publicMetricsFakePeer{active: PublicCoreInflight{CapturedAt: now.Add(-31 * time.Second), Inflight: 1}}
	w = httptest.NewRecorder()
	api.get(w, httptest.NewRequest(http.MethodGet, publicTokenMetricsPath, nil))
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("stale live snapshot: %d %s", w.Code, w.Body.String())
	}
}

func metricsTimePtr(value time.Time) *time.Time { return &value }

func TestPublicTokenMetricsAllowsConfiguredOrigins(t *testing.T) {
	t.Setenv(publicMetricsOriginsEnv, "https://ivanli.cc, https://console.ivanli.cc")
	usage := publicMetricsFixture()
	now := usage.TokensPerMinute[len(usage.TokensPerMinute)-1].At
	instances := []store.LiveInstance{{ID: "instance", Address: "core:8080", State: "running", Weight: 100, LiveSupported: true, HeartbeatAt: metricsTimePtr(now)}}
	repo := publicMetricsFakeRepository{usage: usage, instances: instances}
	peer := publicMetricsFakePeer{active: PublicCoreInflight{CapturedAt: now, Inflight: 7}}
	mux := http.NewServeMux()
	publicTokenMetricsRegistrar(repo, peer, func() time.Time { return now })(mux)
	for _, origin := range []string{"https://ivanli.cc", "https://console.ivanli.cc"} {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodGet, publicTokenMetricsPath, nil)
		request.Header.Set("Origin", origin)
		mux.ServeHTTP(recorder, request)
		if recorder.Code != http.StatusOK || recorder.Header().Get("Access-Control-Allow-Origin") != origin {
			t.Fatalf("origin %s: status=%d headers=%v", origin, recorder.Code, recorder.Header())
		}
	}
	blocked := httptest.NewRecorder()
	blockedRequest := httptest.NewRequest(http.MethodGet, publicTokenMetricsPath, nil)
	blockedRequest.Header.Set("Origin", "https://evil.example")
	mux.ServeHTTP(blocked, blockedRequest)
	if blocked.Code != http.StatusForbidden || blocked.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("unlisted origin: status=%d headers=%v", blocked.Code, blocked.Header())
	}
	if fallback := publicMetricsOrigins("https://ivanli.cc, not-an-origin"); len(fallback) != 1 {
		t.Fatalf("malformed entry should narrow to the blog origin, got %v", fallback)
	}
}

func validatePublicOpenAPI(t *testing.T, value any) error {
	t.Helper()
	contractBytes, err := os.ReadFile("../../../openapi.yaml")
	if err != nil {
		return err
	}
	var spec map[string]any
	if err := yaml.Unmarshal(contractBytes, &spec); err != nil {
		return err
	}
	components := spec["components"].(map[string]any)
	paths := spec["paths"].(map[string]any)
	path := paths[publicTokenMetricsPath].(map[string]any)
	get := path["get"].(map[string]any)
	responses := get["responses"].(map[string]any)
	response := responses["200"].(map[string]any)
	content := response["content"].(map[string]any)
	media := content["application/json"].(map[string]any)
	schema := media["schema"].(map[string]any)
	doc := map[string]any{"components": components, "allOf": []any{schema}}
	compiler := jsonschema.NewCompiler()
	if err := compiler.AddResource("https://contract.test/public-metrics.json", doc); err != nil {
		return err
	}
	compiled, err := compiler.Compile("https://contract.test/public-metrics.json")
	if err != nil {
		return err
	}
	return compiled.Validate(value)
}
