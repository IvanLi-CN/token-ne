package httpapi

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

const publicTokenMetricsPath = "/api/public/metrics/v1/token-ne"

// publicMetricsOriginsEnv lists the browser origins that may read the anonymous
// aggregate; the console origin serves the visitor frontend too.
const publicMetricsOriginsEnv = "PUBLIC_METRICS_CORS_ORIGINS"

const publicMetricsDefaultOrigin = "https://ivanli.cc"

const publicMetricsCacheControl = store.PublicTokenMetricsCacheControl

type publicMetricsRepository interface {
	store.Repository
	PublicTokenUsage(context.Context, time.Time) (store.PublicTokenUsage, error)
	PublicTokenMetricInstances(context.Context) ([]store.LiveInstance, error)
}

// PublicCoreInflight is the bounded live observation the public card needs: one
// deduplicated downstream request count per core, never a request record.
type PublicCoreInflight struct {
	CapturedAt time.Time
	Inflight   int
}

type publicMetricsPeer interface {
	Active(context.Context, string, string) (PublicCoreInflight, error)
}

type publicMetricTrend struct {
	Range  string             `json:"range"`
	Points []publicTrendPoint `json:"points"`
}

type publicTrendPoint struct {
	Timestamp time.Time `json:"timestamp"`
	Value     *int64    `json:"value"`
}

type publicMetric struct {
	Value int64             `json:"value"`
	Trend publicMetricTrend `json:"trend"`
}

type publicTokenActivity struct {
	Status string                `json:"status"`
	Points []publicActivityPoint `json:"points"`
}

type publicActivityPoint struct {
	Date  string `json:"date"`
	Value *int64 `json:"value"`
}

type publicTokenMetricsResponse struct {
	Kind             string              `json:"kind"`
	TokensPerMinute  publicMetric        `json:"tokensPerMinute"`
	ParallelCalls    publicMetric        `json:"parallelCalls"`
	TodayTokens      publicMetric        `json:"todayTokens"`
	TokenActivity90d publicTokenActivity `json:"tokenActivity90d"`
}

type publicTokenMetricsAPI struct {
	repo    publicMetricsRepository
	peer    publicMetricsPeer
	now     func() time.Time
	origins map[string]struct{}
}

// PublicTokenMetricsRegistrar mounts the one anonymous read-only aggregate.
// CORS is limited to the configured consumers; every other API path remains unchanged.
func PublicTokenMetricsRegistrar(repo publicMetricsRepository, peer publicMetricsPeer) RouteRegistrar {
	return publicTokenMetricsRegistrar(repo, peer, time.Now)
}

// publicTokenMetricsRegistrar keeps the clock injectable so the route can be
// exercised through the real mux without depending on wall-clock time.
func publicTokenMetricsRegistrar(repo publicMetricsRepository, peer publicMetricsPeer, now func() time.Time) RouteRegistrar {
	origins := publicMetricsOrigins(os.Getenv(publicMetricsOriginsEnv))
	return func(m *http.ServeMux) {
		api := publicTokenMetricsAPI{repo: repo, peer: peer, now: now, origins: origins}
		m.HandleFunc("GET "+publicTokenMetricsPath, api.get)
		m.HandleFunc("OPTIONS "+publicTokenMetricsPath, api.options)
	}
}

func (a publicTokenMetricsAPI) options(w http.ResponseWriter, r *http.Request) {
	requestedHeaders := strings.ToLower(strings.TrimSpace(r.Header.Get("Access-Control-Request-Headers")))
	w.Header().Add("Vary", "Access-Control-Request-Method")
	w.Header().Add("Vary", "Access-Control-Request-Headers")
	if !a.cors(w, r) || r.Header.Get("Access-Control-Request-Method") != "GET" || !publicMetricsHeadersAllowed(requestedHeaders) {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusForbidden)
		return
	}
	w.Header().Set("Access-Control-Allow-Methods", "GET, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Accept, Content-Type, X-Request-Id")
	w.Header().Set("Access-Control-Max-Age", "600")
	w.WriteHeader(http.StatusNoContent)
}

func (a publicTokenMetricsAPI) cors(w http.ResponseWriter, r *http.Request) bool {
	origin := r.Header.Get("Origin")
	// The success response is publicly cacheable, so every variant must declare
	// Origin even when this request did not send one; otherwise a shared cache
	// could replay an Origin-less body to the blog origin.
	w.Header().Add("Vary", "Origin")
	if origin == "" {
		return true
	}
	if _, ok := a.origins[origin]; !ok {
		return false
	}
	w.Header().Set("Access-Control-Allow-Origin", origin)
	return true
}

// publicMetricsOrigins resolves the allowed readers. A blank value keeps the
// historical single blog origin, and one malformed entry falls back to it
// instead of widening the anonymous endpoint.
func publicMetricsOrigins(raw string) map[string]struct{} {
	value := strings.TrimSpace(raw)
	if value == "" {
		value = publicMetricsDefaultOrigin
	}
	origins := make(map[string]struct{})
	for _, entry := range strings.Split(value, ",") {
		origin := strings.TrimSpace(entry)
		if !validPublicMetricsOrigin(origin) {
			return map[string]struct{}{publicMetricsDefaultOrigin: {}}
		}
		origins[origin] = struct{}{}
	}
	return origins
}

func validPublicMetricsOrigin(origin string) bool {
	parsed, err := url.Parse(origin)
	if err != nil || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return false
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return false
	}
	return parsed.Host != "" && (parsed.Path == "" || parsed.Path == "/")
}

func publicMetricsHeadersAllowed(requested string) bool {
	if requested == "" {
		return true
	}
	for _, header := range strings.Split(requested, ",") {
		switch strings.TrimSpace(header) {
		case "accept", "content-type", "x-request-id":
		default:
			return false
		}
	}
	return true
}

func (a publicTokenMetricsAPI) get(w http.ResponseWriter, r *http.Request) {
	if !a.cors(w, r) {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusForbidden)
		return
	}
	w.Header().Set("Cache-Control", publicMetricsCacheControl)
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	now := a.now().UTC().Truncate(time.Second)
	usage, err := a.repo.PublicTokenUsage(ctx, now)
	if err != nil {
		writePublicMetricsUnavailable(w)
		return
	}
	parallelCalls, fresh, err := a.liveInflight(ctx, now)
	if err != nil || !fresh {
		writePublicMetricsUnavailable(w)
		return
	}
	if len(usage.TokensPerMinute) != 12 || len(usage.TodayTokens) != 25 || len(usage.TokenActivity) != 90 || !validPublicActivity(usage.TokenActivity, usage.ActivityStatus, now) || !validPublicTrend(usage.TokensPerMinute, usage.TodayTokens, now) {
		writePublicMetricsUnavailable(w)
		return
	}

	tpmPoints := make([]publicTrendPoint, len(usage.TokensPerMinute))
	for i, point := range usage.TokensPerMinute {
		tpmPoints[i] = publicTrendPoint{Timestamp: point.At.UTC(), Value: point.Value}
	}
	if usage.TokensPerMinute[len(usage.TokensPerMinute)-1].Value == nil || *usage.TokensPerMinute[len(usage.TokensPerMinute)-1].Value < 0 {
		writePublicMetricsUnavailable(w)
		return
	}
	parallelPoints := make([]publicTrendPoint, len(usage.TokensPerMinute))
	for i, point := range usage.TokensPerMinute {
		parallelPoints[i].Timestamp = point.At.UTC()
	}
	if parallelCalls < 0 {
		writePublicMetricsUnavailable(w)
		return
	}
	parallelPoints[len(parallelPoints)-1].Value = new(parallelCalls)
	todayPoints := make([]publicTrendPoint, len(usage.TodayTokens))
	var todayValue *int64
	for i, point := range usage.TodayTokens {
		todayPoints[i] = publicTrendPoint{Timestamp: point.At.UTC(), Value: point.Value}
		if point.Value != nil {
			if *point.Value < 0 {
				writePublicMetricsUnavailable(w)
				return
			}
			todayValue = point.Value
		}
	}
	if todayValue == nil {
		writePublicMetricsUnavailable(w)
		return
	}
	activity := make([]publicActivityPoint, len(usage.TokenActivity))
	for i, point := range usage.TokenActivity {
		activity[i] = publicActivityPoint{Date: point.Date, Value: point.Value}
	}
	writeJSON(w, http.StatusOK, publicTokenMetricsResponse{
		Kind: "token-ne",
		TokensPerMinute: publicMetric{Value: *usage.TokensPerMinute[len(usage.TokensPerMinute)-1].Value,
			Trend: publicMetricTrend{Range: "60m", Points: tpmPoints}},
		ParallelCalls:    publicMetric{Value: parallelCalls, Trend: publicMetricTrend{Range: "60m", Points: parallelPoints}},
		TodayTokens:      publicMetric{Value: *todayValue, Trend: publicMetricTrend{Range: "local-business-day", Points: todayPoints}},
		TokenActivity90d: publicTokenActivity{Status: usage.ActivityStatus, Points: activity},
	})
}

func validPublicActivity(points []store.PublicTokenDay, status string, now time.Time) bool {
	if status != "available" && status != "partial" && status != "unavailable" {
		return false
	}
	known := 0
	unknown := false
	localNow := now.In(mustPublicTimezone())
	location := mustPublicTimezone()
	day := time.Date(localNow.Year(), localNow.Month(), localNow.Day()-89, 0, 0, 0, 0, location)
	for _, point := range points {
		date, err := time.Parse("2006-01-02", point.Date)
		if err != nil || date.Format("2006-01-02") != point.Date || point.Date != day.Format("2006-01-02") {
			return false
		}
		day = time.Date(day.Year(), day.Month(), day.Day()+1, 0, 0, 0, 0, location)
		if point.Value != nil {
			if *point.Value < 0 {
				return false
			}
			known++
		} else {
			unknown = true
		}
	}
	// The 90th point is the current local day, which is never complete. A store
	// that reports it as known would claim a partial day as a finished one.
	if points[len(points)-1].Value != nil {
		return false
	}
	switch status {
	case "available":
		return known == len(points)
	case "partial":
		return known > 0 && unknown
	default:
		return known == 0
	}
}

func validPublicTrend(recent, today []store.PublicTokenPoint, now time.Time) bool {
	for i, point := range recent {
		if point.Value != nil && *point.Value < 0 || !point.At.Equal(now.Add(-time.Duration(11-i)*5*time.Minute)) {
			return false
		}
	}
	if recent[len(recent)-1].Value == nil {
		return false
	}
	location := mustPublicTimezone()
	localNow := now.In(location)
	dayStart := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, location)
	if !today[24].At.Equal(dayStart.AddDate(0, 0, 1).UTC()) {
		return false
	}
	currentHour := localNow.Hour()
	for i, point := range today {
		if point.Value != nil && *point.Value < 0 || !point.At.Equal(dayStart.Add(time.Duration(i)*time.Hour).UTC()) {
			return false
		}
		if i <= currentHour {
			if today[i].Value == nil {
				return false
			}
		} else if point.Value != nil {
			return false
		}
	}
	return true
}

func mustPublicTimezone() *time.Location {
	location, err := time.LoadLocation(store.PublicTokenMetricsTimezone)
	if err != nil {
		return time.FixedZone("UTC+08:00", 8*60*60)
	}
	return location
}

func writePublicMetricsUnavailable(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusServiceUnavailable)
	_, _ = w.Write([]byte(`{"error":"metrics_unavailable"}`))
}

func (a publicTokenMetricsAPI) liveInflight(ctx context.Context, now time.Time) (int64, bool, error) {
	if a.peer == nil {
		return 0, false, errors.New("live snapshot peer is unavailable")
	}
	instances, err := a.repo.PublicTokenMetricInstances(ctx)
	if err != nil {
		return 0, false, err
	}
	type result struct {
		inflight int64
		fresh    bool
		err      error
	}
	eligible := make([]store.LiveInstance, 0, len(instances))
	for _, instance := range instances {
		if instance.State == "running" || instance.State == "draining" {
			eligible = append(eligible, instance)
		}
	}
	results := make(chan result, len(eligible))
	sem := make(chan struct{}, 8)
	var workers sync.WaitGroup
	for _, instance := range eligible {
		instance := instance
		workers.Add(1)
		go func() {
			defer workers.Done()
			select {
			case sem <- struct{}{}:
			case <-ctx.Done():
				results <- result{err: ctx.Err()}
				return
			}
			defer func() { <-sem }()
			if !instance.LiveSupported || instance.Address == "" || instance.HeartbeatAt == nil || now.Sub(*instance.HeartbeatAt) > 30*time.Second || now.Sub(*instance.HeartbeatAt) < -5*time.Minute {
				results <- result{fresh: false}
				return
			}
			callCtx, cancel := context.WithTimeout(ctx, time.Second)
			defer cancel()
			active, peerErr := a.peer.Active(callCtx, instance.Address, instance.ID)
			if peerErr != nil {
				results <- result{err: peerErr}
				return
			}
			if active.CapturedAt.Before(now.Add(-30 * time.Second)) {
				results <- result{fresh: false}
				return
			}
			results <- result{inflight: int64(active.Inflight), fresh: true}
		}()
	}
	go func() {
		workers.Wait()
		close(results)
	}()
	total := int64(0)
	for value := range results {
		if value.err != nil {
			return 0, false, value.err
		}
		if !value.fresh {
			return 0, false, nil
		}
		total += value.inflight
	}
	return total, true, nil
}
