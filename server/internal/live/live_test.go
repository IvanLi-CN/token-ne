package live

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/cores"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

type fakeQueries struct {
	mu             sync.Mutex
	overview       store.UsageOverview
	requests       []store.RequestSummary
	instances      []store.LiveInstance
	events         []store.LiveEvent
	freshness      store.LiveFreshness
	egress         []store.LiveEgressStat
	trend          []store.LiveEgressBucket
	proxies        []store.EgressProxy
	upstreams      []store.Upstream
	series         []store.LiveSeriesPoint
	upstreamStats  []store.LiveUpstreamStat
	upstreamUsage  map[string]store.UpstreamUsageWindow
	upstreamM5     map[string]store.UpstreamLatency5m
	upstreamRecent []store.LiveEvent
	windowFrom     time.Time
	windowTo       time.Time
	windowNow      time.Time
	m5Now          time.Time
	recentFrom     time.Time
	recentTo       time.Time
	recentLimit    int
	candidates     map[string][]store.LiveCandidate
	recordedRoutes map[string]store.RecordedRoute
	affinity       map[store.AffinityKey]store.AffinitySnapshotKey
	affinityErr    error
	filter         store.RequestFilter
	err            error

	conversationUsage      []store.LiveUpstreamConversationUsage
	conversationPageModels map[string][]string
	modelUsage             []store.LiveUpstreamModelUsage
	conversations          []store.Conversation
	conversationFilter     store.ConversationFilter
	conversationNextCursor string
	// affinityCalls counts the builds of the working-set snapshot: the hub
	// builds it once per publish window, however many topics carry it.
	affinityCalls    int
	detailCalls      int
	detailUpstreamID string
	detailNow        time.Time
	detailDayStart   time.Time
	detailFrom       time.Time
	detailTo         time.Time
	detailKeys       []store.AffinityKey
	detailModels     []string
}

// The upstream-detail aggregate is one batched read per built page: the fake
// records its arguments so a test can count calls and assert the business-day
// window.
func (f *fakeQueries) LiveUpstreamConversations(_ context.Context, upstreamID string, keys []store.AffinityKey, now, dayStart time.Time) ([]store.LiveUpstreamConversationUsage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.detailCalls++
	f.detailUpstreamID, f.detailNow, f.detailDayStart = upstreamID, now, dayStart
	f.detailKeys = append([]store.AffinityKey{}, keys...)
	return append([]store.LiveUpstreamConversationUsage{}, f.conversationUsage...), f.err
}

func (f *fakeQueries) LiveUpstreamModels(_ context.Context, upstreamID string, models []string, now, dayStart time.Time) ([]store.LiveUpstreamModelUsage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.detailCalls++
	f.detailUpstreamID, f.detailNow, f.detailDayStart = upstreamID, now, dayStart
	f.detailModels = append([]string{}, models...)
	return append([]store.LiveUpstreamModelUsage{}, f.modelUsage...), f.err
}

func (f *fakeQueries) UsageOverviewRollup(context.Context, store.UsageRange) (store.UsageOverview, error) {
	return f.overview, f.err
}

func (f *fakeQueries) LiveTimeseriesRollup(context.Context, store.UsageRange, string) ([]store.LiveSeriesPoint, error) {
	return append([]store.LiveSeriesPoint{}, f.series...), f.err
}

func (f *fakeQueries) LiveUpstreamUsageWindow(_ context.Context, from, to, now time.Time) (map[string]store.UpstreamUsageWindow, error) {
	f.mu.Lock()
	f.windowFrom, f.windowTo, f.windowNow = from, to, now
	f.mu.Unlock()
	out := map[string]store.UpstreamUsageWindow{}
	for id, u := range f.upstreamUsage {
		out[id] = u
	}
	return out, f.err
}

func (f *fakeQueries) LiveUpstreamLatency5m(_ context.Context, now time.Time) (map[string]store.UpstreamLatency5m, error) {
	f.mu.Lock()
	f.m5Now = now
	f.mu.Unlock()
	out := map[string]store.UpstreamLatency5m{}
	for id, u := range f.upstreamM5 {
		out[id] = u
	}
	return out, f.err
}

func (f *fakeQueries) LiveConversationUsage(_ context.Context, keys []store.AffinityKey, from, to, now time.Time) (map[store.AffinityKey]store.ConversationUsage, error) {
	wanted := map[store.AffinityKey]bool{}
	for _, k := range keys {
		prompt := k.PromptCacheKey
		normalized, ok := normalizedPromptKey(&prompt)
		if !ok {
			continue
		}
		k.PromptCacheKey = normalized
		wanted[k] = true
	}
	out := map[store.AffinityKey]store.ConversationUsage{}
	for _, e := range f.events {
		if e.OccurredAt.Before(from) || !e.OccurredAt.Before(to) {
			continue
		}
		prompt, ok := normalizedPromptKey(e.PromptCacheKey)
		if !ok {
			continue
		}
		downstream := ""
		if e.DownstreamKeyID != nil {
			downstream = *e.DownstreamKeyID
		}
		key := store.AffinityKey{DownstreamKeyID: downstream, PromptCacheKey: prompt}
		if !wanted[key] {
			continue
		}
		u := out[key]
		u.Requests++
		if e.Outcome == "success" {
			u.SuccessRequests++
		} else {
			u.FailureRequests++
		}
		if e.TotalTokens != nil {
			u.TotalTokens += *e.TotalTokens
		}
		if e.InputTokens != nil {
			u.InputTokens += *e.InputTokens
		}
		if e.CachedInputTokens != nil {
			u.CachedInputTokens += *e.CachedInputTokens
		}
		if e.CostUSD != nil {
			if u.CostUSD == nil {
				u.CostUSD = new(float64)
			}
			*u.CostUSD += *e.CostUSD
			u.CostKnownRequests++
		}
		t := e.OccurredAt
		if u.FirstOccurredAt == nil || t.Before(*u.FirstOccurredAt) {
			u.FirstOccurredAt = &t
		}
		if u.LastOccurredAt == nil || t.After(*u.LastOccurredAt) {
			u.LastOccurredAt = &t
		}
		out[key] = u
	}
	return out, f.err
}

func (f *fakeQueries) LiveConversationRecent(_ context.Context, keys []store.AffinityKey, from, to, now time.Time, perKey int) (map[store.AffinityKey][]store.RequestSummary, error) {
	wanted := map[store.AffinityKey]bool{}
	for _, k := range keys {
		prompt := k.PromptCacheKey
		normalized, ok := normalizedPromptKey(&prompt)
		if !ok {
			continue
		}
		k.PromptCacheKey = normalized
		wanted[k] = true
	}
	out := map[store.AffinityKey][]store.RequestSummary{}
	for _, e := range f.events {
		if e.OccurredAt.Before(from) || !e.OccurredAt.Before(to) {
			continue
		}
		prompt, ok := normalizedPromptKey(e.PromptCacheKey)
		if !ok {
			continue
		}
		downstream := ""
		if e.DownstreamKeyID != nil {
			downstream = *e.DownstreamKeyID
		}
		key := store.AffinityKey{DownstreamKeyID: downstream, PromptCacheKey: prompt}
		if !wanted[key] {
			continue
		}
		out[key] = append(out[key], e.RequestSummary)
	}
	for key, rows := range out {
		sort.Slice(rows, func(i, j int) bool {
			if !rows[i].OccurredAt.Equal(rows[j].OccurredAt) {
				return rows[i].OccurredAt.After(rows[j].OccurredAt)
			}
			return rows[i].EventID > rows[j].EventID
		})
		if len(rows) > perKey {
			rows = rows[:perKey]
		}
		out[key] = rows
	}
	return out, f.err
}

func (f *fakeQueries) LiveUpstreamConversationPage(_ context.Context, upstreamID string, from, to, now time.Time, afterDownstream, afterPrompt string, limit int) ([]store.UpstreamConversationRow, bool, error) {
	f.mu.Lock()
	f.detailCalls++
	f.detailUpstreamID, f.detailNow, f.detailFrom, f.detailTo = upstreamID, now, from, to
	f.mu.Unlock()
	rows := make([]store.UpstreamConversationRow, 0, len(f.conversationUsage))
	for _, u := range f.conversationUsage {
		key := "ck:" + u.DownstreamKeyID + ":" + u.PromptCacheKey
		if (afterDownstream != "" || afterPrompt != "") && key <= "ck:"+afterDownstream+":"+afterPrompt {
			continue
		}
		rows = append(rows, store.UpstreamConversationRow{
			DownstreamKeyID: u.DownstreamKeyID, PromptCacheKey: u.PromptCacheKey,
			Models:   f.conversationPageModels[key],
			Requests: u.Requests, SuccessRequests: u.SuccessRequests, FailureRequests: u.FailureRequests,
			TotalTokens: u.TotalTokens, CachedInputTokens: u.CachedInputTokens,
			CostUSD: u.CostUSD, LastOccurredAt: u.LastAt,
		})
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].DownstreamKeyID != rows[j].DownstreamKeyID {
			return rows[i].DownstreamKeyID < rows[j].DownstreamKeyID
		}
		return rows[i].PromptCacheKey < rows[j].PromptCacheKey
	})
	hasMore := len(rows) > limit
	if hasMore {
		rows = rows[:limit]
	}
	return rows, hasMore, f.err
}

func (f *fakeQueries) LiveUpstreamModelPage(_ context.Context, upstreamID string, from, to, now time.Time, afterModel string, limit int) ([]store.UpstreamModelRow, bool, error) {
	f.mu.Lock()
	f.detailCalls++
	f.detailUpstreamID, f.detailNow, f.detailFrom, f.detailTo = upstreamID, now, from, to
	f.mu.Unlock()
	rows := make([]store.UpstreamModelRow, 0, len(f.modelUsage))
	for _, u := range f.modelUsage {
		if afterModel != "" && u.Model <= afterModel {
			continue
		}
		rows = append(rows, store.UpstreamModelRow{
			Model: u.Model, Requests: u.Requests, TotalTokens: u.TotalTokens,
			CachedInputTokens: u.CachedInputTokens, CostUSD: u.CostUSD, LastOccurredAt: u.LastAt,
		})
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].Model < rows[j].Model })
	hasMore := len(rows) > limit
	if hasMore {
		rows = rows[:limit]
	}
	return rows, hasMore, f.err
}

func (f *fakeQueries) LiveUpstreamConversationLatency(_ context.Context, upstreamID string, keys []store.AffinityKey, from, to, now time.Time) (map[store.AffinityKey]store.UpstreamLatencyPair, error) {
	f.mu.Lock()
	f.detailUpstreamID, f.detailNow, f.detailFrom, f.detailTo = upstreamID, now, from, to
	f.detailKeys = append([]store.AffinityKey{}, keys...)
	f.mu.Unlock()
	out := map[store.AffinityKey]store.UpstreamLatencyPair{}
	for _, u := range f.conversationUsage {
		prompt := u.PromptCacheKey
		if normalized, ok := normalizedPromptKey(&prompt); ok {
			prompt = normalized
		}
		key := store.AffinityKey{DownstreamKeyID: u.DownstreamKeyID, PromptCacheKey: prompt}
		out[key] = store.UpstreamLatencyPair{M5: u.M5, Window: u.Today}
	}
	return out, f.err
}

func (f *fakeQueries) LiveUpstreamModelLatency(_ context.Context, upstreamID string, models []string, from, to, now time.Time) (map[string]store.UpstreamLatencyPair, error) {
	f.mu.Lock()
	f.detailUpstreamID, f.detailNow, f.detailFrom, f.detailTo = upstreamID, now, from, to
	f.detailModels = append([]string{}, models...)
	f.mu.Unlock()
	out := map[string]store.UpstreamLatencyPair{}
	for _, u := range f.modelUsage {
		out[u.Model] = store.UpstreamLatencyPair{M5: u.M5, Window: u.Today}
	}
	return out, f.err
}

func (f *fakeQueries) detailCallCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.detailCalls
}

func (f *fakeQueries) affinityCallCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.affinityCalls
}

func (f *fakeQueries) UsageOverview(context.Context, store.UsageRange) (store.UsageOverview, error) {
	return f.overview, f.err
}
func (f *fakeQueries) UsageTimeseries(context.Context, store.UsageRange, string) ([]store.UsagePoint, error) {
	return nil, f.err
}
func (f *fakeQueries) UsageRequests(_ context.Context, filter store.RequestFilter) ([]store.RequestSummary, error) {
	f.mu.Lock()
	f.filter = filter
	f.mu.Unlock()
	return append([]store.RequestSummary{}, f.requests...), f.err
}
func (f *fakeQueries) LiveInstances(context.Context) ([]store.LiveInstance, error) {
	return append([]store.LiveInstance{}, f.instances...), f.err
}
func (f *fakeQueries) LiveEvents(_ context.Context, _, _ time.Time, limit int) ([]store.LiveEvent, error) {
	events := f.events
	if len(events) > limit {
		events = events[:limit]
	}
	return append([]store.LiveEvent{}, events...), f.err
}
func (f *fakeQueries) LiveFreshness(context.Context, time.Time) (store.LiveFreshness, error) {
	return f.freshness, f.err
}
func (f *fakeQueries) LiveEgressCounts(context.Context, time.Time) ([]store.LiveEgressStat, error) {
	return append([]store.LiveEgressStat{}, f.egress...), f.err
}
func (f *fakeQueries) LiveEgressTrend(context.Context, time.Time, time.Time) ([]store.LiveEgressBucket, error) {
	return append([]store.LiveEgressBucket{}, f.trend...), f.err
}
func (f *fakeQueries) LiveTimeseries(context.Context, store.UsageRange, string) ([]store.LiveSeriesPoint, error) {
	return append([]store.LiveSeriesPoint{}, f.series...), f.err
}
func (f *fakeQueries) LiveUpstreamStats(context.Context, time.Time) ([]store.LiveUpstreamStat, error) {
	return append([]store.LiveUpstreamStat{}, f.upstreamStats...), f.err
}
func (f *fakeQueries) LiveUpstreamRecent(_ context.Context, from, to time.Time, limit int) ([]store.LiveEvent, error) {
	f.mu.Lock()
	f.recentFrom, f.recentTo, f.recentLimit = from, to, limit
	f.mu.Unlock()
	return append([]store.LiveEvent{}, f.upstreamRecent...), f.err
}
func (f *fakeQueries) LiveRoutingCandidates(context.Context, []string) (map[string][]store.LiveCandidate, error) {
	return f.candidates, f.err
}
func (f *fakeQueries) RecordedRoutes(context.Context, []string) (map[string]store.RecordedRoute, error) {
	return f.recordedRoutes, f.err
}
func (f *fakeQueries) EgressProxies(context.Context) ([]store.EgressProxy, error) {
	// The real store hides retired profiles from the panel; members are read
	// through EgressProxyMembers instead.
	out := []store.EgressProxy{}
	for _, p := range f.proxies {
		if p.RetiredAt == nil {
			out = append(out, p)
		}
	}
	return out, f.err
}

func (f *fakeQueries) EgressProxyMembers(_ context.Context, ids []string) (map[string]store.EgressProxy, error) {
	out := make(map[string]store.EgressProxy, len(ids))
	for _, p := range f.proxies {
		out[p.ID] = p
	}
	return out, f.err
}

// A window that holds more terminal events than one tick reads must say so:
// the counters and the memberships below describe part of it, and a caller may
// not read an absent conversation as one that left the working set.
func TestWorkingSetTruncationIsReported(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	const upA = "0193f0c2-7b1a-7c3e-9f00-0000000000b1"
	downstream, prompt, model := "d-trunc", "p-trunc", "m-trunc"
	ptr := func(v string) *string { return &v }
	events := make([]store.LiveEvent, 0, workingSetEventLimit+1)
	for i := 0; i <= workingSetEventLimit; i++ {
		events = append(events, store.LiveEvent{RequestSummary: store.RequestSummary{
			EventID: "ev-trunc", RequestID: "req-trunc",
			OccurredAt: now.Add(-time.Second), Outcome: "success", AttemptCount: 1,
			PromptCacheKey: &prompt, DownstreamKeyID: &downstream, ResolvedModel: &model,
			UpstreamID: ptr(upA), AffinitySource: ptr("exact"),
		}})
	}
	f := &fakeQueries{
		events:    events,
		upstreams: []store.Upstream{{ID: upA, Name: "up-a"}},
		affinity: map[store.AffinityKey]store.AffinitySnapshotKey{
			{DownstreamKeyID: downstream, PromptCacheKey: prompt}: {
				Epoch: 1,
				Exacts: []store.AffinityBinding{{
					ResolvedModelID: model, RequestedModel: model, UpstreamID: upA, Source: "automatic", Generation: 1,
				}},
			},
		},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, uerr := h.buildConversations(context.Background(), ConversationsParams{Limit: 50, Sort: "last_invocation"}, ActivePayload{})
	if uerr != nil {
		t.Fatalf("conversations unavailable: %+v", uerr)
	}
	if out := payload.(ConversationsPayload); !out.WorkingSetTruncated {
		t.Fatalf("conversation truncation = false, want true")
	}
	if payload, uerr := h.buildUpstreams(context.Background(), UpstreamsParams{Window: "24h"}, ActivePayload{}); uerr != nil {
		t.Fatalf("upstreams unavailable: %+v", uerr)
	} else if out := payload.(UpstreamsPayload); !out.WorkingSetTruncated {
		t.Fatalf("upstream truncation = false, want true")
	}
	params := UpstreamDetailParams{UpstreamID: upA, Section: "conversations", Limit: 20}
	if payload, uerr := h.buildUpstreamDetail(context.Background(), params, ActivePayload{}); uerr != nil {
		t.Fatalf("upstream detail unavailable: %+v", uerr)
	} else if out := payload.(UpstreamDetailPayload); !out.WindowTruncated {
		t.Fatalf("detail truncation = false, want true")
	}
}

func (f *fakeQueries) Upstreams(context.Context) ([]store.Upstream, error) {
	return append([]store.Upstream{}, f.upstreams...), f.err
}

func (f *fakeQueries) Conversations(_ context.Context, filter store.ConversationFilter) (store.ConversationPage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.conversationFilter = filter
	return store.ConversationPage{Conversations: append([]store.Conversation{}, f.conversations...), NextCursor: f.conversationNextCursor}, f.err
}

func TestConversationMembershipAllowsMissingDownstreamKey(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	prompt := "prompt-only"
	model := "model-only"
	f := &fakeQueries{events: []store.LiveEvent{{RequestSummary: store.RequestSummary{
		EventID: "evt", RequestID: "req", OccurredAt: now.Add(-2 * time.Second), Outcome: "success",
		PromptCacheKey: &prompt, DownstreamKeyID: nil, ResolvedModel: &model,
	}}}}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	active := ActivePayload{Records: []cores.ActiveRecord{{
		RequestID: "req-active", InstanceID: "core", PromptCacheKey: &prompt, DownstreamKeyID: nil,
		StartedAt: now.Add(-10 * time.Minute), Phase: "requesting",
	}}}
	payload, err := h.buildConversations(context.Background(), ConversationsParams{Limit: 50, Sort: "last_invocation"}, active)
	if err != nil {
		t.Fatal(err)
	}
	out := payload.(ConversationsPayload)
	if got := len(out.Conversations); got != 1 {
		t.Fatalf("conversations without downstream_key_id = %d, want 1", got)
	}
	c := out.Conversations[0]
	if c.DownstreamKeyID != nil || c.PromptCacheKey == nil || *c.PromptCacheKey != prompt {
		t.Fatalf("prompt-only conversation = %+v", c)
	}
	if !c.FirstAt.Equal(now.Add(-2*time.Second)) || !c.LastAt.Equal(now.Add(-2*time.Second)) {
		t.Fatalf("prompt-only first/last = %s/%s, want terminal event times", c.FirstAt, c.LastAt)
	}
}

func TestConversationActiveOnlyTimestampsUseStartedAt(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	firstStarted := now.Add(-5 * time.Second)
	lastStarted := now.Add(-2 * time.Second)
	prompt, downstream, model := "active-only", "downstream-active", "model-active"
	f := &fakeQueries{}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	active := ActivePayload{Records: []cores.ActiveRecord{
		{
			RequestID: "req-active-only-1", InstanceID: "core", Phase: "requesting",
			StartedAt: lastStarted, PromptCacheKey: &prompt, DownstreamKeyID: &downstream, ResolvedModel: &model,
		},
		{
			RequestID: "req-active-only-2", InstanceID: "core", Phase: "requesting",
			StartedAt: firstStarted, PromptCacheKey: &prompt, DownstreamKeyID: &downstream, ResolvedModel: &model,
		},
	}}
	payload, uerr := h.buildConversations(context.Background(), ConversationsParams{Limit: 50, Sort: "last_invocation"}, active)
	if uerr != nil {
		t.Fatalf("conversations unavailable: %+v", uerr)
	}
	out := payload.(ConversationsPayload)
	if len(out.Conversations) != 1 {
		t.Fatalf("conversations = %d, want 1", len(out.Conversations))
	}
	c := out.Conversations[0]
	if c.FirstAt.IsZero() || c.LastAt.IsZero() || !c.FirstAt.Equal(firstStarted) || !c.LastAt.Equal(lastStarted) {
		t.Fatalf("active-only first/last = %s/%s, want %s/%s", c.FirstAt, c.LastAt, firstStarted, lastStarted)
	}
}

func TestHeatmapRejectsWindowKeyEvenWhenEmpty(t *testing.T) {
	valid := parseSpec("live.heatmap", json.RawMessage(`{"metric":"requests","interval":"5m","from":"2026-12-07T00:00:00Z"}`))
	if valid.paramErr != nil {
		t.Fatalf("valid heatmap params rejected: %+v", valid.paramErr)
	}
	for _, params := range []string{
		`{"metric":"requests","interval":"5m","from":"2026-12-07T00:00:00Z","window":""}`,
		`{"metric":"requests","interval":"5m","from":"2026-12-07T00:00:00Z","window":"24h"}`,
	} {
		s := parseSpec("live.heatmap", json.RawMessage(params))
		if s.paramErr == nil || s.paramErr.Code != "invalid_params" {
			t.Fatalf("heatmap params %s accepted: %+v", params, s.paramErr)
		}
	}
	if got := refreshInterval("live.heatmap"); got != time.Second {
		t.Fatalf("heatmap refresh = %s, want 1s", got)
	}
}

func TestAllWindowTimeseriesCompactionReportsEffectiveInterval(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	count := maxSeriesPoints*2 + 5
	series := make([]store.LiveSeriesPoint, 0, count)
	for i := range count {
		series = append(series, store.LiveSeriesPoint{
			Bucket:      now.Add(-time.Duration(count-i) * 24 * time.Hour),
			UsageTotals: store.UsageTotals{Requests: 1},
		})
	}
	f := &fakeQueries{series: series}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, err := h.buildTimeseries(context.Background(), TimeseriesParams{Metric: "requests", Window: "all"})
	if err != nil {
		t.Fatal(err)
	}
	out := payload.(TimeseriesPayload)
	if len(out.Points) > maxSeriesPoints {
		t.Fatalf("compacted points = %d, limit %d", len(out.Points), maxSeriesPoints)
	}
	if out.Interval != "3d" {
		t.Fatalf("compacted interval = %q, want 3d", out.Interval)
	}
}

func TestHeatmapTimeseriesCompactsOversizedSeries(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	from := now.Add(-7 * 24 * time.Hour)
	count := maxSeriesPoints * 2
	series := make([]store.LiveSeriesPoint, 0, count)
	for i := range count {
		series = append(series, store.LiveSeriesPoint{
			Bucket:      from.Add(time.Duration(i) * 5 * time.Minute),
			UsageTotals: store.UsageTotals{Requests: 1},
		})
	}
	f := &fakeQueries{series: series}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, err := h.buildTimeseries(context.Background(), TimeseriesParams{
		Metric: "requests", Interval: "5m", From: &from, To: &now, Heatmap: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	out := payload.(TimeseriesPayload)
	if len(out.Points) > maxSeriesPoints || out.Interval != "10m" {
		t.Fatalf("heatmap points=%d interval=%q, want <=%d points at 10m", len(out.Points), out.Interval, maxSeriesPoints)
	}
}

func (f *fakeQueries) AffinityStatesFor(_ context.Context, keys []store.AffinityKey) (map[store.AffinityKey]store.AffinitySnapshotKey, error) {
	f.mu.Lock()
	f.affinityCalls++
	f.mu.Unlock()
	if f.affinityErr != nil {
		return nil, f.affinityErr
	}
	out := make(map[store.AffinityKey]store.AffinitySnapshotKey, len(keys))
	for _, key := range keys {
		if key.DownstreamKeyID == "" || key.PromptCacheKey == "" {
			continue
		}
		state, ok := f.affinity[key]
		if !ok {
			state = store.AffinitySnapshotKey{AffinityKey: key}
		}
		out[key] = state
	}
	return out, nil
}

type fakePeer struct {
	mu   sync.Mutex
	snap map[string]cores.LiveActive
	err  map[string]error
}

func (p *fakePeer) Active(_ context.Context, _, instance string) (cores.LiveActive, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.err[instance]; err != nil {
		return cores.LiveActive{}, err
	}
	return p.snap[instance], nil
}

func (p *fakePeer) set(instance string, snap cores.LiveActive) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.snap == nil {
		p.snap = map[string]cores.LiveActive{}
	}
	p.snap[instance] = snap
}

func (p *fakePeer) fail(instance string, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.err == nil {
		p.err = map[string]error{}
	}
	p.err[instance] = err
}

func encodeTopics(t *testing.T, topics string) string {
	t.Helper()
	return base64.RawURLEncoding.EncodeToString([]byte(topics))
}

func getStream(t *testing.T, server *httptest.Server, topics string, resume string) (*http.Response, context.CancelFunc) {
	t.Helper()
	q := url.Values{"topics": {encodeTopics(t, topics)}}
	if resume != "" {
		q.Set("resume", resume)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	req, err := http.NewRequestWithContext(ctx, "GET", server.URL+"?"+q.Encode(), nil)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	return resp, cancel
}

func readEnvelopes(t *testing.T, br *bufio.Reader, count int) []Envelope {
	t.Helper()
	out := make([]Envelope, 0, count)
	for len(out) < count {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("read frame %d: %v", len(out), err)
		}
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		var env Envelope
		if err := json.Unmarshal([]byte(strings.TrimSpace(strings.TrimPrefix(line, "data: "))), &env); err != nil {
			t.Fatalf("invalid frame %q: %v", line, err)
		}
		out = append(out, env)
	}
	return out
}

func readLine(t *testing.T, br *bufio.Reader) string {
	t.Helper()
	line, err := br.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	return line
}

func waitNoConns(t *testing.T, h *Hub) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		h.mu.Lock()
		n := len(h.conns)
		h.mu.Unlock()
		if n == 0 {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("connection was not removed")
}

func TestStreamFrameOrderAndTopicIsolation(t *testing.T) {
	key := "cache-key"
	keyID := "0193f0c2-7b1a-7c3e-9f00-000000000010"
	keyName := "OMP"
	tokens := int64(42)
	cost := 0.5
	f := &fakeQueries{requests: []store.RequestSummary{{
		EventID: "0193f0c2-7b1a-7c3e-9f00-000000000001", RequestID: "req", OccurredAt: time.Now().UTC(),
		PromptCacheKey: &key, DownstreamKeyID: &keyID, DownstreamKeyName: &keyName,
		Source: "gateway", TotalTokens: &tokens, CostUSD: &cost,
	}}}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return time.Now().UTC() }, Heartbeat: 20 * time.Millisecond})
	server := httptest.NewServer(h)
	defer server.Close()

	resp, cancel := getStream(t, server, `[{"name":"live.records","params":{}},{"name":"live.unknown","params":{}}]`, "")
	defer cancel()
	defer resp.Body.Close()
	if resp.StatusCode != 200 || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("status=%d type=%q", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	if resp.Header.Get("X-Accel-Buffering") != "no" || resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatal("SSE headers must disable buffering and caching")
	}
	br := bufio.NewReader(resp.Body)
	frames := readEnvelopes(t, br, 2)
	if frames[0].Type != "snapshot" || frames[0].Topic != "live.records" || frames[0].Cursor == "" {
		t.Fatalf("first frame = %+v", frames[0])
	}
	// The list row must carry what the records table renders: the downstream
	// key, the source, and the totals used by the live trend.
	var snapshot struct {
		Records []store.RequestSummary `json:"records"`
	}
	if err := json.Unmarshal(frames[0].Payload, &snapshot); err != nil {
		t.Fatalf("records payload: %v", err)
	}
	if len(snapshot.Records) != 1 {
		t.Fatalf("records = %d", len(snapshot.Records))
	}
	row := snapshot.Records[0]
	if row.TotalTokens == nil || *row.TotalTokens != tokens || row.CostUSD == nil || *row.CostUSD != cost {
		t.Fatalf("list row lost totals: %+v", row)
	}
	if row.DownstreamKeyID == nil || *row.DownstreamKeyID != keyID || row.DownstreamKeyName == nil || *row.DownstreamKeyName != keyName {
		t.Fatalf("list row lost downstream key: %+v", row)
	}
	if row.Source != "gateway" {
		t.Fatalf("list row source = %q", row.Source)
	}
	if frames[1].Type != "unavailable" || frames[1].Topic != "live.unknown" || frames[1].ErrorCode == "" {
		t.Fatalf("unknown topic frame = %+v", frames[1])
	}
	if string(frames[1].Payload) != "{}" {
		t.Fatalf("unavailable frame must carry an empty payload, got %s", frames[1].Payload)
	}
	// The heartbeat is a comment-only frame and the connection stays open.
	seen := false
	for i := 0; i < 20 && !seen; i++ {
		switch line := readLine(t, br); line {
		case ":\n":
			seen = true
		case "\n":
		default:
			t.Fatalf("unexpected line between frames: %q", line)
		}
	}
	if !seen {
		t.Fatal("missing heartbeat comment")
	}
}

func TestResumeReplayAndGapFallback(t *testing.T) {
	now := time.Now().UTC()
	f := &fakeQueries{}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }, Heartbeat: time.Hour, Tick: time.Hour})
	server := httptest.NewServer(h)
	defer server.Close()
	topics := `[{"name":"live.records","params":{}}]`

	resp, cancel := getStream(t, server, topics, "")
	frames := readEnvelopes(t, bufio.NewReader(resp.Body), 1)
	resp.Body.Close()
	cancel()
	waitNoConns(t, h)
	cursor := frames[0].Cursor
	if frames[0].Type != "snapshot" {
		t.Fatalf("initial frame = %+v", frames[0])
	}

	key := parseSpec("live.records", json.RawMessage("{}")).key()
	h.mu.Lock()
	st := h.topics[key]
	h.publish(st, json.RawMessage(`{"records":[{"event_id":"1"}]}`), nil, now)
	h.publish(st, json.RawMessage(`{"records":[{"event_id":"2"}]}`), nil, now)
	h.mu.Unlock()

	// A cursor the ring still covers replays only the gap, never a snapshot.
	resp, cancel = getStream(t, server, topics, cursor)
	replay := readEnvelopes(t, bufio.NewReader(resp.Body), 2)
	if replay[0].Type != "replay" || replay[1].Type != "replay" {
		t.Fatalf("resume must replay the gap: %+v", replay)
	}
	if string(replay[0].Payload) != `{"records":[{"event_id":"1"}]}` {
		t.Fatalf("first replayed payload = %s", replay[0].Payload)
	}
	resp.Body.Close()
	cancel()
	waitNoConns(t, h)

	// A cursor ahead of this server (a control-plane restart) falls back.
	ahead := encodeCursor(key, 9999)
	resp, cancel = getStream(t, server, topics, ahead)
	if got := readEnvelopes(t, bufio.NewReader(resp.Body), 1); got[0].Type != "snapshot" {
		t.Fatalf("future cursor must snapshot: %+v", got[0])
	}
	resp.Body.Close()
	cancel()
	waitNoConns(t, h)

	// A trimmed ring is a gap even when the sequence is plausible.
	trimmed := NewHub(Options{Queries: f, Now: func() time.Time { return now }, Heartbeat: time.Hour, Tick: time.Hour, RingFrames: 1})
	trimmedServer := httptest.NewServer(trimmed)
	defer trimmedServer.Close()
	resp, cancel = getStream(t, trimmedServer, topics, "")
	first := readEnvelopes(t, bufio.NewReader(resp.Body), 1)
	resp.Body.Close()
	cancel()
	waitNoConns(t, trimmed)
	trimmed.mu.Lock()
	tst := trimmed.topics[key]
	trimmed.publish(tst, json.RawMessage(`{"v":1}`), nil, now)
	trimmed.publish(tst, json.RawMessage(`{"v":2}`), nil, now)
	trimmed.mu.Unlock()
	resp, cancel = getStream(t, trimmedServer, topics, first[0].Cursor)
	if got := readEnvelopes(t, bufio.NewReader(resp.Body), 1); got[0].Type != "snapshot" {
		t.Fatalf("trimmed ring must snapshot: %+v", got[0])
	}
	resp.Body.Close()
	cancel()
}

func TestActiveCountsIncludeSnapshotOverflow(t *testing.T) {
	key := "conv"
	active := ActivePayload{
		Overflow: 4,
		Records: []cores.ActiveRecord{
			{RequestID: "req-a", DownstreamKeyID: new("key"), PromptCacheKey: &key, Phase: "queued"},
			{RequestID: "req-b", Phase: "requesting"},
			{RequestID: "req-c", Phase: "responding", Unknown: true},
		},
	}
	got := activeCounts(active)
	if got.Inflight != 6 {
		t.Fatalf("inflight = %d, want visible 2 + overflow 4", got.Inflight)
	}
	if got.Queued != 1 || got.ParallelConversations != 1 {
		t.Fatalf("queued/parallel = %+v, want 1/1", got)
	}
}

func TestSystemInflightExcludesUnknownAndUsesReportedState(t *testing.T) {
	now := time.Now().UTC()
	instance := "0193f0c2-7b1a-7c3e-9f00-000000000052"
	f := &fakeQueries{instances: []store.LiveInstance{{ID: instance, Address: "core:8080", State: "running", Weight: 100}}}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	active := ActivePayload{
		Instances: []ActiveInstance{{InstanceID: instance, State: "unknown", Inflight: 7}},
		Records: []cores.ActiveRecord{
			{RequestID: "req-live", InstanceID: instance, Phase: "requesting"},
			{RequestID: "req-unknown", InstanceID: instance, Phase: "responding", Unknown: true},
		},
	}
	payload, uerr := h.buildSystem(context.Background(), active)
	if uerr != nil {
		t.Fatal(uerr)
	}
	out := payload.(SystemPayload)
	if len(out.Instances) != 1 {
		t.Fatalf("instances = %+v", out.Instances)
	}
	if out.Instances[0].State != "unknown" || out.Instances[0].Inflight != 7 {
		t.Fatalf("instance = %+v, want reported unknown/7", out.Instances[0])
	}

	// Without a poll snapshot the strip falls back to the visible records and
	// must not count the unknown grace window as active.
	payload, uerr = h.buildSystem(context.Background(), ActivePayload{Records: active.Records})
	if uerr != nil {
		t.Fatal(uerr)
	}
	out = payload.(SystemPayload)
	if out.Instances[0].State != "running" || out.Instances[0].Inflight != 1 {
		t.Fatalf("fallback instance = %+v, want running/1", out.Instances[0])
	}
}

func TestPollDeduplicatesAndDropsUnknown(t *testing.T) {
	now := time.Now().UTC()
	a, b := "0193f0c2-7b1a-7c3e-9f00-00000000000a", "0193f0c2-7b1a-7c3e-9f00-00000000000b"
	shared := cores.ActiveRecord{RequestID: "req_shared", InstanceID: a, Phase: "responding", StartedAt: now.Add(-time.Second)}
	onlyA := cores.ActiveRecord{RequestID: "req_a", InstanceID: a, Phase: "queued", StartedAt: now.Add(-2 * time.Second)}
	onlyB := cores.ActiveRecord{RequestID: "req_b", InstanceID: b, Phase: "requesting", StartedAt: now.Add(-3 * time.Second)}
	q := &fakeQueries{instances: []store.LiveInstance{
		{ID: a, Address: "a:1", State: "running", LiveSupported: true, Weight: 100},
		{ID: b, Address: "b:1", State: "running", LiveSupported: true, Weight: 100},
	}}
	peer := &fakePeer{}
	peer.set(a, cores.LiveActive{InstanceID: a, CapturedAt: now, Overflow: 2, Active: []cores.ActiveRecord{shared, onlyA}})
	peer.set(b, cores.LiveActive{InstanceID: b, CapturedAt: now, Active: []cores.ActiveRecord{shared, onlyB}})
	h := NewHub(Options{Queries: q, Peer: peer, Now: func() time.Time { return now }})

	h.poll(context.Background())
	active := h.Active()
	if len(active.Records) != 3 {
		t.Fatalf("records = %+v, want 3 after dedupe", active.Records)
	}
	if active.Overflow != 2 {
		t.Fatalf("overflow = %d, want the core overflow", active.Overflow)
	}
	for _, inst := range active.Instances {
		// Instance a reported two displaced records; they stay counted even
		// though they are absent from the bounded snapshot.
		if inst.InstanceID == a && inst.Inflight != 4 || inst.InstanceID == b && inst.Inflight != 1 {
			t.Fatalf("instance inflight = %+v", active.Instances)
		}
	}

	// The record disappears without a terminal event: it stays visible but is
	// marked unknown for the five-second grace window.
	peer.set(a, cores.LiveActive{InstanceID: a, CapturedAt: now, Active: []cores.ActiveRecord{shared}})
	h.poll(context.Background())
	unknownSeen := false
	for _, r := range h.Active().Records {
		if r.RequestID == "req_a" {
			unknownSeen = r.Unknown
		}
	}
	if !unknownSeen {
		t.Fatal("disappeared record must be shown as unknown for the grace window")
	}
	h.mu.Lock()
	_, tracked := h.missing["req_a"]
	h.mu.Unlock()
	if !tracked {
		t.Fatal("disappeared record must be tracked as unknown")
	}

	// An unreachable instance contributes no records and reports unknown.
	peer.fail(b, context.DeadlineExceeded)
	h.poll(context.Background())
	active = h.Active()
	for _, r := range active.Records {
		if r.RequestID == "req_b" {
			t.Fatalf("unreachable instance leaked records: %+v", active.Records)
		}
	}
	for _, inst := range active.Instances {
		if inst.InstanceID == b && inst.State != "unknown" {
			t.Fatalf("unreachable state = %+v", inst)
		}
		if inst.InstanceID == a && inst.Inflight != 1 {
			t.Fatalf("unknown record must not count as inflight: %+v", inst)
		}
	}
}

// The hub cap drops the oldest records first. An unknown grace record in the
// dropped tail is not active and must not reappear in the in-flight KPI via
// overflow.
func TestHubTruncationDoesNotCountUnknownAsInflight(t *testing.T) {
	now := time.Now().UTC()
	instance := "0193f0c2-7b1a-7c3e-9f00-000000000053"
	record := func(id string, age time.Duration) cores.ActiveRecord {
		return cores.ActiveRecord{RequestID: id, InstanceID: instance, Phase: "requesting", StartedAt: now.Add(-age)}
	}
	a, b, c := record("req-a", 3*time.Second), record("req-b", 2*time.Second), record("req-c", time.Second)
	peer := &fakePeer{}
	peer.set(instance, cores.LiveActive{InstanceID: instance, CapturedAt: now, Active: []cores.ActiveRecord{a, b, c}})
	f := &fakeQueries{instances: []store.LiveInstance{{ID: instance, Address: "core:8080", State: "running", LiveSupported: true}}}
	h := NewHub(Options{Queries: f, Peer: peer, Now: func() time.Time { return now }, MaxActive: 2})
	h.poll(context.Background())

	// A disappears without a terminal event and becomes an unknown grace
	// record. It is the oldest, so the cap drops it again.
	peer.set(instance, cores.LiveActive{InstanceID: instance, CapturedAt: now, Active: []cores.ActiveRecord{b, c}})
	h.poll(context.Background())
	active := h.Active()
	if active.Overflow != 0 {
		t.Fatalf("overflow = %d, want 0 when only an unknown record is truncated", active.Overflow)
	}
	if got := activeCounts(active); got.Inflight != 2 {
		t.Fatalf("inflight = %d, want 2", got.Inflight)
	}
	for _, inst := range active.Instances {
		if inst.InstanceID == instance && inst.Inflight != 2 {
			t.Fatalf("instance inflight = %d, want 2", inst.Inflight)
		}
	}
}

// Every contract topic renders a payload with the current fixtures; a missing
// implementation would surface as an unavailable frame.
func TestAllTopicsBuild(t *testing.T) {
	now := time.Now().UTC()
	model := "gpt-5"
	key := "cache"
	cost := 0.5
	tokens := int64(100)
	f := &fakeQueries{
		overview: store.UsageOverview{UsageTotals: store.UsageTotals{Requests: 2, TotalTokens: json.Number("100"), CostKnownRequests: 2}},
		requests: []store.RequestSummary{{EventID: "0193f0c2-7b1a-7c3e-9f00-000000000001", RequestID: "req", OccurredAt: now, PromptCacheKey: &key, ResolvedModel: &model}},
		events: []store.LiveEvent{{
			RequestSummary: store.RequestSummary{EventID: "0193f0c2-7b1a-7c3e-9f00-000000000001", RequestID: "req", OccurredAt: now, Outcome: "success", AttemptCount: 1, PromptCacheKey: &key, ResolvedModel: &model, Duration: intPtr(100), TTFT: intPtr(20), DownstreamKeyID: new(string), TotalTokens: &tokens, CostUSD: &cost, InputTokens: &tokens},
		}},
		freshness: store.LiveFreshness{LastEventAt: &now, IngestLagMS: floatPtr(12)},
		egress:    []store.LiveEgressStat{{Mode: "proxy", M5: 1}},
		trend:     []store.LiveEgressBucket{{Mode: "proxy", Bucket: now, Requests: 1}},
		proxies:   []store.EgressProxy{{ID: "0193f0c2-7b1a-7c3e-9f00-000000000009", Name: "p", RuntimeState: "ready", Effective: true}},
		series:    []store.LiveSeriesPoint{{Bucket: now, UsageTotals: store.UsageTotals{Requests: 1}, UploadBytes: 10, DownloadBytes: 20}},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	active := ActivePayload{CapturedAt: now, Instances: []ActiveInstance{}, Records: []cores.ActiveRecord{}}
	for name := range topicNames {
		params := json.RawMessage("{}")
		if name == "live.upstream-detail" {
			params = json.RawMessage(`{"upstream_id":"0193f0c2-7b1a-7c3e-9f00-000000000031","section":"conversations"}`)
		}
		if name == "live.heatmap" {
			params = json.RawMessage(`{"metric":"requests","interval":"5m","from":"2026-12-07T00:00:00Z"}`)
		}
		s := parseSpec(name, params)
		payload, uerr := h.build(context.Background(), s, active)
		if uerr != nil {
			t.Fatalf("%s: unavailable %+v", name, uerr)
		}
		var any map[string]any
		if err := json.Unmarshal(payload, &any); err != nil || len(any) == 0 {
			t.Fatalf("%s: invalid payload %s (%v)", name, payload, err)
		}
	}
}

// The KPI strip reads percentiles and averages from the summary payload, and
// the comparison values are relative changes against the previous equal
// window, not absolute baselines.
func TestSummaryCarriesKPIReadoutsAndRelativeComparisons(t *testing.T) {
	now := time.Now().UTC()
	current := store.UsageOverview{
		UsageTotals: store.UsageTotals{Requests: 150, SuccessRequests: 150, TotalTokens: json.Number("300"), CostUSD: new(1.5), CostKnownRequests: 150, CachedInputTokens: 40, CacheWriteTokens: 10},
		SuccessRate: 0.9, P50TTFT: new(100), P95TTFT: new(200), P50Latency: new(300), P95Latency: new(400),
		AvgTTFT: new(float64(120)), AvgAttempts: new(float64(1.1)), TTFTSamples: 10, LatencySamples: 10,
	}
	previous := store.UsageOverview{
		UsageTotals: store.UsageTotals{Requests: 100, SuccessRequests: 100, TotalTokens: json.Number("200"), CostUSD: new(1.0), CostKnownRequests: 100, CachedInputTokens: 20, CacheWriteTokens: 5},
		SuccessRate: 0.8, P50TTFT: new(50), P95TTFT: new(100), P50Latency: new(150), P95Latency: new(200),
		AvgTTFT: new(float64(80)), AvgAttempts: new(float64(1.2)), TTFTSamples: 8, LatencySamples: 8,
	}
	recent := store.UsageOverview{UsageTotals: store.UsageTotals{Requests: 10, TotalTokens: json.Number("100"), CostUSD: new(0.5), CostKnownRequests: 10}}
	previousRecent := store.UsageOverview{UsageTotals: store.UsageTotals{Requests: 5, TotalTokens: json.Number("50"), CostUSD: new(0.25), CostKnownRequests: 5}}
	q := &summaryQueries{fakeQueries: &fakeQueries{}, current: current, previous: previous, recent: recent, previousRecent: previousRecent}
	h := NewHub(Options{Queries: q, Now: func() time.Time { return now }})
	payload, uerr := h.build(context.Background(), parseSpec("live.summary", json.RawMessage(`{"window":"24h"}`)), ActivePayload{})
	if uerr != nil {
		t.Fatalf("summary unavailable: %+v", uerr)
	}
	var out SummaryPayload
	if err := json.Unmarshal(payload, &out); err != nil {
		t.Fatal(err)
	}
	if out.Totals.P95TTFT == nil || *out.Totals.P95TTFT != 200 || out.Totals.P50Latency == nil || *out.Totals.P50Latency != 300 {
		t.Fatalf("percentiles missing from summary: %+v", out.Totals)
	}
	if out.Totals.AvgTTFT == nil || *out.Totals.AvgTTFT != 120 || out.Totals.AvgAttempts == nil || *out.Totals.AvgAttempts != 1.1 {
		t.Fatalf("averages missing from summary: %+v", out.Totals)
	}
	for name, got := range map[string]*float64{
		"requests": out.Comparisons.Requests, "tokens": out.Comparisons.TotalTokens,
		"cost": out.Comparisons.CostUSD,
	} {
		if got == nil || *got != 0.5 {
			t.Fatalf("%s comparison = %v, want 0.5", name, got)
		}
	}
	for name, got := range map[string]*float64{
		"p95_ttft": out.Comparisons.P95TTFT, "p95_latency": out.Comparisons.P95Latency,
		"p50_latency": out.Comparisons.P50Latency, "cached": out.Comparisons.CachedInputTokens,
	} {
		if got == nil || *got != 1.0 {
			t.Fatalf("%s comparison = %v, want 1.0", name, got)
		}
	}
	for name, got := range map[string]*float64{
		"tpm": out.Comparisons.TPM, "spend_per_min": out.Comparisons.SpendPerMin,
	} {
		if got == nil || *got != 1.0 {
			t.Fatalf("%s comparison = %v, want 1.0", name, got)
		}
	}
	if got := out.Comparisons.SuccessRate; got == nil || math.Abs(*got-0.125) > 1e-9 {
		t.Fatalf("success_rate comparison = %v, want 0.125", got)
	}
	if got := out.Comparisons.SuccessRequests; got == nil || *got != 0.5 {
		t.Fatalf("success_requests comparison = %v, want 0.5", got)
	}
	for name, got := range map[string]*float64{
		"avg_attempts": out.Comparisons.AvgAttempts, "avg_ttft": out.Comparisons.AvgTTFT,
	} {
		if got == nil || *got == 0 {
			t.Fatalf("%s comparison = %v, want non-zero", name, got)
		}
	}
	if out.Comparisons.FailureRequests != nil || out.Comparisons.Inflight != nil || out.Comparisons.Queued != nil || out.Comparisons.ParallelConversations != nil {
		t.Fatalf("zero/missing baselines must stay null: %+v", out.Comparisons)
	}
}

func TestLegacySummaryAndRoutingParamsNormalize(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want any
	}{
		{"live.summary", `{"range":"today"}`, SummaryParams{Window: "24h"}},
		{"live.summary", `{"range":"yesterday"}`, SummaryParams{Window: "48h"}},
		{"live.summary", `{"range":"24h"}`, SummaryParams{Window: "24h"}},
		{"live.summary", `{}`, SummaryParams{Window: "24h"}},
		{"live.routing", `{"window":"15m"}`, RoutingParams{Window: "5m", Limit: 100}},
		{"live.routing", `{"window":"6h"}`, RoutingParams{Window: "24h", Limit: 100}},
	}
	for _, tc := range cases {
		s := parseSpec(tc.name, json.RawMessage(tc.raw))
		if s.paramErr != nil {
			t.Fatalf("%s %s rejected: %+v", tc.name, tc.raw, s.paramErr)
		}
		if !reflect.DeepEqual(s.value, tc.want) {
			t.Fatalf("%s %s = %+v, want %+v", tc.name, tc.raw, s.value, tc.want)
		}
	}
	if s := parseSpec("live.summary", json.RawMessage(`{"window":"24h","range":"today"}`)); s.paramErr == nil {
		t.Fatal("summary accepted window and range together")
	}
}

// Blank form filters mean "no filter"; status filters the terminal outcome,
// not the HTTP status of the historical request list. Legacy scalar params
// still decode, while arrays map to OR filters.
func TestRecordsFiltersNormalizeAndMapOutcome(t *testing.T) {
	s := parseSpec("live.records", json.RawMessage(`{"limit":50,"filters":{"model":"","resolved_model":"","upstream":[""],"status":["success","aborted"],"http_status":["",200,503],"downstream_key":"","source":""}}`))
	if s.paramErr != nil {
		t.Fatalf("blank filters rejected: %+v", s.paramErr)
	}
	p := s.value.(RecordsParams)
	if p.Filters.Model != nil || p.Filters.Upstream != nil || p.Filters.Source != nil || p.Filters.DownstreamKey != nil {
		t.Fatalf("blank filters were not normalized: %+v", p.Filters)
	}
	if len(p.Filters.Status) != 2 || p.Filters.Status[0] != "success" || p.Filters.Status[1] != "aborted" {
		t.Fatalf("status filter lost: %+v", p.Filters.Status)
	}
	f := &fakeQueries{}
	h := NewHub(Options{Queries: f})
	if _, err := h.buildRecords(context.Background(), p); err != nil {
		t.Fatal(err)
	}
	if len(f.filter.Outcomes) != 2 || f.filter.Outcomes[0] != "success" || f.filter.Outcomes[1] != "aborted" {
		t.Fatalf("outcome filter not applied: %+v", f.filter.Outcomes)
	}
	if len(f.filter.Statuses) != 2 || f.filter.Statuses[0] != 200 || f.filter.Statuses[1] != 503 {
		t.Fatalf("http status filter not applied: %+v", f.filter.Statuses)
	}
	upstream := "0193f0c2-7b1a-7c3e-9f00-000000000011"
	downstreamKey := "0193f0c2-7b1a-7c3e-9f00-000000000012"
	arrayCase := parseSpec("live.records", json.RawMessage(`{"limit":50,"filters":{"model":["model-a","model-b"],"upstream":["`+upstream+`"],"downstream_key":["`+downstreamKey+`"],"status":["success","aborted"],"http_status":[200,503]}}`))
	if arrayCase.paramErr != nil {
		t.Fatalf("array filters rejected: %+v", arrayCase.paramErr)
	}
	ap := arrayCase.value.(RecordsParams)
	if _, err := h.buildRecords(context.Background(), ap); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(f.filter.Models, []string{"model-a", "model-b"}) || !reflect.DeepEqual(f.filter.Upstreams, []string{upstream}) || !reflect.DeepEqual(f.filter.DownstreamKeys, []string{downstreamKey}) || !reflect.DeepEqual(f.filter.Outcomes, []string{"success", "aborted"}) || !reflect.DeepEqual(f.filter.Statuses, []int{200, 503}) {
		t.Fatalf("array filters not mapped: %+v", f.filter)
	}
	legacy := parseSpec("live.records", json.RawMessage(`{"limit":50,"filters":{"model":"model-a","upstream":"`+upstream+`","downstream_key":"`+downstreamKey+`","status":"success","http_status":200}}`))
	if legacy.paramErr != nil {
		t.Fatalf("legacy scalar filter rejected: %+v", legacy.paramErr)
	}
	lp := legacy.value.(RecordsParams)
	if len(lp.Filters.Model) != 1 || lp.Filters.Model[0] != "model-a" || len(lp.Filters.Upstream) != 1 || lp.Filters.Upstream[0] != upstream || len(lp.Filters.DownstreamKey) != 1 || lp.Filters.DownstreamKey[0] != downstreamKey {
		t.Fatalf("legacy scalar filters not preserved: %+v", lp.Filters)
	}
	if len(lp.Filters.Status) != 1 || lp.Filters.Status[0] != "success" {
		t.Fatalf("legacy status not preserved: %+v", lp.Filters.Status)
	}
	if len(lp.Filters.HTTPStatus) != 1 || lp.Filters.HTTPStatus[0] != 200 {
		t.Fatalf("legacy http status not preserved: %+v", lp.Filters.HTTPStatus)
	}
	if _, err := h.buildRecords(context.Background(), lp); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(f.filter.Models, []string{"model-a"}) || !reflect.DeepEqual(f.filter.Upstreams, []string{upstream}) || !reflect.DeepEqual(f.filter.DownstreamKeys, []string{downstreamKey}) {
		t.Fatalf("legacy scalar filters not mapped: %+v", f.filter)
	}
	for _, raw := range []string{
		`{"filters":{"status":["bogus"]}}`,
		`{"filters":{"upstream":["not-a-uuid"]}}`,
		`{"filters":{"downstream_key":["not-a-uuid"]}}`,
		`{"filters":{"http_status":[99]}}`,
		`{"filters":{"http_status":"200"}}`,
	} {
		bad := parseSpec("live.records", json.RawMessage(raw))
		if bad.paramErr == nil || bad.paramErr.Code != "invalid_params" {
			t.Fatalf("invalid filter %s accepted: %+v", raw, bad.paramErr)
		}
	}
}

func TestRoutingPayloadIncludesCandidatesAndLanes(t *testing.T) {
	now := time.Now().UTC()
	model := "gpt-5"
	up1, up2, proxy := "0193f0c2-7b1a-7c3e-9f00-000000000011", "0193f0c2-7b1a-7c3e-9f00-000000000012", "0193f0c2-7b1a-7c3e-9f00-000000000013"
	events := []store.LiveEvent{
		{RequestSummary: store.RequestSummary{RequestID: "req-1", OccurredAt: now, ResolvedModel: &model, UpstreamID: &up1, UpstreamModel: &model, AttemptCount: 1, Outcome: "success"}},
		{RequestSummary: store.RequestSummary{RequestID: "req-2", OccurredAt: now.Add(-time.Minute), ResolvedModel: &model, UpstreamID: &up1, UpstreamModel: &model, AttemptCount: 2, Outcome: "upstream_error"}},
	}
	f := &fakeQueries{
		events: events,
		candidates: map[string][]store.LiveCandidate{model: {
			{ModelID: model, UpstreamID: up1, UpstreamModelID: "up-a", BindingEnabled: true, UpstreamEnabled: true, PolicyAllowed: true},
			{ModelID: model, UpstreamID: up2, UpstreamModelID: "up-b", BindingEnabled: true, UpstreamEnabled: true, ProxyID: &proxy, ProxyEnabled: true, ProxyRuntime: "degraded"},
			{ModelID: model, UpstreamID: "0193f0c2-7b1a-7c3e-9f00-000000000014", UpstreamModelID: "up-c", BindingEnabled: false, UpstreamEnabled: true, PolicyAllowed: true},
		}},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, uerr := h.build(context.Background(), parseSpec("live.routing", json.RawMessage(`{"window":"1h","limit":100}`)), ActivePayload{})
	if uerr != nil {
		t.Fatalf("routing unavailable: %+v", uerr)
	}
	var out RoutingPayload
	if err := json.Unmarshal(payload, &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Decisions) != 2 || len(out.Decisions[0].Candidates) != 3 {
		t.Fatalf("routing payload = %+v", out)
	}
	if !out.Decisions[0].Candidates[0].Selected || out.Decisions[0].Candidates[0].State != "available" {
		t.Fatalf("selected candidate = %+v", out.Decisions[0].Candidates[0])
	}
	if out.Decisions[0].Candidates[1].State != "proxy_unavailable" || out.Decisions[0].Candidates[2].State != "disabled" {
		t.Fatalf("candidate states = %+v", out.Decisions[0].Candidates)
	}
	if out.Decisions[1].FirstRetryError != nil {
		t.Fatalf("recomputed first_retry_error must stay unknown: %+v", out.Decisions[1])
	}
	if len(out.Lanes) != 1 || out.Lanes[0].Decisions != 2 || out.Lanes[0].Successes != 1 || out.Lanes[0].Failures != 1 {
		t.Fatalf("lanes = %+v", out.Lanes)
	}
}

func TestRoutingUsesRecordedSnapshot(t *testing.T) {
	now := time.Now().UTC()
	model := "gpt-5"
	up := "0193f0c2-7b1a-7c3e-9f00-000000000011"
	retry := "upstream_http_error"
	f := &fakeQueries{
		events: []store.LiveEvent{{RequestSummary: store.RequestSummary{EventID: "ev-r", RequestID: "req-r", OccurredAt: now, ResolvedModel: &model, UpstreamID: &up, AttemptCount: 2, Outcome: "upstream_error"}}},
		recordedRoutes: map[string]store.RecordedRoute{"ev-r": {
			EventID:         "ev-r",
			RequestID:       "req-r",
			Candidates:      []store.RecordedCandidate{{UpstreamID: up, UpstreamModel: "up-a", State: "available", Selected: true}},
			FirstRetryError: &retry,
		}},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, uerr := h.build(context.Background(), parseSpec("live.routing", json.RawMessage(`{"window":"1h","limit":100}`)), ActivePayload{})
	if uerr != nil {
		t.Fatalf("routing unavailable: %+v", uerr)
	}
	var out RoutingPayload
	if err := json.Unmarshal(payload, &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Decisions) != 1 {
		t.Fatalf("decisions = %+v", out.Decisions)
	}
	d := out.Decisions[0]
	if d.TraceSource != "recorded" || d.CandidateCount != 1 || d.FirstRetryError == nil || *d.FirstRetryError != retry {
		t.Fatalf("recorded summary = %+v", d)
	}
	if len(d.Candidates) != 1 || !d.Candidates[0].Selected {
		t.Fatalf("recorded candidates = %+v", d.Candidates)
	}
}

func TestRoutingKeepsRetryWhenOnlyAttemptsWereRecorded(t *testing.T) {
	now := time.Now().UTC()
	model := "gpt-5"
	up := "0193f0c2-7b1a-7c3e-9f00-000000000011"
	retry := "upstream_http_error"
	f := &fakeQueries{
		events: []store.LiveEvent{{RequestSummary: store.RequestSummary{EventID: "ev-a", RequestID: "req-a", OccurredAt: now, ResolvedModel: &model, UpstreamID: &up, AttemptCount: 2, Outcome: "upstream_error"}}},
		recordedRoutes: map[string]store.RecordedRoute{"ev-a": {
			EventID: "ev-a", RequestID: "req-a", Candidates: nil, FirstRetryError: &retry,
		}},
		candidates: map[string][]store.LiveCandidate{model: {
			{ModelID: model, UpstreamID: up, UpstreamModelID: "up-a", BindingEnabled: true, UpstreamEnabled: true, PolicyAllowed: true},
		}},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, uerr := h.build(context.Background(), parseSpec("live.routing", json.RawMessage(`{"window":"1h","limit":100}`)), ActivePayload{})
	if uerr != nil {
		t.Fatalf("routing unavailable: %+v", uerr)
	}
	var out RoutingPayload
	if err := json.Unmarshal(payload, &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Decisions) != 1 {
		t.Fatalf("decisions = %+v", out.Decisions)
	}
	d := out.Decisions[0]
	if d.TraceSource != "recomputed" || d.FirstRetryError == nil || *d.FirstRetryError != retry || len(d.Candidates) != 1 {
		t.Fatalf("attempt-only summary = %+v", d)
	}
}

func TestRoutingFeatureClosedDoesNotReadRecordedFacts(t *testing.T) {
	now := time.Now().UTC()
	model := "gpt-5"
	up := "0193f0c2-7b1a-7c3e-9f00-000000000011"
	retry := "upstream_http_error"
	f := &fakeQueries{
		events: []store.LiveEvent{{RequestSummary: store.RequestSummary{EventID: "ev-c", RequestID: "req-c", OccurredAt: now, ResolvedModel: &model, UpstreamID: &up, AttemptCount: 2, Outcome: "upstream_error"}}},
		recordedRoutes: map[string]store.RecordedRoute{"ev-c": {
			EventID:         "ev-c",
			RequestID:       "req-c",
			Candidates:      []store.RecordedCandidate{{UpstreamID: up, UpstreamModel: "up-a", State: "available", Selected: true}},
			FirstRetryError: &retry,
		}},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }, RouteTraceEnabled: func(context.Context) (bool, error) { return false, nil }})
	payload, uerr := h.build(context.Background(), parseSpec("live.routing", json.RawMessage(`{"window":"1h","limit":100}`)), ActivePayload{})
	if uerr != nil {
		t.Fatalf("routing unavailable: %+v", uerr)
	}
	var out RoutingPayload
	if err := json.Unmarshal(payload, &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Decisions) != 1 {
		t.Fatalf("decisions = %+v", out.Decisions)
	}
	d := out.Decisions[0]
	if d.TraceSource != "closed" || len(d.Candidates) != 0 || d.FirstRetryError != nil {
		t.Fatalf("closed summary = %+v", d)
	}
}

func TestRoutingMissingSnapshotWithoutResolvedModel(t *testing.T) {
	now := time.Now().UTC()
	f := &fakeQueries{events: []store.LiveEvent{{RequestSummary: store.RequestSummary{RequestID: "req-m", OccurredAt: now, Outcome: "local_error"}}}}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, uerr := h.build(context.Background(), parseSpec("live.routing", json.RawMessage(`{"window":"1h","limit":100}`)), ActivePayload{})
	if uerr != nil {
		t.Fatalf("routing unavailable: %+v", uerr)
	}
	var out RoutingPayload
	if err := json.Unmarshal(payload, &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Decisions) != 1 || out.Decisions[0].TraceSource != "missing" || len(out.Decisions[0].Candidates) != 0 {
		t.Fatalf("missing summary = %+v", out.Decisions)
	}
}

func TestEgressProbeAndAffectedUpstreams(t *testing.T) {
	now := time.Now().UTC()
	profile := "0193f0c2-7b1a-7c3e-9f00-000000000021"
	upstream := "0193f0c2-7b1a-7c3e-9f00-000000000022"
	f := &fakeQueries{
		proxies:   []store.EgressProxy{{ID: profile, Name: "proxy-a", RuntimeState: "degraded", Effective: false}},
		upstreams: []store.Upstream{{ID: upstream, Name: "up-a", EgressProxyIDs: []string{profile}, Models: []store.Capability{{Tier: new("standard")}}}},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	class := "connect_error"
	h.RecordProbe("egress", profile, false, now, &class)
	payload, uerr := h.build(context.Background(), parseSpec("live.egress", json.RawMessage(`{}`)), ActivePayload{})
	if uerr != nil {
		t.Fatalf("egress unavailable: %+v", uerr)
	}
	var out EgressPayload
	if err := json.Unmarshal(payload, &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Profiles) != 1 || out.Profiles[0].LastTest == nil || out.Profiles[0].LastTest.OK {
		t.Fatalf("probe missing: %+v", out.Profiles)
	}
	if len(out.Profiles[0].AffectedUpstreams) != 1 || out.Profiles[0].AffectedUpstreams[0].Name != "up-a" {
		t.Fatalf("affected upstreams = %+v", out.Profiles[0].AffectedUpstreams)
	}
}

func TestUpstreamCardsUseFullUsageAggregates(t *testing.T) {
	now := time.Now().UTC()
	upstream := "0193f0c2-7b1a-7c3e-9f00-000000000031"
	other := "0193f0c2-7b1a-7c3e-9f00-000000000032"
	f := &fakeQueries{
		upstreams: []store.Upstream{
			{ID: upstream, Name: "up-a", Enabled: true, Tier: store.TierStandard, Models: []store.Capability{{Tier: nil}, {Tier: new(store.TierDisabled)}}},
			// up-b has no usage row at all: its block stays nil instead of reading as zero.
			{ID: other, Name: "up-b", Enabled: false, Tier: store.TierStandard},
		},
		upstreamStats: []store.LiveUpstreamStat{{
			UpstreamID: upstream, M5Requests: 12, M5Success: 11, M5Failure: 1,
			H1Requests: 140, H1Success: 131, H1Failure: 9, LastError: new("upstream_http_error"),
		}},
		upstreamUsage: map[string]store.UpstreamUsageWindow{
			upstream: {
				UpstreamID: upstream, Requests: 1620, SuccessRequests: 1563, FailureRequests: 57,
				CostKnownRequests: 1620, TotalTokens: 180_000_000, InputTokens: 179_000_000,
				CachedInputTokens: 146_000_000, CachedInputTokensPaired: 146_000_000,
				InputTokensPaired: 179_000_000, OutputTokens: 1_000_000, CostUSD: new(75.0),
				FailureCostUSD: new(2.40), LastOccurredAt: &now,
			},
		},
		upstreamM5: map[string]store.UpstreamLatency5m{
			upstream: {TTFTAvgMS: new(720.0), TTFBAvgMS: new(198.0), Requests: 12, TotalTokens: 30_000, CostUSD: new(0.02)},
		},
		upstreamRecent: []store.LiveEvent{
			{RequestSummary: store.RequestSummary{
				EventID: "evt-1", RequestID: "req-1", OccurredAt: now.Add(-time.Second), Outcome: "success",
				UpstreamID: &upstream, ResolvedModel: new("m-1"), PromptCacheKey: new("cache-1"),
				TotalTokens: new(int64(1200)), CostUSD: new(0.014),
			}},
			// An event without an upstream belongs to no card.
			{RequestSummary: store.RequestSummary{EventID: "evt-orphan", RequestID: "req-orphan", OccurredAt: now}},
		},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	h.RecordProbe("upstream", upstream, true, now, nil)
	active := ActivePayload{Overflow: 3, Records: []cores.ActiveRecord{
		{RequestID: "req-q", UpstreamID: &upstream, Phase: "queued"},
		{RequestID: "req-r", UpstreamID: &upstream, Phase: "responding"},
		// A record the hub no longer trusts is unknown, never active (REQ-LIVE-022).
		{RequestID: "req-x", UpstreamID: &upstream, Phase: "responding", Unknown: true},
	}}
	payload, uerr := h.buildUpstreams(context.Background(), UpstreamsParams{Window: "24h"}, active)
	if uerr != nil {
		t.Fatal(uerr)
	}
	out := payload.(UpstreamsPayload)
	if len(out.Upstreams) != 2 || out.Upstreams[0].Windows.M5.Requests != 12 || out.Upstreams[0].Windows.H1.Failure != 9 {
		t.Fatalf("upstream windows = %+v", out.Upstreams)
	}
	if out.Upstreams[0].BoundModels != 1 || out.Upstreams[0].LastTest == nil || !out.Upstreams[0].LastTest.OK {
		t.Fatalf("upstream card = %+v", out.Upstreams[0])
	}
	usage := out.Upstreams[0].Usage
	if usage == nil || usage.Requests != 1620 || usage.Success != 1563 || usage.Failure != 57 ||
		usage.TotalTokens != 180_000_000 || usage.CachedInputTokens != 146_000_000 ||
		usage.InputTokens != 179_000_000 || usage.OutputTokens != 1_000_000 ||
		usage.CostUSD == nil || *usage.CostUSD != 75 || usage.FailureCostUSD == nil || *usage.FailureCostUSD != 2.40 ||
		usage.M5TotalTokens != 30_000 || usage.M5CostUSD == nil || *usage.M5CostUSD != 0.02 ||
		usage.TTFTAvgMS == nil || *usage.TTFTAvgMS != 720 || usage.TTFBAvgMS == nil || *usage.TTFBAvgMS != 198 {
		t.Fatalf("usage = %+v", usage)
	}
	if out.Upstreams[1].Usage != nil {
		t.Fatalf("upstream without a call must stay unknown: %+v", out.Upstreams[1].Usage)
	}
	if got := out.Upstreams[0].Inflight; got.Queued != 1 || got.Requesting != 0 || got.Responding != 1 || got.Total != 2 || got.Unknown != 1 {
		t.Fatalf("inflight = %+v", got)
	}
	if out.InflightOverflow != 3 {
		t.Fatalf("inflight overflow = %d, want 3", out.InflightOverflow)
	}
	recent := out.Upstreams[0].Recent
	if len(recent) != 1 || recent[0].EventID != "evt-1" || recent[0].RequestID != "req-1" || recent[0].Outcome != "success" {
		t.Fatalf("recent = %+v", recent)
	}
	if out.Upstreams[1].Recent != nil {
		t.Fatalf("card without recent rows must keep a nil slice: %+v", out.Upstreams[1].Recent)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.windowFrom.Equal(now.Add(-24*time.Hour)) || !f.windowTo.Equal(now) || !f.windowNow.Equal(now) {
		t.Fatalf("usage window = (%v, %v, %v), want (%v, %v, %v)", f.windowFrom, f.windowTo, f.windowNow, now.Add(-24*time.Hour), now, now)
	}
	if !f.m5Now.Equal(now) {
		t.Fatalf("m5 window now = %v, want %v", f.m5Now, now)
	}
	if !f.recentFrom.Equal(now.Add(-24*time.Hour)) || !f.recentTo.Equal(now) || f.recentLimit != maxUpstreamRecent {
		t.Fatalf("recent window = (%v, %v, %d), want (%v, %v, %d)", f.recentFrom, f.recentTo, f.recentLimit, now.Add(-24*time.Hour), now, maxUpstreamRecent)
	}
}

// The frame budget is a hard cap: recent-call rows are dropped before the
// affinity breakdowns and before any card, and the payload reports the loss
// instead of letting the hub drop the whole topic.
func TestUpstreamsDropRecentRowsBeforeCardsAtFrameBudget(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	upstreams := make([]store.Upstream, 0, maxUpstreams)
	recent := make([]store.LiveEvent, 0, maxUpstreams*maxUpstreamRecent)
	for i := range maxUpstreams {
		id := fmt.Sprintf("0193f0c2-7b1a-7c3e-9f00-%012d", i)
		upstreams = append(upstreams, store.Upstream{ID: id, Name: "up-" + id, Enabled: true, Tier: store.TierStandard})
		for j := range maxUpstreamRecent {
			upstreamID := id
			recent = append(recent, store.LiveEvent{RequestSummary: store.RequestSummary{
				EventID: fmt.Sprintf("evt-%d-%d", i, j), RequestID: fmt.Sprintf("req-%d-%d", i, j),
				OccurredAt: now.Add(-time.Duration(j) * time.Second), Outcome: "success", UpstreamID: &upstreamID,
				PromptCacheKey: new(strings.Repeat("k", 400)),
			}})
		}
	}
	f := &fakeQueries{upstreams: upstreams, upstreamRecent: recent}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, err := h.buildUpstreams(context.Background(), UpstreamsParams{Window: "24h"}, ActivePayload{})
	if err != nil {
		t.Fatal(err)
	}
	out := payload.(UpstreamsPayload)
	if !out.RecentTruncated {
		t.Fatalf("recent truncation not reported: cards=%d", len(out.Upstreams))
	}
	if len(out.Upstreams) != maxUpstreams {
		t.Fatalf("cards dropped before recent rows: %d of %d", len(out.Upstreams), maxUpstreams)
	}
	if len(out.Upstreams[0].Recent) == 0 {
		t.Fatalf("leading card lost recent rows while trailing cards were trimmed")
	}
	if out.Upstreams[len(out.Upstreams)-1].Recent != nil {
		t.Fatalf("trailing card kept recent rows while over budget")
	}
	if out.AffinityTruncated {
		t.Fatalf("affinity dropped before trailing recent rows")
	}
	raw, err := json.Marshal(out)
	if err != nil {
		t.Fatal(err)
	}
	if len(raw) > maxUpstreamsFrameBytes {
		t.Fatalf("frame = %d bytes, budget = %d", len(raw), maxUpstreamsFrameBytes)
	}
}

func TestUpstreamCardCarriesEgressPoolMembers(t *testing.T) {
	now := time.Now().UTC()
	upstream := "0193f0c2-7b1a-7c3e-9f00-000000000041"
	direct := "0193f0c2-7b1a-7c3e-9f00-000000000044"
	first, second := "0193f0c2-7b1a-7c3e-9f00-000000000042", "0193f0c2-7b1a-7c3e-9f00-000000000043"
	f := &fakeQueries{
		proxies: []store.EgressProxy{
			{ID: first, Name: "proxy-a", RuntimeState: "swapping", Effective: true},
			{ID: second, Name: "proxy-b", RuntimeState: "degraded", Effective: false},
		},
		upstreams: []store.Upstream{
			{ID: upstream, Name: "up", Enabled: true, Tier: store.TierStandard, EgressProxyIDs: []string{first, second}, Models: []store.Capability{{Tier: nil}}},
			{ID: direct, Name: "direct", Enabled: true, Tier: store.TierStandard, Models: []store.Capability{{Tier: nil}}},
		},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, uerr := h.buildUpstreams(context.Background(), UpstreamsParams{Window: "24h"}, ActivePayload{})
	if uerr != nil {
		t.Fatal(uerr)
	}
	out := payload.(UpstreamsPayload)
	if len(out.Upstreams) != 2 {
		t.Fatalf("upstream cards = %+v", out.Upstreams)
	}
	members := out.Upstreams[0].EgressProxies
	if len(members) != 2 || members[0].ID != first || members[0].Name != "proxy-a" || members[0].RuntimeState == nil || *members[0].RuntimeState != "swapping" || !members[0].Effective {
		t.Fatalf("pool members = %+v", members)
	}
	if members[1].ID != second || members[1].Name != "proxy-b" || members[1].Effective {
		t.Fatalf("degraded member = %+v", members[1])
	}
	if out.Upstreams[1].EgressProxies == nil || len(out.Upstreams[1].EgressProxies) != 0 {
		t.Fatalf("direct upstream members = %#v, want empty non-nil slice", out.Upstreams[1].EgressProxies)
	}
}

// A retired member stays in the pool until an administrator removes it. The card
// must keep showing its name and disabled state instead of a blank placeholder
// that an operator cannot act on.
func TestUpstreamCardShowsRetiredPoolMember(t *testing.T) {
	now := time.Now().UTC()
	upstream := "0193f0c2-7b1a-7c3e-9f00-000000000045"
	live, retired := "0193f0c2-7b1a-7c3e-9f00-000000000046", "0193f0c2-7b1a-7c3e-9f00-000000000047"
	retiredAt := now.Add(-time.Hour)
	f := &fakeQueries{
		proxies: []store.EgressProxy{
			{ID: live, Name: "proxy-live", RuntimeState: "ready", Effective: true},
			{ID: retired, Name: "proxy-retired", RuntimeState: "disabled", RetiredAt: &retiredAt},
		},
		upstreams: []store.Upstream{{
			ID: upstream, Name: "up", Enabled: true, Tier: store.TierStandard,
			EgressProxyIDs: []string{live, retired}, Models: []store.Capability{{Tier: nil}},
		}},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, err := h.buildUpstreams(context.Background(), UpstreamsParams{Window: "24h"}, ActivePayload{})
	if err != nil {
		t.Fatal(err)
	}
	members := payload.(UpstreamsPayload).Upstreams[0].EgressProxies
	if len(members) != 2 {
		t.Fatalf("pool members = %+v", members)
	}
	if members[1].ID != retired || members[1].Name != "proxy-retired" || members[1].RuntimeState == nil || *members[1].RuntimeState != "disabled" || members[1].Effective {
		t.Fatalf("retired member = %+v", members[1])
	}
}

func TestRoutingCandidateStateDistinguishesInheritedUpstreamDisable(t *testing.T) {
	bindingTier := "blocked"
	for _, tc := range []struct {
		name   string
		c      store.LiveCandidate
		state  string
		reason string
	}{
		{"binding override", store.LiveCandidate{BindingEnabled: false, UpstreamEnabled: true, BindingTier: &bindingTier}, "disabled", "binding_disabled"},
		{"inherited upstream", store.LiveCandidate{BindingEnabled: false, UpstreamEnabled: false}, "disabled", "upstream_disabled"},
		{"available", store.LiveCandidate{BindingEnabled: true, UpstreamEnabled: true, PolicyAllowed: true}, "available", ""},
	} {
		state, reason := routingCandidateState(tc.c)
		if state != tc.state {
			t.Fatalf("%s: state = %q, want %q", tc.name, state, tc.state)
		}
		if tc.reason == "" {
			if reason != nil {
				t.Fatalf("%s: reason = %q, want nil", tc.name, *reason)
			}
			continue
		}
		if reason == nil || *reason != tc.reason {
			t.Fatalf("%s: reason = %v, want %q", tc.name, reason, tc.reason)
		}
	}
}

func TestRefreshIntervalsFollowContract(t *testing.T) {
	for name, want := range map[string]time.Duration{
		"live.active": 250 * time.Millisecond, "live.timeseries": time.Second,
		"live.summary": 2 * time.Second, "live.records": 2 * time.Second,
		"live.routing": 2 * time.Second, "live.upstreams": 2 * time.Second,
		"live.upstream-detail": 2 * time.Second,
	} {
		if got := refreshInterval(name); got != want {
			t.Fatalf("%s refresh = %s, want %s", name, got, want)
		}
	}
}

func TestFreshnessP95FromCoreStartsToSnapshot(t *testing.T) {
	now := time.Now().UTC()
	instance := "0193f0c2-7b1a-7c3e-9f00-000000000042"
	records := make([]cores.ActiveRecord, 20)
	for i := range records {
		records[i] = cores.ActiveRecord{RequestID: "req-" + string(rune('a'+i)), InstanceID: instance, Phase: "requesting", StartedAt: now.Add(-time.Duration(i) * time.Millisecond)}
	}
	peer := &fakePeer{}
	peer.set(instance, cores.LiveActive{InstanceID: instance, CapturedAt: now, Active: records})
	f := &fakeQueries{instances: []store.LiveInstance{{ID: instance, Address: "core:8080", State: "running", LiveSupported: true}}}
	h := NewHub(Options{Queries: f, Peer: peer, Now: func() time.Time { return now }})
	h.poll(context.Background())
	active := h.Active()
	ages := make([]time.Duration, 0, len(active.Records))
	for _, record := range active.Records {
		ages = append(ages, active.CapturedAt.Sub(record.StartedAt))
	}
	sort.Slice(ages, func(i, j int) bool { return ages[i] < ages[j] })
	p95 := ages[(len(ages)*95)/100-1]
	if p95 > time.Second {
		t.Fatalf("core start to snapshot p95 = %s", p95)
	}
}

func TestTerminalEventFreshnessBound(t *testing.T) {
	now := time.Now().UTC()
	eventAt := now.Add(-400 * time.Millisecond)
	f := &fakeQueries{freshness: store.LiveFreshness{LastEventAt: &eventAt, IngestLagMS: new(float64(120))}}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, uerr := h.buildSystem(context.Background(), ActivePayload{})
	if uerr != nil {
		t.Fatal(uerr)
	}
	out := payload.(SystemPayload)
	if out.LastEventAt == nil || now.Sub(*out.LastEventAt) > 5*time.Second {
		t.Fatalf("terminal event freshness = %v", out.LastEventAt)
	}
}

func TestFreshnessChainFromCoreSnapshotToFrame(t *testing.T) {
	now := time.Now().UTC()
	instance := "0193f0c2-7b1a-7c3e-9f00-000000000041"
	started := now.Add(-20 * time.Millisecond)
	peer := &fakePeer{}
	peer.set(instance, cores.LiveActive{InstanceID: instance, CapturedAt: now, Active: []cores.ActiveRecord{{
		RequestID: "req-live", InstanceID: instance, Phase: "requesting", StartedAt: started,
	}}})
	f := &fakeQueries{instances: []store.LiveInstance{{ID: instance, Address: "core:8080", State: "running", LiveSupported: true}}}
	h := NewHub(Options{Queries: f, Peer: peer, Now: func() time.Time { return now }})
	h.poll(context.Background())
	active := h.Active()
	if len(active.Records) != 1 {
		t.Fatalf("active records = %+v", active)
	}
	if age := active.CapturedAt.Sub(started); age < 0 || age > time.Second {
		t.Fatalf("core start to snapshot age = %s", age)
	}
	payload, uerr := h.build(context.Background(), parseSpec("live.active", json.RawMessage(`{}`)), active)
	if uerr != nil {
		t.Fatal(uerr)
	}
	var frame map[string]any
	if err := json.Unmarshal(payload, &frame); err != nil {
		t.Fatal(err)
	}
	if frame["captured_at"] == nil {
		t.Fatalf("frame lacks captured_at: %s", payload)
	}
}

type summaryQueries struct {
	*fakeQueries
	calls          int
	current        store.UsageOverview
	recent         store.UsageOverview
	previous       store.UsageOverview
	previousRecent store.UsageOverview
}

func (q *summaryQueries) UsageOverview(context.Context, store.UsageRange) (store.UsageOverview, error) {
	q.calls++
	switch q.calls {
	case 2:
		return q.recent, nil
	case 3:
		return q.previous, nil
	case 4:
		return q.previousRecent, nil
	default:
		return q.current, nil
	}
}

func (q *summaryQueries) UsageOverviewRollup(ctx context.Context, r store.UsageRange) (store.UsageOverview, error) {
	return q.UsageOverview(ctx, r)
}

func intPtr(v int) *int           { return &v }
func floatPtr(v float64) *float64 { return &v }

func TestStreamLimits(t *testing.T) {
	h := NewHub(Options{Queries: &fakeQueries{}, Heartbeat: time.Hour, Tick: time.Hour, MaxConnections: 1, MaxTopics: 2})
	server := httptest.NewServer(h)
	defer server.Close()

	resp, err := http.Get(server.URL + "?topics=%%%")
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != 400 {
		t.Fatalf("malformed topics: %d", resp.StatusCode)
	}
	resp.Body.Close()

	tooMany := `[{"name":"live.active"},{"name":"live.active"},{"name":"live.active"}]`
	resp, err = http.Get(server.URL + "?topics=" + encodeTopics(t, tooMany))
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != 429 {
		t.Fatalf("topic limit: %d", resp.StatusCode)
	}
	resp.Body.Close()

	first, cancel := getStream(t, server, `[{"name":"live.active"}]`, "")
	defer cancel()
	defer first.Body.Close()
	readEnvelopes(t, bufio.NewReader(first.Body), 1)
	for i := 0; i < 50; i++ {
		h.mu.Lock()
		n := len(h.conns)
		h.mu.Unlock()
		if n == 1 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	second, err := http.Get(server.URL + "?topics=" + encodeTopics(t, `[{"name":"live.active"}]`))
	if err != nil {
		t.Fatal(err)
	}
	defer second.Body.Close()
	if second.StatusCode != 429 {
		t.Fatalf("connection limit: %d", second.StatusCode)
	}
}

func TestSystemSpoolAttachmentReflectsServingCores(t *testing.T) {
	now := time.Now().UTC()
	attached, detached := true, false
	system := func(instances []store.LiveInstance) SystemPayload {
		f := &fakeQueries{instances: instances}
		h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
		payload, err := h.buildSystem(context.Background(), ActivePayload{})
		if err != nil {
			t.Fatal(err)
		}
		return payload.(SystemPayload)
	}
	serving := func(value *bool) []store.LiveInstance {
		return []store.LiveInstance{{ID: "0193f0c2-7b1a-7c3e-9f00-000000000051", Address: "core:8080", State: "running", Weight: 100, SpoolAttached: value}}
	}
	if out := system(serving(&attached)); out.Spool.Attached == nil || !*out.Spool.Attached {
		t.Fatalf("attached serving core reported %v", out.Spool.Attached)
	}
	if out := system(serving(&detached)); out.Spool.Attached == nil || *out.Spool.Attached {
		t.Fatalf("detached serving core reported %v", out.Spool.Attached)
	}
	if out := system(serving(nil)); out.Spool.Attached != nil {
		t.Fatalf("unknown attachment reported %v", out.Spool.Attached)
	}
}

// The summary payload names the business timezone so the console never
// recomputes the window itself, while the rolling bounds stay clock-based.
func TestSummaryDayBoundaryFollowsBusinessTimezone(t *testing.T) {
	loc, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 4, 3, 0, 0, 0, time.UTC)

	h := NewHub(Options{Queries: &fakeQueries{}, Now: func() time.Time { return now },
		Zone: func(context.Context) (string, *time.Location, error) { return "Asia/Shanghai", loc, nil }})
	payload, uerr := h.build(context.Background(), parseSpec("live.summary", json.RawMessage(`{"window":"24h"}`)), ActivePayload{})
	if uerr != nil {
		t.Fatalf("summary unavailable: %+v", uerr)
	}
	var out SummaryPayload
	if err := json.Unmarshal(payload, &out); err != nil {
		t.Fatal(err)
	}
	if out.Timezone != "Asia/Shanghai" || out.Window != "24h" || out.Bounds.From == nil || !out.Bounds.From.Equal(now.Add(-24*time.Hour)) {
		t.Fatalf("summary timezone/window = %q %q %v", out.Timezone, out.Window, out.Bounds.From)
	}
}

// One tick's affinity snapshot is binding-first: exact buckets and manual
// seeds keep their target and generation, a fallback covers a conversation
// without an exact bucket, and a model with neither is fresh. The newest
// terminal attempt adds a switch only for the two failover sources.
func TestConversationAffinitySnapshot(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	const (
		upA    = "0193f0c2-7b1a-7c3e-9f00-0000000000a1"
		upB    = "0193f0c2-7b1a-7c3e-9f00-0000000000a2"
		upC    = "0193f0c2-7b1a-7c3e-9f00-0000000000a3"
		upGone = "0193f0c2-7b1a-7c3e-9f00-0000000000a4"
	)
	str := func(v string) *string { return &v }
	// event is one terminal attempt: the upstream it really landed on and, as the
	// affinity target, the binding its first attempt used. The two differ exactly
	// on a failover.
	event := func(at int, downstream, prompt, model string, source, actual, binding *string) store.LiveEvent {
		return store.LiveEvent{RequestSummary: store.RequestSummary{
			EventID: "ev-" + model, RequestID: "req-" + model,
			OccurredAt: now.Add(-time.Duration(at) * time.Second), Outcome: "success", AttemptCount: 1,
			PromptCacheKey: &prompt, DownstreamKeyID: &downstream, ResolvedModel: &model,
			UpstreamID: actual, AffinitySource: source, AffinityUpstreamID: binding,
		}}
	}
	// Newest attempt first: one event per (conversation, model).
	events := []store.LiveEvent{
		event(1, "d1", "p1", "m1", str("exact"), str(upA), str(upA)),
		event(2, "d2", "p2", "m2", str("manual"), str(upA), str(upA)),
		event(3, "d3", "p3", "m3", str("fresh"), nil, nil),
		event(4, "d4", "p4", "m4", str("fresh"), nil, nil),
		event(5, "d5", "p5", "m5", str("exact"), str(upGone), str(upGone)),
		// The binding stayed on A while the attempt landed on B.
		event(6, "d6", "p6", "m6", str("temporary_failover"), str(upB), str(upA)),
		// A fault failover lost its old binding: only the new target is left.
		event(7, "d7", "p7", "m7", str("fault_failover"), str(upC), nil),
		event(8, "d8", "p8", "m8", str("exact"), str(upA), str(upA)),
		event(9, "d8", "p8", "m9", str("exact"), str(upB), str(upB)),
		event(10, "", "p10", "m10", str("fresh"), nil, nil),
		// One conversation, two models, the same upstream: the counter must
		// count the conversation once.
		event(11, "d11", "p11", "m1b", str("exact"), str(upA), str(upA)),
		event(12, "d11", "p11", "m1c", str("exact"), str(upA), str(upA)),
		// Two attempts of one (conversation, model): the newest went back to the
		// bound target, so the failover before it is over.
		event(13, "d12", "p12", "m12", str("exact"), str(upA), str(upA)),
		event(14, "d12", "p12", "m12", str("temporary_failover"), str(upB), str(upA)),
		// A failover that never left its binding is no detour.
		event(15, "d13", "p13", "m13", str("temporary_failover"), str(upA), str(upA)),
		// A fault whose takeover already wrote the new target into the bucket.
		event(16, "d16", "p16", "m16", str("fault_failover"), str(upB), nil),
		// A hard manual seed and a fallback under a fault: neither is a deviation.
		event(17, "d14", "p14", "m14", str("fault_failover"), str(upB), nil),
		event(18, "d15", "p15", "m15", str("fault_failover"), str(upB), nil),
		// The event's own first-attempt target is stale: the switch is measured
		// against the bucket, which now stands elsewhere.
		event(19, "d17", "p17", "m17", str("temporary_failover"), str(upB), str(upA)),
		// An exact bucket and a conversation fallback both name a target: the
		// model's own binding wins.
		event(20, "d18", "p18", "m18", str("exact"), str(upA), str(upA)),
		// Two buckets could match this model: one as its requested model, the other
		// as its resolved one. The resolved one is the card's target.
		event(21, "d20", "p20", "m20y", str("exact"), str(upB), str(upB)),
	}
	exact := func(model, upstream, source string, generation int64) store.AffinityBinding {
		return store.AffinityBinding{ResolvedModelID: model, RequestedModel: model, UpstreamID: upstream, Source: source, Generation: generation}
	}
	// binding is one exact bucket whose resolved and requested models differ: the
	// store keys a bucket by the resolved model, and a conversation whose event
	// only carried a requested model must still find it.
	binding := func(resolved, requested, upstream string, generation int64) store.AffinityBinding {
		return store.AffinityBinding{ResolvedModelID: resolved, RequestedModel: requested, UpstreamID: upstream, Source: "automatic", Generation: generation}
	}
	f := &fakeQueries{
		events: events,
		upstreams: []store.Upstream{
			{ID: upA, Name: "up-a"}, {ID: upB, Name: "up-b"}, {ID: upC, Name: "up-c"},
		},
		affinity: map[store.AffinityKey]store.AffinitySnapshotKey{
			{DownstreamKeyID: "d1", PromptCacheKey: "p1"}: {Epoch: 3, Exacts: []store.AffinityBinding{exact("m1", upA, "automatic", 2)}},
			{DownstreamKeyID: "d2", PromptCacheKey: "p2"}: {Epoch: 4, Exacts: []store.AffinityBinding{exact("m2", upA, "manual_seed", 5)}},
			{DownstreamKeyID: "d3", PromptCacheKey: "p3"}: {Epoch: 1, Fallback: &store.AffinityFallback{UpstreamID: upB, UpstreamName: "up-b"}},
			{DownstreamKeyID: "d5", PromptCacheKey: "p5"}: {Epoch: 2, Exacts: []store.AffinityBinding{exact("m5", upGone, "automatic", 1)}},
			{DownstreamKeyID: "d6", PromptCacheKey: "p6"}: {Epoch: 5, Exacts: []store.AffinityBinding{exact("m6", upA, "automatic", 3)}},
			{DownstreamKeyID: "d8", PromptCacheKey: "p8"}: {Epoch: 6, Exacts: []store.AffinityBinding{
				exact("m8", upA, "automatic", 1), exact("m9", upB, "automatic", 1),
			}},
			{DownstreamKeyID: "d11", PromptCacheKey: "p11"}: {Epoch: 7, Exacts: []store.AffinityBinding{
				exact("m1b", upA, "automatic", 1), exact("m1c", upA, "automatic", 1),
			}},
			{DownstreamKeyID: "d12", PromptCacheKey: "p12"}: {Epoch: 8, Exacts: []store.AffinityBinding{exact("m12", upA, "automatic", 1)}},
			{DownstreamKeyID: "d13", PromptCacheKey: "p13"}: {Epoch: 9, Exacts: []store.AffinityBinding{exact("m13", upA, "automatic", 1)}},
			{DownstreamKeyID: "d16", PromptCacheKey: "p16"}: {Epoch: 10, Exacts: []store.AffinityBinding{exact("m16", upB, "automatic", 2)}},
			{DownstreamKeyID: "d14", PromptCacheKey: "p14"}: {Epoch: 11, Exacts: []store.AffinityBinding{exact("m14", upA, "manual_seed", 4)}},
			{DownstreamKeyID: "d15", PromptCacheKey: "p15"}: {Epoch: 12, Fallback: &store.AffinityFallback{UpstreamID: upB, UpstreamName: "up-b"}},
			{DownstreamKeyID: "d17", PromptCacheKey: "p17"}: {Epoch: 13, Exacts: []store.AffinityBinding{exact("m17", upC, "automatic", 3)}},
			// A conversation fallback stands next to the model's own exact bucket.
			{DownstreamKeyID: "d18", PromptCacheKey: "p18"}: {Epoch: 14,
				Exacts:   []store.AffinityBinding{exact("m18", upA, "automatic", 6)},
				Fallback: &store.AffinityFallback{UpstreamID: upB, UpstreamName: "up-b"}},
			// The bucket is keyed by the resolved model, and this conversation only
			// ever carries the requested one.
			{DownstreamKeyID: "d19", PromptCacheKey: "p19"}: {Epoch: 15, Exacts: []store.AffinityBinding{binding("m19r", "m19q", upA, 11)}},
			// M20y is one bucket's requested model and another bucket's resolved one.
			{DownstreamKeyID: "d20", PromptCacheKey: "p20"}: {Epoch: 16, Exacts: []store.AffinityBinding{
				binding("m20x", "m20y", upA, 12), binding("m20y", "m20z", upB, 13),
			}},
		},
	}
	// A conversation seen only as an in-flight record is still part of the tick's
	// working set: it gets its own affinity entry, unbound here.
	active := ActivePayload{Records: []cores.ActiveRecord{
		{
			RequestID: "req-orphan", InstanceID: "inst", Phase: "requesting", StartedAt: now,
			PromptCacheKey: str("p9"), DownstreamKeyID: str("d9"), ResolvedModel: str("m9b"),
		},
		// In flight and carrying only the requested model, whose bucket is keyed by
		// a different resolved model.
		{
			RequestID: "req-requested", InstanceID: "inst", Phase: "requesting", StartedAt: now,
			PromptCacheKey: str("p19"), DownstreamKeyID: str("d19"), RequestedModel: str("m19q"),
		},
	}}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})

	payload, uerr := h.buildConversations(context.Background(), ConversationsParams{Limit: 50, Sort: "last_invocation"}, active)
	if uerr != nil {
		t.Fatalf("conversations unavailable: %+v", uerr)
	}
	out := payload.(ConversationsPayload)
	conversationAt := func(key string) Conversation {
		for _, c := range out.Conversations {
			if c.Key == key {
				return c
			}
		}
		t.Fatalf("conversation %s missing: %+v", key, out.Conversations)
		return Conversation{}
	}
	affinityFor := func(key, model string) ConversationAffinity {
		for _, a := range conversationAt(key).Affinity {
			if a.Model == model {
				return a
			}
		}
		t.Fatalf("no affinity for %s/%s: %+v", key, model, conversationAt(key).Affinity)
		return ConversationAffinity{}
	}
	key := func(downstream, prompt string) string { return "ck:" + downstream + ":" + prompt }

	if a := affinityFor(key("d1", "p1"), "m1"); a.Source != "exact" || a.EffectiveUpstreamID == nil || *a.EffectiveUpstreamID != upA ||
		a.EffectiveUpstreamName == nil || *a.EffectiveUpstreamName != "up-a" || a.Generation == nil || *a.Generation != 2 || a.Switch != nil {
		t.Fatalf("exact affinity = %+v", a)
	}
	if a := affinityFor(key("d2", "p2"), "m2"); a.Source != "manual_seed" || a.Generation == nil || *a.Generation != 5 || a.Switch != nil {
		t.Fatalf("manual seed affinity = %+v", a)
	}
	if a := affinityFor(key("d3", "p3"), "m3"); a.Source != "fallback" || a.EffectiveUpstreamID == nil || *a.EffectiveUpstreamID != upB ||
		a.EffectiveUpstreamName == nil || *a.EffectiveUpstreamName != "up-b" || a.Generation != nil || a.Switch != nil {
		t.Fatalf("fallback affinity = %+v", a)
	}
	if a := affinityFor(key("d4", "p4"), "m4"); a.Source != "fresh" || a.EffectiveUpstreamID != nil ||
		a.EffectiveUpstreamName != nil || a.Generation != nil || a.Switch != nil {
		t.Fatalf("fresh affinity = %+v", a)
	}
	// An archived upstream keeps its id but loses its name.
	if a := affinityFor(key("d5", "p5"), "m5"); a.Source != "exact" || a.EffectiveUpstreamID == nil ||
		*a.EffectiveUpstreamID != upGone || a.EffectiveUpstreamName != nil || a.Generation == nil {
		t.Fatalf("archived target affinity = %+v", a)
	}
	if a := affinityFor(key("d6", "p6"), "m6"); a.Source != "exact" || a.EffectiveUpstreamID == nil || *a.EffectiveUpstreamID != upA ||
		a.Switch == nil || a.Switch.Reason != "temporary_failover" ||
		a.Switch.FromUpstreamID == nil || *a.Switch.FromUpstreamID != upA ||
		a.Switch.FromUpstreamName == nil || *a.Switch.FromUpstreamName != "up-a" ||
		a.Switch.ToUpstreamID == nil || *a.Switch.ToUpstreamID != upB ||
		a.Switch.ToUpstreamName == nil || *a.Switch.ToUpstreamName != "up-b" {
		t.Fatalf("temporary failover affinity = %+v", a)
	}
	if a := affinityFor(key("d7", "p7"), "m7"); a.Source != "fresh" || a.EffectiveUpstreamID != nil ||
		a.Switch == nil || a.Switch.Reason != "fault_failover" || a.Switch.FromUpstreamID != nil || a.Switch.FromUpstreamName != nil ||
		a.Switch.ToUpstreamID == nil || *a.Switch.ToUpstreamID != upC || a.Switch.ToUpstreamName == nil || *a.Switch.ToUpstreamName != "up-c" {
		t.Fatalf("fault failover affinity = %+v", a)
	}
	// The newest attempt returned to the bound target: the failover before it is
	// gone, because the newest terminal attempt alone decides.
	if a := affinityFor(key("d12", "p12"), "m12"); a.Source != "exact" || a.EffectiveUpstreamID == nil || *a.EffectiveUpstreamID != upA || a.Switch != nil {
		t.Fatalf("returned binding affinity = %+v", a)
	}
	// A temporary failover whose binding and real target agree is no switch.
	if a := affinityFor(key("d13", "p13"), "m13"); a.Source != "exact" || a.EffectiveUpstreamID == nil || *a.EffectiveUpstreamID != upA || a.Switch != nil {
		t.Fatalf("stayed-on-binding affinity = %+v", a)
	}
	// A hard constraint never reports a switch, even while a fault is the newest
	// attempt: a manual seed and a fallback are not deviations (REQ-AFF-017).
	if a := affinityFor(key("d14", "p14"), "m14"); a.Source != "manual_seed" || a.Switch != nil {
		t.Fatalf("manual seed under fault = %+v", a)
	}
	if a := affinityFor(key("d15", "p15"), "m15"); a.Source != "fallback" || a.Switch != nil {
		t.Fatalf("fallback under fault = %+v", a)
	}
	// The takeover wrote the attempt's target into the bucket: the fault is over
	// even though that attempt is still the newest one.
	if a := affinityFor(key("d16", "p16"), "m16"); a.Source != "exact" || a.EffectiveUpstreamID == nil ||
		*a.EffectiveUpstreamID != upB || a.Switch != nil {
		t.Fatalf("replaced-bucket affinity = %+v", a)
	}
	// The deviation is measured from the bucket's target, not from the event's
	// own first-attempt field, which a later rebind leaves stale.
	if a := affinityFor(key("d17", "p17"), "m17"); a.Switch == nil || a.Switch.Reason != "temporary_failover" ||
		a.Switch.FromUpstreamID == nil || *a.Switch.FromUpstreamID != upC ||
		a.Switch.ToUpstreamID == nil || *a.Switch.ToUpstreamID != upB {
		t.Fatalf("bucket-relative switch = %+v", a)
	}
	// The exact bucket outranks the conversation fallback: swapping the two
	// resolution branches would resolve this card to B while the model's own
	// binding stands on A.
	if a := affinityFor(key("d18", "p18"), "m18"); a.Source != "exact" || a.EffectiveUpstreamID == nil ||
		*a.EffectiveUpstreamID != upA || a.EffectiveUpstreamName == nil || *a.EffectiveUpstreamName != "up-a" ||
		a.Generation == nil || *a.Generation != 6 || a.Switch != nil {
		t.Fatalf("exact over fallback affinity = %+v", a)
	}
	// A bucket keyed by a different resolved model still resolves a conversation
	// whose event only carried the requested model.
	if a := affinityFor(key("d19", "p19"), "m19q"); a.Source != "exact" || a.EffectiveUpstreamID == nil ||
		*a.EffectiveUpstreamID != upA || a.EffectiveUpstreamName == nil || *a.EffectiveUpstreamName != "up-a" ||
		a.Generation == nil || *a.Generation != 11 || a.Switch != nil {
		t.Fatalf("requested-model affinity = %+v", a)
	}
	// When both lookups could match, the resolved-model bucket is the target; the
	// other one names this model only as its requested model.
	if a := affinityFor(key("d20", "p20"), "m20y"); a.Source != "exact" || a.EffectiveUpstreamID == nil ||
		*a.EffectiveUpstreamID != upB || a.EffectiveUpstreamName == nil || *a.EffectiveUpstreamName != "up-b" ||
		a.Generation == nil || *a.Generation != 13 || a.Switch != nil {
		t.Fatalf("resolved-model precedence = %+v", a)
	}
	// Two models of one conversation, sorted by model, and neither switched.
	c8 := conversationAt(key("d8", "p8"))
	if len(c8.Affinity) != 2 || c8.Affinity[0].Model != "m8" || c8.Affinity[1].Model != "m9" ||
		c8.Affinity[0].Switch != nil || c8.Affinity[1].Switch != nil {
		t.Fatalf("multi-model affinity = %+v", c8.Affinity)
	}
	// An in-flight-only conversation is part of the working set: without a
	// binding its single model reads 待分配 rather than no information.
	if a := affinityFor(key("d9", "p9"), "m9b"); a.Source != "fresh" || a.EffectiveUpstreamID != nil ||
		a.EffectiveUpstreamName != nil || a.Generation != nil || a.Switch != nil {
		t.Fatalf("in-flight-only conversation affinity = %+v", a)
	}
	// A conversation without a downstream key has no affinity key at all, so it
	// reports no affinity information instead of an unassigned target.
	if keyless := conversationAt(key("", "p10")); keyless.Affinity == nil || len(keyless.Affinity) != 0 {
		t.Fatalf("keyless conversation affinity = %+v", keyless.Affinity)
	}

	// Both topics of one tick share the snapshot and its captured_at.
	upPayload, uerr := h.buildUpstreams(context.Background(), UpstreamsParams{Window: "24h"}, active)
	if uerr != nil {
		t.Fatalf("upstreams unavailable: %+v", uerr)
	}
	cards := upPayload.(UpstreamsPayload)
	if cards.CapturedAt.IsZero() || !cards.CapturedAt.Equal(out.CapturedAt) {
		t.Fatalf("captured_at mismatch: conversations=%s upstreams=%s", out.CapturedAt, cards.CapturedAt)
	}
	byID := map[string]UpstreamCard{}
	for _, c := range cards.Upstreams {
		byID[c.ID] = c
	}
	// d18's fallback is not its target and d19 is only in flight, and both count
	// for A through their exact bucket.
	if c := byID[upA]; c.AffinityConversations == nil || *c.AffinityConversations != 10 || strings.Join(c.AffinityModels, ",") != "m1,m12,m13,m14,m18,m19q,m1b,m1c,m2,m6,m8,m9" {
		t.Fatalf("upstream A counters = %+v", c)
	}
	// One conversation (d8/p8) counts for both A and B, and its whole model set
	// joins the counted conversations of each upstream; d15's fallback and d16's
	// replaced bucket both stand on B, as does d20's resolved-model bucket. d18's
	// fallback does not: its exact bucket stands on A, so m18 never reaches B.
	if c := byID[upB]; c.AffinityConversations == nil || *c.AffinityConversations != 5 || strings.Join(c.AffinityModels, ",") != "m15,m16,m20y,m3,m8,m9" {
		t.Fatalf("upstream B counters = %+v", c)
	}
	// d17's bucket stands on C while its newest attempt landed elsewhere: the
	// bucket is the effective target, so the conversation counts for C.
	if c := byID[upC]; c.AffinityConversations == nil || *c.AffinityConversations != 1 || strings.Join(c.AffinityModels, ",") != "m17" {
		t.Fatalf("upstream C counters = %+v", c)
	}

	// An unbuildable snapshot is unknown everywhere, never zero.
	f.affinityErr = context.DeadlineExceeded
	broken := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	if payload, uerr := broken.buildConversations(context.Background(), ConversationsParams{Limit: 50, Sort: "last_invocation"}, active); uerr != nil {
		t.Fatal(uerr)
	} else {
		unknown := payload.(ConversationsPayload)
		for _, c := range unknown.Conversations {
			if c.Affinity != nil {
				t.Fatalf("conversation %s affinity = %+v, want null", c.Key, c.Affinity)
			}
		}
		raw, _ := json.Marshal(unknown)
		if !strings.Contains(string(raw), `"affinity":null`) {
			t.Fatalf("affinity must serialize as null: %s", raw)
		}
	}
	if payload, uerr := broken.buildUpstreams(context.Background(), UpstreamsParams{Window: "24h"}, active); uerr != nil {
		t.Fatal(uerr)
	} else {
		for _, c := range payload.(UpstreamsPayload).Upstreams {
			if c.AffinityConversations != nil || c.AffinityModels != nil || c.AffinityTargets != nil {
				t.Fatalf("upstream %s counters = %+v, want null", c.ID, c)
			}
		}
	}
}

// The switch comes only from the newest attempt's own fields (REQ-LIVE-026):
// the upstream it really landed on is the to target, the binding target its
// first attempt used is the from target, and the stored binding row is never
// consulted. Only the two failover sources may switch, and only a real
// deviation does.
// Every row is an event's affinity_source, so manual_seed and fallback —
// binding sources, not event sources — are not cases here; the hard-constraint
// coverage lives in TestConversationAffinitySnapshot.
func TestAffinitySwitchDerivation(t *testing.T) {
	const (
		upA = "0193f0c2-7b1a-7c3e-9f00-0000000000a1"
		upB = "0193f0c2-7b1a-7c3e-9f00-0000000000a2"
		upC = "0193f0c2-7b1a-7c3e-9f00-0000000000a3"
	)
	names := map[string]string{upA: "up-a", upB: "up-b", upC: "up-c"}
	event := func(source, actual, binding *string) store.LiveEvent {
		return store.LiveEvent{RequestSummary: store.RequestSummary{
			UpstreamID: actual, AffinitySource: source, AffinityUpstreamID: binding,
		}}
	}
	type switchCase struct {
		name   string
		source *string
		actual *string
		// binding is the event's own first-attempt field; bucket overrides the
		// binding that currently stands, which is what a deviation is measured
		// against (absent means the two coincide).
		binding    *string
		bucket     *string
		wantReason string
		wantFrom   *string
		wantTo     *string
	}
	cases := []switchCase{
		// No source at all, and every non-failover source, stays silent even when
		// the attempt and the binding disagree.
		{name: "no source", source: nil, actual: new(upB), binding: new(upA)},
		{name: "fresh", source: new("fresh"), actual: new(upB), binding: new(upA)},
		{name: "exact", source: new("exact"), actual: new(upB), binding: new(upA)},
		{name: "manual", source: new("manual"), actual: new(upB), binding: new(upA)},
		{name: "disabled", source: new("disabled"), actual: new(upB), binding: new(upA)},
		// A temporary failover is a detour only when it left its binding.
		{name: "temporary failover", source: new("temporary_failover"), actual: new(upB), binding: new(upA),
			wantReason: "temporary_failover", wantFrom: new(upA), wantTo: new(upB)},
		{name: "temporary failover back on binding", source: new("temporary_failover"), actual: new(upA), binding: new(upA)},
		{name: "temporary failover without affinity target", source: new("temporary_failover"), actual: new(upB), binding: nil},
		{name: "temporary failover without actual upstream", source: new("temporary_failover"), actual: nil, binding: new(upA)},
		// A tier preference is a detour only when it left its binding.
		{name: "tier preference", source: new("tier_preference"), actual: new(upB), binding: new(upA),
			wantReason: "tier_preference", wantFrom: new(upA), wantTo: new(upB)},
		{name: "tier preference back on binding", source: new("tier_preference"), actual: new(upA), binding: new(upA)},
		{name: "tier preference without affinity target", source: new("tier_preference"), actual: new(upB), binding: nil},
		{name: "tier preference against a moved bucket", source: new("tier_preference"), actual: new(upB), binding: new(upA), bucket: new(upC),
			wantReason: "tier_preference", wantFrom: new(upC), wantTo: new(upB)},
		{name: "tier preference whose bucket names the target", source: new("tier_preference"), actual: new(upB), binding: nil, bucket: new(upB)},
		// A fault failover's old binding is not captured yet, so the source alone
		// states the deviation and only the new target renders.
		{name: "fault failover", source: new("fault_failover"), actual: new(upB), binding: nil,
			wantReason: "fault_failover", wantTo: new(upB)},
		{name: "fault failover without actual upstream", source: new("fault_failover"), actual: nil, binding: nil},
		// The standing bucket decides both the from target and whether a switch
		// still exists: the event's own field can be stale after a rebind, and a
		// takeover that already wrote the attempt's target ends the fault.
		{name: "temporary failover against a moved bucket", source: new("temporary_failover"), actual: new(upB), binding: new(upA), bucket: new(upC),
			wantReason: "temporary_failover", wantFrom: new(upC), wantTo: new(upB)},
		{name: "fault failover already replaced the bucket", source: new("fault_failover"), actual: new(upB), binding: nil, bucket: new(upB)},
		// A standing bucket that already names the attempt's target ends either
		// failover, while a fault whose bucket moved elsewhere still is one: the
		// fault is over only once that target is the binding.
		{name: "temporary failover whose bucket names the target", source: new("temporary_failover"), actual: new(upB), binding: nil, bucket: new(upB)},
		{name: "fault failover against an unrelated bucket", source: new("fault_failover"), actual: new(upB), binding: new(upA), bucket: new(upC),
			wantReason: "fault_failover", wantTo: new(upB)},
	}
	same := func(a, b *string) bool {
		if a == nil || b == nil {
			return a == nil && b == nil
		}
		return *a == *b
	}
	show := func(v *string) string {
		if v == nil {
			return "<nil>"
		}
		return *v
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			standing := tc.bucket
			if standing == nil {
				standing = tc.binding
			}
			var bucket *store.AffinityBinding
			if standing != nil {
				bucket = &store.AffinityBinding{UpstreamID: *standing, Source: "automatic", Generation: 1}
			}
			newest := event(tc.source, tc.actual, tc.binding)
			got := affinitySwitch(&newest, names, bucket)
			if tc.wantReason == "" {
				if got != nil {
					t.Fatalf("switch = %s from %s to %s, want nil", got.Reason, show(got.FromUpstreamID), show(got.ToUpstreamID))
				}
				return
			}
			if got == nil {
				t.Fatalf("switch = nil, want %s", tc.wantReason)
			}
			if got.Reason != tc.wantReason || !same(got.FromUpstreamID, tc.wantFrom) || !same(got.ToUpstreamID, tc.wantTo) {
				t.Fatalf("switch = %s from %s to %s, want %s from %s to %s", got.Reason,
					show(got.FromUpstreamID), show(got.ToUpstreamID), tc.wantReason, show(tc.wantFrom), show(tc.wantTo))
			}
			var wantFromName, wantToName *string
			if tc.wantFrom != nil {
				wantFromName = new(names[*tc.wantFrom])
			}
			if tc.wantTo != nil {
				wantToName = new(names[*tc.wantTo])
			}
			if !same(got.FromUpstreamName, wantFromName) || !same(got.ToUpstreamName, wantToName) {
				t.Fatalf("switch names = %s/%s, want %s/%s", show(got.FromUpstreamName), show(got.ToUpstreamName), show(wantFromName), show(wantToName))
			}
		})
	}
}

// A card's affinity breakdown is one row per (model, effective target) among the
// conversations that count for that card: a model whose target differs between
// two counted conversations splits into two rows, a 待分配 model keeps a null
// target, and an archived target keeps its id with no name. A conversation of
// another card never contributes a count.
func TestUpstreamAffinityTargets(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	const (
		upA    = "0193f0c2-7b1a-7c3e-9f00-0000000000a1"
		upB    = "0193f0c2-7b1a-7c3e-9f00-0000000000a2"
		upC    = "0193f0c2-7b1a-7c3e-9f00-0000000000a3"
		upGone = "0193f0c2-7b1a-7c3e-9f00-0000000000a4"
	)
	// boundEvent is one terminal attempt on the model's exact binding. A nil
	// target is a 待分配 model: no binding and no effective target.
	boundEvent := func(at int, downstream, prompt, model string, target *string) store.LiveEvent {
		source := "fresh"
		if target != nil {
			source = "exact"
		}
		return store.LiveEvent{RequestSummary: store.RequestSummary{
			EventID: "ev-" + downstream + "-" + model, RequestID: "req-" + downstream + "-" + model,
			OccurredAt: now.Add(-time.Duration(at) * time.Second), Outcome: "success", AttemptCount: 1,
			PromptCacheKey: &prompt, DownstreamKeyID: &downstream, ResolvedModel: &model,
			UpstreamID: target, AffinitySource: &source, AffinityUpstreamID: target,
		}}
	}
	binding := func(model, upstream string) store.AffinityBinding {
		return store.AffinityBinding{ResolvedModelID: model, RequestedModel: model, UpstreamID: upstream, Source: "automatic", Generation: 1}
	}
	events := []store.LiveEvent{
		// d1 counts for A and for the archived target; d2 counts for A and has a
		// 待分配 model.
		boundEvent(1, "d1", "p1", "m1", new(upA)),
		boundEvent(2, "d1", "p1", "m2", new(upGone)),
		boundEvent(3, "d2", "p2", "m3", new(upA)),
		boundEvent(4, "d2", "p2", "m4", nil),
		// d3 targets only B, so its m5 must not reach A's rows.
		boundEvent(5, "d3", "p3", "m5", new(upB)),
		// d4 counts for A and B; d5 counts for both too but resolves m5 to B, so
		// m5 splits into two rows on A's card.
		boundEvent(6, "d4", "p4", "m5", new(upA)),
		boundEvent(7, "d4", "p4", "m6", new(upB)),
		boundEvent(8, "d5", "p5", "m5", new(upB)),
		boundEvent(9, "d5", "p5", "m7", new(upA)),
	}
	f := &fakeQueries{
		events:    events,
		upstreams: []store.Upstream{{ID: upA, Name: "up-a"}, {ID: upB, Name: "up-b"}, {ID: upC, Name: "up-c"}},
		affinity: map[store.AffinityKey]store.AffinitySnapshotKey{
			{DownstreamKeyID: "d1", PromptCacheKey: "p1"}: {Exacts: []store.AffinityBinding{binding("m1", upA), binding("m2", upGone)}},
			{DownstreamKeyID: "d2", PromptCacheKey: "p2"}: {Exacts: []store.AffinityBinding{binding("m3", upA)}},
			{DownstreamKeyID: "d3", PromptCacheKey: "p3"}: {Exacts: []store.AffinityBinding{binding("m5", upB)}},
			{DownstreamKeyID: "d4", PromptCacheKey: "p4"}: {Exacts: []store.AffinityBinding{binding("m5", upA), binding("m6", upB)}},
			{DownstreamKeyID: "d5", PromptCacheKey: "p5"}: {Exacts: []store.AffinityBinding{binding("m5", upB), binding("m7", upA)}},
		},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, err := h.buildUpstreams(context.Background(), UpstreamsParams{Window: "24h"}, ActivePayload{})
	if err != nil {
		t.Fatalf("upstreams unavailable: %+v", err)
	}
	cards := payload.(UpstreamsPayload)
	byID := map[string]UpstreamCard{}
	for _, c := range cards.Upstreams {
		byID[c.ID] = c
	}
	if c := byID[upA]; c.AffinityConversations == nil || *c.AffinityConversations != 4 ||
		strings.Join(c.AffinityModels, ",") != "m1,m2,m3,m4,m5,m6,m7" {
		t.Fatalf("upstream A counters = %+v", c)
	}
	wantA := []UpstreamAffinityTarget{
		{Model: "m1", EffectiveUpstreamID: new(upA), EffectiveUpstreamName: new("up-a"), ConversationCount: 1},
		{Model: "m2", EffectiveUpstreamID: new(upGone), ConversationCount: 1},
		{Model: "m3", EffectiveUpstreamID: new(upA), EffectiveUpstreamName: new("up-a"), ConversationCount: 1},
		{Model: "m4", ConversationCount: 1},
		{Model: "m5", EffectiveUpstreamID: new(upA), EffectiveUpstreamName: new("up-a"), ConversationCount: 1},
		{Model: "m5", EffectiveUpstreamID: new(upB), EffectiveUpstreamName: new("up-b"), ConversationCount: 1},
		{Model: "m6", EffectiveUpstreamID: new(upB), EffectiveUpstreamName: new("up-b"), ConversationCount: 1},
		{Model: "m7", EffectiveUpstreamID: new(upA), EffectiveUpstreamName: new("up-a"), ConversationCount: 1},
	}
	if !reflect.DeepEqual(byID[upA].AffinityTargets, wantA) {
		t.Fatalf("upstream A targets = %+v, want %+v", byID[upA].AffinityTargets, wantA)
	}
	if c := byID[upB]; c.AffinityConversations == nil || *c.AffinityConversations != 3 ||
		strings.Join(c.AffinityModels, ",") != "m5,m6,m7" {
		t.Fatalf("upstream B counters = %+v", c)
	}
	wantB := []UpstreamAffinityTarget{
		{Model: "m5", EffectiveUpstreamID: new(upA), EffectiveUpstreamName: new("up-a"), ConversationCount: 1},
		{Model: "m5", EffectiveUpstreamID: new(upB), EffectiveUpstreamName: new("up-b"), ConversationCount: 2},
		{Model: "m6", EffectiveUpstreamID: new(upB), EffectiveUpstreamName: new("up-b"), ConversationCount: 1},
		{Model: "m7", EffectiveUpstreamID: new(upA), EffectiveUpstreamName: new("up-a"), ConversationCount: 1},
	}
	if !reflect.DeepEqual(byID[upB].AffinityTargets, wantB) {
		t.Fatalf("upstream B targets = %+v, want %+v", byID[upB].AffinityTargets, wantB)
	}
	// A card the snapshot binds nothing to reports the empty snapshot, not null.
	if c := byID[upC]; c.AffinityConversations == nil || *c.AffinityConversations != 0 ||
		c.AffinityModels == nil || len(c.AffinityModels) != 0 || c.AffinityTargets == nil || len(c.AffinityTargets) != 0 {
		t.Fatalf("upstream C counters = %+v", c)
	}
	raw, err := json.Marshal(cards)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"affinity_targets":[]`) {
		t.Fatalf("an available empty snapshot must serialize the breakdown as []: %s", raw)
	}
	// An unbuildable snapshot is unknown everywhere, never zero.
	f.affinityErr = context.DeadlineExceeded
	broken := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	unknownPayload, err := broken.buildUpstreams(context.Background(), UpstreamsParams{Window: "24h"}, ActivePayload{})
	if err != nil {
		t.Fatalf("upstreams unavailable: %+v", err)
	}
	for _, c := range unknownPayload.(UpstreamsPayload).Upstreams {
		if c.AffinityConversations != nil || c.AffinityModels != nil || c.AffinityTargets != nil {
			t.Fatalf("upstream %s affinity = %+v, want null everywhere", c.ID, c)
		}
	}
	raw, err = json.Marshal(unknownPayload)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"affinity_targets":null`) {
		t.Fatalf("an unavailable snapshot must serialize the breakdown as null: %s", raw)
	}
}

// The tick's working set is the in-flight requests plus the last five minutes of
// terminal events, so the affinity snapshot covers both: a conversation that is
// only in flight gets its entry and counts for its upstream, a model that joins
// an already terminal conversation in flight gets an entry too, and an in-flight
// record never ends a switch a terminal failover established.
func TestAffinitySnapshotCoversInFlightWorkingSet(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	const (
		upA = "0193f0c2-7b1a-7c3e-9f00-0000000000a1"
		upB = "0193f0c2-7b1a-7c3e-9f00-0000000000a2"
		upC = "0193f0c2-7b1a-7c3e-9f00-0000000000a3"
	)
	event := func(at int, downstream, prompt, model string, source, actual, binding *string) store.LiveEvent {
		return store.LiveEvent{RequestSummary: store.RequestSummary{
			EventID: "ev-" + model, RequestID: "req-" + model,
			OccurredAt: now.Add(-time.Duration(at) * time.Second), Outcome: "success", AttemptCount: 1,
			PromptCacheKey: new(prompt), DownstreamKeyID: new(downstream), ResolvedModel: new(model),
			UpstreamID: actual, AffinitySource: source, AffinityUpstreamID: binding,
		}}
	}
	record := func(downstream, prompt string, resolved, requested *string) cores.ActiveRecord {
		return cores.ActiveRecord{
			RequestID: "req-" + downstream, InstanceID: "inst", Phase: "requesting", StartedAt: now,
			PromptCacheKey: new(prompt), DownstreamKeyID: new(downstream),
			ResolvedModel: resolved, RequestedModel: requested,
		}
	}
	exact := func(model, upstream string) store.AffinityBinding {
		return store.AffinityBinding{ResolvedModelID: model, RequestedModel: model, UpstreamID: upstream, Source: "automatic", Generation: 1}
	}
	f := &fakeQueries{
		events: []store.LiveEvent{
			// A terminal conversation bound to A, and one whose newest attempt
			// failed over to B while its binding row still says A.
			event(1, "d3", "p3", "m3", new("exact"), new(upA), new(upA)),
			event(2, "d4", "p4", "m4", new("temporary_failover"), new(upB), new(upA)),
		},
		upstreams: []store.Upstream{{ID: upA, Name: "up-a"}, {ID: upB, Name: "up-b"}, {ID: upC, Name: "up-c"}},
		affinity: map[store.AffinityKey]store.AffinitySnapshotKey{
			{DownstreamKeyID: "d1", PromptCacheKey: "p1"}: {Epoch: 1, Exacts: []store.AffinityBinding{exact("m1", upA)}},
			{DownstreamKeyID: "d3", PromptCacheKey: "p3"}: {Epoch: 2, Exacts: []store.AffinityBinding{exact("m3", upA), exact("m3b", upB)}},
			{DownstreamKeyID: "d4", PromptCacheKey: "p4"}: {Epoch: 3, Exacts: []store.AffinityBinding{exact("m4", upA)}},
		},
	}
	active := ActivePayload{Records: []cores.ActiveRecord{
		// Only in flight and bound: it still gets its entry and counts for A.
		record("d1", "p1", new("m1"), nil),
		// Only in flight and unbound: 待分配.
		record("d2", "p2", nil, new("m2")),
		// A model that joins an already terminal conversation.
		record("d3", "p3", new("m3b"), nil),
		// A newer in-flight attempt of the model that failed over. It states no
		// source, so it cannot end the switch the terminal attempt established.
		record("d4", "p4", new("m4"), nil),
	}}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})

	payload, uerr := h.buildConversations(context.Background(), ConversationsParams{Limit: 50, Sort: "last_invocation"}, active)
	if uerr != nil {
		t.Fatalf("conversations unavailable: %+v", uerr)
	}
	out := payload.(ConversationsPayload)
	affinityAt := func(key, model string) ConversationAffinity {
		for _, c := range out.Conversations {
			if c.Key != key {
				continue
			}
			for _, a := range c.Affinity {
				if a.Model == model {
					return a
				}
			}
			t.Fatalf("no affinity for %s/%s: %+v", key, model, c.Affinity)
		}
		t.Fatalf("conversation %s missing: %+v", key, out.Conversations)
		return ConversationAffinity{}
	}
	if a := affinityAt("ck:d1:p1", "m1"); a.Source != "exact" || a.EffectiveUpstreamID == nil ||
		*a.EffectiveUpstreamID != upA || a.EffectiveUpstreamName == nil || *a.EffectiveUpstreamName != "up-a" || a.Switch != nil {
		t.Fatalf("in-flight-only bound affinity = %+v", a)
	}
	if a := affinityAt("ck:d2:p2", "m2"); a.Source != "fresh" || a.EffectiveUpstreamID != nil ||
		a.EffectiveUpstreamName != nil || a.Generation != nil || a.Switch != nil {
		t.Fatalf("in-flight-only unbound affinity = %+v", a)
	}
	if a := affinityAt("ck:d3:p3", "m3b"); a.Source != "exact" || a.EffectiveUpstreamID == nil ||
		*a.EffectiveUpstreamID != upB || a.Switch != nil {
		t.Fatalf("in-flight model of a terminal conversation = %+v", a)
	}
	if a := affinityAt("ck:d4:p4", "m4"); a.Switch == nil || a.Switch.Reason != "temporary_failover" ||
		a.Switch.FromUpstreamID == nil || *a.Switch.FromUpstreamID != upA ||
		a.Switch.ToUpstreamID == nil || *a.Switch.ToUpstreamID != upB {
		t.Fatalf("in-flight attempt ended the switch = %+v", a)
	}
	// The in-flight members count for their upstreams exactly like terminal ones,
	// and live.upstreams reuses this tick's snapshot.
	upPayload, uerr := h.buildUpstreams(context.Background(), UpstreamsParams{Window: "24h"}, active)
	if uerr != nil {
		t.Fatalf("upstreams unavailable: %+v", uerr)
	}
	byID := map[string]UpstreamCard{}
	for _, c := range upPayload.(UpstreamsPayload).Upstreams {
		byID[c.ID] = c
	}
	if c := byID[upA]; c.AffinityConversations == nil || *c.AffinityConversations != 3 ||
		strings.Join(c.AffinityModels, ",") != "m1,m3,m3b,m4" {
		t.Fatalf("upstream A counters = %+v", c)
	}
	if c := byID[upB]; c.AffinityConversations == nil || *c.AffinityConversations != 1 ||
		strings.Join(c.AffinityModels, ",") != "m3,m3b" {
		t.Fatalf("upstream B counters = %+v", c)
	}
	if c := byID[upC]; c.AffinityConversations == nil || *c.AffinityConversations != 0 {
		t.Fatalf("upstream C counters = %+v", c)
	}
}

// upstreamDetailEvent is one terminal attempt of a (conversation, model) pair
// with the affinity fields the tick snapshot reads: the upstream it landed on
// and, separately, the binding target its first attempt used.
func upstreamDetailEvent(now time.Time, downstream, prompt, model, upstream, source string, binding *string) store.LiveEvent {
	return store.LiveEvent{RequestSummary: store.RequestSummary{
		EventID: "ev-" + downstream + "-" + model, RequestID: "req-" + downstream,
		OccurredAt: now.Add(-time.Minute), Outcome: "success", AttemptCount: 1,
		PromptCacheKey: new(prompt), DownstreamKeyID: new(downstream), ResolvedModel: new(model),
		UpstreamID: new(upstream), AffinitySource: new(source), AffinityUpstreamID: binding,
	}}
}

func upstreamDetailBinding(model, upstream string) store.AffinityBinding {
	return store.AffinityBinding{ResolvedModelID: model, RequestedModel: model, UpstreamID: upstream, Source: "automatic", Generation: 1}
}

// upstreamDetailLatency is one window that holds a sample of every metric, so
// a truncation test can rely on the entry's byte size.
func upstreamDetailLatency(base float64) store.LiveUpstreamLatency {
	return store.LiveUpstreamLatency{
		TTFTAvgMS: new(base), TTFTP95MS: new(base + 1), TTFBAvgMS: new(base + 2), TTFBP95MS: new(base + 3),
		DurationAvgMS: new(base + 4), DurationP95MS: new(base + 5),
	}
}

// upstreamDetailWantWindow is the window upstreamDetailLatency(base) renders as:
// all six figures distinct, so a dropped or transposed field cannot pass as
// another one's value.
func upstreamDetailWantWindow(base float64) UpstreamDetailMetricWindow {
	return UpstreamDetailMetricWindow{
		TTFTAvgMS: new(base), TTFTP95MS: new(base + 1), TTFBAvgMS: new(base + 2), TTFBP95MS: new(base + 3),
		DurationAvgMS: new(base + 4), DurationP95MS: new(base + 5),
	}
}

// checkUpstreamDetailWindow asserts every one of the six figures, each against
// its own distinct value.
func checkUpstreamDetailWindow(t *testing.T, label string, got UpstreamDetailMetricWindow, base float64) {
	t.Helper()
	want := upstreamDetailWantWindow(base)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s window = %+v, want %+v", label, got, want)
	}
}

func upstreamDetailConversationUsage(downstream, prompt string, requests int64, at time.Time) store.LiveUpstreamConversationUsage {
	return store.LiveUpstreamConversationUsage{
		DownstreamKeyID: downstream, PromptCacheKey: prompt,
		LiveUpstreamUsageTotals: store.LiveUpstreamUsageTotals{
			Requests: requests, SuccessRequests: requests, TotalTokens: requests * 10,
			CachedInputTokens: requests, CostUSD: new(0.5), LastAt: new(at),
			M5: upstreamDetailLatency(120.5), Today: upstreamDetailLatency(130.5),
		},
	}
}

func upstreamDetailModelUsage(model string, requests int64, at time.Time) store.LiveUpstreamModelUsage {
	return store.LiveUpstreamModelUsage{
		Model: model,
		LiveUpstreamUsageTotals: store.LiveUpstreamUsageTotals{
			Requests: requests, SuccessRequests: requests, TotalTokens: requests * 10,
			CachedInputTokens: requests, CostUSD: new(0.5), LastAt: new(at),
			M5: upstreamDetailLatency(120.5), Today: upstreamDetailLatency(130.5),
		},
	}
}

// The conversation list is the tick snapshot's membership for one upstream:
// a conversation that targets the upstream appears even without a call — in
// flight only included — one that switched away does not, and the row counters
// come only from the calls the store attributed to that upstream.
func TestUpstreamDetailMembershipFollowsAffinitySnapshot(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	const (
		upA = "0193f0c2-7b1a-7c3e-9f00-0000000000a1"
		upB = "0193f0c2-7b1a-7c3e-9f00-0000000000a2"
	)
	lastAt := now.Add(-2 * time.Minute)
	f := &fakeQueries{
		events: []store.LiveEvent{
			upstreamDetailEvent(now, "d1", "p1", "m1", upA, "exact", new(upA)),
			upstreamDetailEvent(now, "d2", "p2", "m2", upA, "exact", new(upA)),
			upstreamDetailEvent(now, "d3", "p3", "m3", upB, "exact", new(upB)),
			upstreamDetailEvent(now, "d4", "p4", "m4", "", "fresh", nil),
			// The binding stayed on A, but the newest attempt failed over to B:
			// the conversation keeps its A row with no call counted for A.
			upstreamDetailEvent(now, "d5", "p5", "m5", upB, "temporary_failover", new(upA)),
		},
		upstreams: []store.Upstream{{ID: upA, Name: "up-a"}, {ID: upB, Name: "up-b"}},
		affinity: map[store.AffinityKey]store.AffinitySnapshotKey{
			{DownstreamKeyID: "d1", PromptCacheKey: "p1"}: {Exacts: []store.AffinityBinding{upstreamDetailBinding("m1", upA)}},
			{DownstreamKeyID: "d2", PromptCacheKey: "p2"}: {Exacts: []store.AffinityBinding{upstreamDetailBinding("m2", upA)}},
			{DownstreamKeyID: "d3", PromptCacheKey: "p3"}: {Exacts: []store.AffinityBinding{upstreamDetailBinding("m3", upB)}},
			{DownstreamKeyID: "d5", PromptCacheKey: "p5"}: {Exacts: []store.AffinityBinding{upstreamDetailBinding("m5", upA)}},
			// Only in flight, and bound: an in-flight record is a working-set member
			// of the upstream it targets, with no call of its own yet.
			{DownstreamKeyID: "d6", PromptCacheKey: "p6"}: {Exacts: []store.AffinityBinding{upstreamDetailBinding("m6", upA)}},
		},
		conversationUsage: []store.LiveUpstreamConversationUsage{upstreamDetailConversationUsage("d1", "p1", 4, lastAt)},
		modelUsage:        []store.LiveUpstreamModelUsage{upstreamDetailModelUsage("m1", 4, lastAt)},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	ctx := context.Background()
	active := ActivePayload{Records: []cores.ActiveRecord{{
		RequestID: "req-d6", InstanceID: "inst", Phase: "requesting", StartedAt: now,
		PromptCacheKey: new("p6"), DownstreamKeyID: new("d6"), ResolvedModel: new("m6"),
	}}}

	payload, err := h.buildUpstreamDetail(ctx, UpstreamDetailParams{UpstreamID: upA, Section: "conversations", Limit: 50}, active)
	if err != nil {
		t.Fatal(err)
	}
	out := payload.(UpstreamDetailPayload)
	if f.detailCallCount() != 1 {
		t.Fatalf("conversation page issued %d aggregate calls, want 1", f.detailCallCount())
	}
	if f.detailUpstreamID != upA {
		t.Fatalf("aggregate upstream = %q, want %q", f.detailUpstreamID, upA)
	}
	keys := make([]string, 0, len(out.Conversations))
	for _, row := range out.Conversations {
		keys = append(keys, row.Key)
	}
	// d3 is bound to B and d4 is bound to nothing, so neither is a member of A;
	// d6 targets A and is only in flight, so it is one.
	if strings.Join(keys, ",") != "ck:d1:p1,ck:d2:p2,ck:d5:p5,ck:d6:p6" {
		t.Fatalf("conversation membership = %v", keys)
	}
	// The batched aggregate is asked for exactly those members' affinity keys,
	// in the page's order, against the hub clock.
	wantKeys := []store.AffinityKey{
		{DownstreamKeyID: "d1", PromptCacheKey: "p1"},
		{DownstreamKeyID: "d2", PromptCacheKey: "p2"},
		{DownstreamKeyID: "d5", PromptCacheKey: "p5"},
		{DownstreamKeyID: "d6", PromptCacheKey: "p6"},
	}
	if !reflect.DeepEqual(f.detailKeys, wantKeys) {
		t.Fatalf("aggregate affinity keys = %+v, want %+v", f.detailKeys, wantKeys)
	}
	if !f.detailNow.Equal(now) {
		t.Fatalf("aggregate window = %s, want the hub clock %s", f.detailNow, now)
	}
	first := out.Conversations[0]
	if first.Requests != 4 || first.SuccessRequests != 4 || first.FailureRequests != 0 ||
		first.TotalTokens != 40 || first.CachedInputTokens != 4 ||
		first.CostUSD == nil || *first.CostUSD != 0.5 || first.LastAt == nil || !first.LastAt.Equal(lastAt) ||
		strings.Join(first.Models, ",") != "m1" {
		t.Fatalf("called row = %+v", first)
	}
	// A conversation bound to the upstream with no call keeps its row with
	// zeros instead of a fabricated or omitted answer.
	second := out.Conversations[1]
	if second.Requests != 0 || second.SuccessRequests != 0 || second.FailureRequests != 0 ||
		second.TotalTokens != 0 || second.CachedInputTokens != 0 || second.CostUSD != nil || second.LastAt != nil ||
		strings.Join(second.Models, ",") != "m2" ||
		second.DownstreamKeyID == nil || *second.DownstreamKeyID != "d2" ||
		second.PromptCacheKey == nil || *second.PromptCacheKey != "p2" {
		t.Fatalf("idle row = %+v", second)
	}
	if len(out.Metrics) != 4 || out.Metrics[0].Scope != "conversation" || out.Metrics[0].Key != "ck:d1:p1" ||
		out.Metrics[3].Scope != "conversation" || out.Metrics[3].Key != "ck:d6:p6" {
		t.Fatalf("conversation metrics = %+v", out.Metrics)
	}
	// All six figures of both windows, each carrying its own value: a dropped or
	// transposed metric cannot pass as another one's number.
	checkUpstreamDetailWindow(t, "called conversation m5", out.Metrics[0].M5, 120.5)
	checkUpstreamDetailWindow(t, "called conversation window", out.Metrics[0].Window, 130.5)
	// A member with no call to this upstream keeps all six figures of both windows
	// null, never zero: the idle conversation, the one that switched away, and the
	// one that is only in flight.
	for _, idle := range []UpstreamDetailMetric{out.Metrics[1], out.Metrics[2], out.Metrics[3]} {
		if idle.M5 != (UpstreamDetailMetricWindow{}) || idle.Window != (UpstreamDetailMetricWindow{}) {
			t.Fatalf("metric of uncalled member %s = %+v", idle.Key, idle)
		}
	}
	// The failed-over conversation keeps its A row, but the call that went to B
	// is not counted for A.
	if failedOver := out.Conversations[2]; failedOver.Key != "ck:d5:p5" || failedOver.Requests != 0 ||
		failedOver.TotalTokens != 0 || failedOver.CostUSD != nil || failedOver.LastAt != nil ||
		strings.Join(failedOver.Models, ",") != "m5" {
		t.Fatalf("failed-over row = %+v", failedOver)
	}
	// The in-flight-only member keeps its row with zeros, with the key parts the
	// page needs for the conversation detail URL, and with its model.
	if inFlight := out.Conversations[3]; inFlight.Key != "ck:d6:p6" || inFlight.Requests != 0 ||
		inFlight.TotalTokens != 0 || inFlight.CostUSD != nil || inFlight.LastAt != nil ||
		inFlight.DownstreamKeyID == nil || *inFlight.DownstreamKeyID != "d6" ||
		inFlight.PromptCacheKey == nil || *inFlight.PromptCacheKey != "p6" ||
		strings.Join(inFlight.Models, ",") != "m6" {
		t.Fatalf("in-flight row = %+v", inFlight)
	}

	// The models builder overwrites the same fake fields, so a sentinel proves the
	// second aggregate is asked for this page's upstream instead of whatever id
	// the conversation batch left behind: a wrong or empty id would zero every
	// model row while the page still rendered.
	convDayStart := f.detailDayStart
	f.detailUpstreamID, f.detailDayStart = "sentinel", time.Time{}
	payload, err = h.buildUpstreamDetail(ctx, UpstreamDetailParams{UpstreamID: upA, Section: "models", Limit: 50}, active)
	if err != nil {
		t.Fatal(err)
	}
	models := payload.(UpstreamDetailPayload)
	if f.detailCallCount() != 2 {
		t.Fatalf("model page issued %d aggregate calls in total, want 2", f.detailCallCount())
	}
	if f.detailUpstreamID != upA {
		t.Fatalf("model aggregate upstream = %q, want %q", f.detailUpstreamID, upA)
	}
	_ = convDayStart
	if len(models.Models) != 4 || models.Models[0].Model != "m1" || models.Models[1].Model != "m2" ||
		models.Models[2].Model != "m5" || models.Models[3].Model != "m6" {
		t.Fatalf("model membership = %+v", models.Models)
	}
	// The model aggregate is asked for exactly that page's models, in order.
	if wantModels := []string{"m1", "m2", "m5", "m6"}; !reflect.DeepEqual(f.detailModels, wantModels) {
		t.Fatalf("aggregate models = %+v, want %+v", f.detailModels, wantModels)
	}
	if !f.detailNow.Equal(now) {
		t.Fatalf("aggregate window = %s, want the hub clock %s", f.detailNow, now)
	}
	if models.Models[0].Requests != 4 || models.Models[0].CostUSD == nil || *models.Models[0].CostUSD != 0.5 {
		t.Fatalf("model row = %+v", models.Models[0])
	}
	if models.Models[1].Requests != 0 || models.Models[1].CostUSD != nil || models.Models[1].LastAt != nil {
		t.Fatalf("idle model row = %+v", models.Models[1])
	}
	if models.Models[2].Requests != 0 || models.Models[2].CostUSD != nil || models.Models[2].LastAt != nil {
		t.Fatalf("failed-over model row = %+v", models.Models[2])
	}
	if len(models.Metrics) != 4 || models.Metrics[0].Scope != "model" || models.Metrics[0].Key != "m1" {
		t.Fatalf("model metrics = %+v", models.Metrics)
	}
	checkUpstreamDetailWindow(t, "called model m5", models.Metrics[0].M5, 120.5)
	checkUpstreamDetailWindow(t, "called model window", models.Metrics[0].Window, 130.5)
	for _, idle := range models.Metrics[1:] {
		if idle.M5 != (UpstreamDetailMetricWindow{}) || idle.Window != (UpstreamDetailMetricWindow{}) {
			t.Fatalf("model metric of uncalled model %s = %+v", idle.Key, idle)
		}
	}
	// Every topic of one tick publishes the same captured_at, so the detail page,
	// the conversation list and the upstream cards share this tick's snapshot
	// rather than each rebuilding one.
	convPayload, err := h.buildConversations(ctx, ConversationsParams{Limit: 50, Sort: "last_invocation"}, active)
	if err != nil {
		t.Fatal(err)
	}
	conversations := convPayload.(ConversationsPayload)
	upPayload, err := h.buildUpstreams(ctx, UpstreamsParams{Window: "24h"}, active)
	if err != nil {
		t.Fatal(err)
	}
	upstreams := upPayload.(UpstreamsPayload)
	if conversations.CapturedAt.IsZero() || !conversations.CapturedAt.Equal(out.CapturedAt) ||
		!conversations.CapturedAt.Equal(models.CapturedAt) || !models.CapturedAt.Equal(upstreams.CapturedAt) {
		t.Fatalf("captured_at mismatch: conversations=%s detail=%s models=%s upstreams=%s",
			conversations.CapturedAt, out.CapturedAt, models.CapturedAt, upstreams.CapturedAt)
	}
	// The in-flight member counts for its upstream card like any other member.
	byID := map[string]UpstreamCard{}
	for _, c := range upstreams.Upstreams {
		byID[c.ID] = c
	}
	if c := byID[upA]; c.AffinityConversations == nil || *c.AffinityConversations != 4 ||
		strings.Join(c.AffinityModels, ",") != "m1,m2,m5,m6" {
		t.Fatalf("upstream A counters = %+v", c)
	}
	// ... and one tick builds the snapshot once. A frozen clock alone reaches
	// equal captured_at even with the per-tick memoization gone, while four
	// topics rebuilding the working set four times is exactly that defect.
	if got := f.affinityCallCount(); got != 1 {
		t.Fatalf("working-set snapshot builds = %d, want 1 for one tick", got)
	}
}

func TestUpstreamDetailNormalizesConversationPromptKeys(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	const upA = "0193f0c2-7b1a-7c3e-9f00-0000000000a1"
	lastAt := now.Add(-2 * time.Minute)
	f := &fakeQueries{
		events:    []store.LiveEvent{upstreamDetailEvent(now, "d1", "p1", "m1", upA, "exact", new(upA))},
		upstreams: []store.Upstream{{ID: upA, Name: "up-a"}},
		affinity: map[store.AffinityKey]store.AffinitySnapshotKey{
			{DownstreamKeyID: "d1", PromptCacheKey: "p1"}: {Exacts: []store.AffinityBinding{upstreamDetailBinding("m1", upA)}},
		},
		conversationUsage: []store.LiveUpstreamConversationUsage{upstreamDetailConversationUsage("d1", "  p1  ", 2, lastAt)},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, err := h.buildUpstreamDetail(context.Background(), UpstreamDetailParams{UpstreamID: upA, Section: "conversations", Limit: 50}, ActivePayload{})
	if err != nil {
		t.Fatal(err)
	}
	out := payload.(UpstreamDetailPayload)
	if len(out.Conversations) != 1 {
		t.Fatalf("conversations = %d, want 1 after normalization", len(out.Conversations))
	}
	row := out.Conversations[0]
	if row.Key != "ck:d1:p1" || row.PromptCacheKey == nil || *row.PromptCacheKey != "p1" {
		t.Fatalf("normalized conversation = %+v", row)
	}
	if row.Requests != 2 || row.LastAt == nil || !row.LastAt.Equal(lastAt) {
		t.Fatalf("normalized conversation counters = %+v", row)
	}
	if !reflect.DeepEqual(f.detailKeys, []store.AffinityKey{{DownstreamKeyID: "d1", PromptCacheKey: "p1"}}) {
		t.Fatalf("latency keys = %+v", f.detailKeys)
	}
	if len(out.Metrics) != 1 || out.Metrics[0].Scope != "conversation" || out.Metrics[0].Key != row.Key {
		t.Fatalf("normalized conversation metrics = %+v", out.Metrics)
	}
	checkUpstreamDetailWindow(t, "normalized m5", out.Metrics[0].M5, 120.5)
	checkUpstreamDetailWindow(t, "normalized window", out.Metrics[0].Window, 130.5)
}

func TestUpstreamDetailIncludesPromptOnlyConversation(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	const upA = "0193f0c2-7b1a-7c3e-9f00-0000000000a1"
	lastAt := now.Add(-2 * time.Minute)
	f := &fakeQueries{
		conversationUsage:      []store.LiveUpstreamConversationUsage{upstreamDetailConversationUsage("", "p-only", 2, lastAt)},
		conversationPageModels: map[string][]string{"ck::p-only": {"m1"}},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, err := h.buildUpstreamDetail(context.Background(), UpstreamDetailParams{UpstreamID: upA, Section: "conversations", Limit: 50}, ActivePayload{})
	if err != nil {
		t.Fatal(err)
	}
	out := payload.(UpstreamDetailPayload)
	if len(out.Conversations) != 1 {
		t.Fatalf("conversations = %d, want 1", len(out.Conversations))
	}
	row := out.Conversations[0]
	if row.Key != "ck::p-only" || row.DownstreamKeyID != nil || row.PromptCacheKey == nil || *row.PromptCacheKey != "p-only" {
		t.Fatalf("prompt-only conversation = %+v", row)
	}
	if row.Requests != 2 || strings.Join(row.Models, ",") != "m1" {
		t.Fatalf("prompt-only counters = %+v", row)
	}
	if len(f.detailKeys) != 1 || f.detailKeys[0].DownstreamKeyID != "" || f.detailKeys[0].PromptCacheKey != "p-only" {
		t.Fatalf("prompt-only latency keys = %+v", f.detailKeys)
	}
}

func TestUpstreamDetailMergesSnapshotAndWindowModels(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	const upA = "0193f0c2-7b1a-7c3e-9f00-0000000000a1"
	lastAt := now.Add(-2 * time.Minute)
	f := &fakeQueries{
		events:    []store.LiveEvent{upstreamDetailEvent(now, "d1", "p1", "m1", upA, "exact", new(upA))},
		upstreams: []store.Upstream{{ID: upA, Name: "up-a"}},
		affinity: map[store.AffinityKey]store.AffinitySnapshotKey{
			{DownstreamKeyID: "d1", PromptCacheKey: "p1"}: {Exacts: []store.AffinityBinding{upstreamDetailBinding("m1", upA)}},
		},
		conversationUsage:      []store.LiveUpstreamConversationUsage{upstreamDetailConversationUsage("d1", "p1", 2, lastAt)},
		conversationPageModels: map[string][]string{"ck:d1:p1": {"m2"}},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, err := h.buildUpstreamDetail(context.Background(), UpstreamDetailParams{UpstreamID: upA, Section: "conversations", Limit: 50}, ActivePayload{})
	if err != nil {
		t.Fatal(err)
	}
	out := payload.(UpstreamDetailPayload)
	if len(out.Conversations) != 1 {
		t.Fatalf("conversations = %d, want 1", len(out.Conversations))
	}
	if got := strings.Join(out.Conversations[0].Models, ","); got != "m1,m2" {
		t.Fatalf("merged models = %q, want m1,m2", got)
	}
}

// Both sections page independently with an opaque cursor over their stable
// order: the conversation display key and the model name.
func TestUpstreamDetailPaginationUsesPerSectionCursor(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	const (
		upA   = "0193f0c2-7b1a-7c3e-9f00-0000000000a1"
		total = 25
	)
	events := make([]store.LiveEvent, 0, total)
	affinity := map[store.AffinityKey]store.AffinitySnapshotKey{}
	want := make([]string, 0, total)
	for i := 0; i < total; i++ {
		downstream := "d" + string(rune('a'+i))
		model := "m" + string(rune('a'+i))
		events = append(events, upstreamDetailEvent(now, downstream, "p", model, upA, "exact", new(upA)))
		affinity[store.AffinityKey{DownstreamKeyID: downstream, PromptCacheKey: "p"}] = store.AffinitySnapshotKey{Exacts: []store.AffinityBinding{upstreamDetailBinding(model, upA)}}
		want = append(want, "ck:"+downstream+":p")
	}
	f := &fakeQueries{events: events, affinity: affinity, upstreams: []store.Upstream{{ID: upA, Name: "up-a"}}}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	ctx := context.Background()

	build := func(params string) UpstreamDetailPayload {
		payload, uerr := h.build(ctx, parseSpec("live.upstream-detail", json.RawMessage(params)), ActivePayload{})
		if uerr != nil {
			t.Fatalf("params %s: %+v", params, uerr)
		}
		var out UpstreamDetailPayload
		if err := json.Unmarshal(payload, &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	prefix := `{"upstream_id":"` + upA + `","section":"conversations","limit":20`
	page := build(prefix + `}`)
	if len(page.Conversations) != 20 || !page.HasMore || page.NextCursor == nil {
		t.Fatalf("first conversation page = %d rows has_more=%v cursor=%v", len(page.Conversations), page.HasMore, page.NextCursor)
	}
	if f.detailCallCount() != 1 {
		t.Fatalf("first conversation page issued %d aggregate calls, want 1", f.detailCallCount())
	}

	rest := build(prefix + `,"cursor":"` + *page.NextCursor + `"}`)
	if len(rest.Conversations) != 5 || rest.HasMore || rest.NextCursor != nil {
		t.Fatalf("last conversation page = %d rows has_more=%v cursor=%v", len(rest.Conversations), rest.HasMore, rest.NextCursor)
	}
	if f.detailCallCount() != 2 {
		t.Fatalf("second conversation page issued %d aggregate calls in total, want 2", f.detailCallCount())
	}
	got := make([]string, 0, total)
	for _, row := range page.Conversations {
		got = append(got, row.Key)
	}
	for _, row := range rest.Conversations {
		got = append(got, row.Key)
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("paged conversations = %v, want %v", got, want)
	}
	raw, _ := json.Marshal(rest)
	if !strings.Contains(string(raw), `"next_cursor":null`) {
		t.Fatalf("last page must carry a null cursor: %s", raw)
	}

	// The models section pages its own ordering with its own cursor.
	modelPrefix := `{"upstream_id":"` + upA + `","section":"models","limit":20`
	models := build(modelPrefix + `}`)
	if len(models.Models) != 20 || !models.HasMore || models.NextCursor == nil {
		t.Fatalf("first model page = %+v", models)
	}
	if models.Models[0].Model != "ma" || models.Models[19].Model != "mt" {
		t.Fatalf("model order = %s..%s", models.Models[0].Model, models.Models[19].Model)
	}
	tail := build(modelPrefix + `,"cursor":"` + *models.NextCursor + `"}`)
	if len(tail.Models) != 5 || tail.HasMore || tail.NextCursor != nil || tail.Models[4].Model != "my" {
		t.Fatalf("last model page = %+v", tail.Models)
	}

	// A section holding exactly one page's worth is the last page: has_more
	// reports a key beyond the page, not a full page, so a mutant deriving it
	// from len(page) == limit would strand a cursor here.
	const exact = 20
	exactEvents := make([]store.LiveEvent, 0, exact)
	exactAffinity := map[store.AffinityKey]store.AffinitySnapshotKey{}
	for i := range exact {
		downstream := "d" + string(rune('a'+i))
		model := "m" + string(rune('a'+i))
		exactEvents = append(exactEvents, upstreamDetailEvent(now, downstream, "p", model, upA, "exact", new(upA)))
		exactAffinity[store.AffinityKey{DownstreamKeyID: downstream, PromptCacheKey: "p"}] =
			store.AffinitySnapshotKey{Exacts: []store.AffinityBinding{upstreamDetailBinding(model, upA)}}
	}
	exactHub := NewHub(Options{Queries: &fakeQueries{
		events: exactEvents, affinity: exactAffinity, upstreams: []store.Upstream{{ID: upA, Name: "up-a"}},
	}, Now: func() time.Time { return now }})
	for _, section := range []string{"conversations", "models"} {
		page, uerr := exactHub.buildUpstreamDetail(ctx, UpstreamDetailParams{UpstreamID: upA, Section: section, Limit: exact}, ActivePayload{})
		if uerr != nil {
			t.Fatalf("%s page: %+v", section, uerr)
		}
		out := page.(UpstreamDetailPayload)
		rows := len(out.Conversations)
		if section == "models" {
			rows = len(out.Models)
		}
		if rows != exact || out.HasMore || out.NextCursor != nil {
			t.Fatalf("exactly full %s page = %d rows has_more=%v cursor=%v", section, rows, out.HasMore, out.NextCursor)
		}
	}
}

func TestUpstreamDetailInvalidParamsProduceInvalidFrame(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	h := NewHub(Options{Queries: &fakeQueries{}, Now: func() time.Time { return now }})
	valid := `"upstream_id":"0193f0c2-7b1a-7c3e-9f00-0000000000a1"`
	missingKeyCursor := base64.RawURLEncoding.EncodeToString([]byte(`{"s":"conversations"}`))
	cases := []struct{ name, params string }{
		{"missing upstream_id", `{"section":"conversations"}`},
		{"non-canonical upstream_id", `{"upstream_id":"0193F0C2-7B1A-7C3E-9F00-0000000000A1","section":"conversations"}`},
		{"unknown section", `{` + valid + `,"section":"records"}`},
		{"missing section", `{` + valid + `}`},
		{"limit outside the ladder", `{` + valid + `,"section":"conversations","limit":7}`},
		{"malformed cursor", `{` + valid + `,"section":"conversations","cursor":"%%%"}`},
		{"cursor without a key", `{` + valid + `,"section":"conversations","cursor":"` + missingKeyCursor + `"}`},
		{"cursor of another section", `{` + valid + `,"section":"models","cursor":"` + encodeUpstreamDetailCursor("conversations", "ck:d1:p1") + `"}`},
	}
	for _, c := range cases {
		payload, uerr := h.build(context.Background(), parseSpec("live.upstream-detail", json.RawMessage(c.params)), ActivePayload{})
		if uerr == nil || uerr.Code != "invalid_params" {
			t.Fatalf("%s: payload=%s err=%+v", c.name, payload, uerr)
		}
	}
	// An empty cursor is the first page, not a malformed one.
	s := parseSpec("live.upstream-detail", json.RawMessage(`{`+valid+`,"section":"conversations","cursor":""}`))
	if s.paramErr != nil {
		t.Fatalf("empty cursor rejected: %+v", s.paramErr)
	}
	if p, ok := s.value.(UpstreamDetailParams); !ok || p.Cursor != nil {
		t.Fatalf("empty cursor params = %#v", s.value)
	}
}

// The row totals cover the business day of the deployment timezone, and the
// two metric windows land in the payload unchanged.
func TestUpstreamDetailTodayUsesBusinessTimezone(t *testing.T) {
	now := time.Date(2026, 12, 7, 2, 0, 0, 0, time.UTC)
	const upA = "0193f0c2-7b1a-7c3e-9f00-0000000000a1"
	loc, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Skipf("timezone database unavailable: %v", err)
	}
	f := &fakeQueries{
		events:    []store.LiveEvent{upstreamDetailEvent(now, "d1", "p1", "m1", upA, "exact", new(upA))},
		upstreams: []store.Upstream{{ID: upA, Name: "up-a"}},
		affinity: map[store.AffinityKey]store.AffinitySnapshotKey{
			{DownstreamKeyID: "d1", PromptCacheKey: "p1"}: {Exacts: []store.AffinityBinding{upstreamDetailBinding("m1", upA)}},
		},
		conversationUsage: []store.LiveUpstreamConversationUsage{upstreamDetailConversationUsage("d1", "p1", 2, now.Add(-time.Minute))},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }, Zone: func(context.Context) (string, *time.Location, error) {
		return "Asia/Shanghai", loc, nil
	}})
	payload, err := h.buildUpstreamDetail(context.Background(), UpstreamDetailParams{UpstreamID: upA, Section: "conversations", Limit: 50}, ActivePayload{})
	if err != nil {
		t.Fatal(err)
	}
	out := payload.(UpstreamDetailPayload)
	if out.Window != "24h" || !f.detailNow.Equal(now) || !f.detailFrom.Equal(now.Add(-24*time.Hour)) || !f.detailTo.Equal(now) {
		t.Fatalf("detail window = %q, aggregate time = %s", out.Window, f.detailNow)
	}
	if len(out.Metrics) != 1 {
		t.Fatalf("metric windows = %+v", out.Metrics)
	}
	checkUpstreamDetailWindow(t, "m5", out.Metrics[0].M5, 120.5)
	checkUpstreamDetailWindow(t, "window", out.Metrics[0].Window, 130.5)
	if out.Conversations[0].Requests != 2 || out.CapturedAt.IsZero() {
		t.Fatalf("row = %+v captured_at=%s", out.Conversations[0], out.CapturedAt)
	}
}

// A page whose metric batch cannot fit the frame budget drops entries from the
// end and counts them; the same page fits when the budget is the default.
func TestUpstreamDetailTruncatesMetricsAtFrameBudget(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	const (
		upA           = "0193f0c2-7b1a-7c3e-9f00-0000000000a1"
		conversations = 40
	)
	events := make([]store.LiveEvent, 0, conversations)
	affinity := map[store.AffinityKey]store.AffinitySnapshotKey{}
	usage := make([]store.LiveUpstreamConversationUsage, 0, conversations)
	for i := 0; i < conversations; i++ {
		downstream := "d" + string(rune('a'+i))
		events = append(events, upstreamDetailEvent(now, downstream, "p", "m", upA, "exact", new(upA)))
		affinity[store.AffinityKey{DownstreamKeyID: downstream, PromptCacheKey: "p"}] = store.AffinitySnapshotKey{Exacts: []store.AffinityBinding{upstreamDetailBinding("m", upA)}}
		usage = append(usage, upstreamDetailConversationUsage(downstream, "p", 5, now.Add(-time.Minute)))
	}
	total := conversations
	ctx := context.Background()
	params := UpstreamDetailParams{UpstreamID: upA, Section: "conversations", Limit: 50}
	build := func(max int, usage []store.LiveUpstreamConversationUsage) UpstreamDetailPayload {
		f := &fakeQueries{events: events, affinity: affinity, upstreams: []store.Upstream{{ID: upA, Name: "up-a"}}, conversationUsage: usage}
		payload, err := NewHub(Options{Queries: f, Now: func() time.Time { return now }, MaxFrameBytes: max}).
			buildUpstreamDetail(ctx, params, ActivePayload{})
		if err != nil {
			t.Fatal(err)
		}
		return payload.(UpstreamDetailPayload)
	}

	// The default budget is roomy enough for rows and metrics alike.
	full := build(0, usage)
	if full.Truncated != 0 || len(full.Metrics) != total {
		t.Fatalf("default budget truncated %d of %d", full.Truncated, total)
	}
	roomy, err := json.Marshal(full)
	if err != nil {
		t.Fatal(err)
	}
	// A page without usage rows measures the row-only frame; half of the
	// difference is the point where the tight budget must cut the batch.
	rowOnly, err := json.Marshal(build(0, nil))
	if err != nil {
		t.Fatal(err)
	}
	budget := len(rowOnly) + (len(roomy)-len(rowOnly))/2
	if budget <= len(rowOnly) {
		t.Fatalf("row frame %d, full frame %d: no room to truncate", len(rowOnly), len(roomy))
	}

	out := build(upstreamDetailFrameHeadroom+budget, usage)
	if out.Truncated <= 0 || out.Truncated >= total {
		t.Fatalf("tight budget truncated %d of %d", out.Truncated, total)
	}
	if len(out.Metrics) != total-out.Truncated {
		t.Fatalf("kept %d metrics after truncating %d of %d", len(out.Metrics), out.Truncated, total)
	}
	// Only the batch's end may be dropped: the kept metrics must still be the
	// leading rows of the page, in order, because a client maps a metric to its
	// row by scope+key.
	wantKeys := make([]string, 0, len(full.Metrics))
	for _, m := range full.Metrics {
		wantKeys = append(wantKeys, m.Key)
	}
	keptKeys := make([]string, 0, len(out.Metrics))
	for _, m := range out.Metrics {
		keptKeys = append(keptKeys, m.Key)
	}
	if strings.Join(keptKeys, ",") != strings.Join(wantKeys[:len(keptKeys)], ",") {
		t.Fatalf("kept metrics = %v, want the page prefix %v", keptKeys, wantKeys[:len(keptKeys)])
	}
	raw, err := json.Marshal(out)
	if err != nil {
		t.Fatal(err)
	}
	if len(raw) > budget {
		t.Fatalf("frame = %d bytes, budget = %d", len(raw), budget)
	}
	// Rows are never dropped: only the metric batch shrinks.
	if len(out.Conversations) != conversations {
		t.Fatalf("rows = %d, want %d", len(out.Conversations), conversations)
	}
}

// An upstream id outside the catalogue is not a topic error. No conversation
// targets it: an empty section that never queries the aggregates. One that a
// live bucket still targets is not empty: its rows stay, with the archived id
// and no resolvable name.
func TestUpstreamDetailUnknownUpstreamIsEmptySection(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	const (
		upA    = "0193f0c2-7b1a-7c3e-9f00-0000000000a1"
		upGone = "0193f0c2-7b1a-7c3e-9f00-0000000000ff"
		upNone = "0193f0c2-7b1a-7c3e-9f00-0000000000fe"
	)
	f := &fakeQueries{
		events: []store.LiveEvent{
			upstreamDetailEvent(now, "d1", "p1", "m1", upA, "exact", new(upA)),
			// The bucket names an upstream the catalogue no longer holds, so the
			// working set still targets it.
			upstreamDetailEvent(now, "d2", "p2", "m2", upGone, "exact", new(upGone)),
		},
		upstreams: []store.Upstream{{ID: upA, Name: "up-a"}},
		affinity: map[store.AffinityKey]store.AffinitySnapshotKey{
			{DownstreamKeyID: "d1", PromptCacheKey: "p1"}: {Exacts: []store.AffinityBinding{upstreamDetailBinding("m1", upA)}},
			{DownstreamKeyID: "d2", PromptCacheKey: "p2"}: {Exacts: []store.AffinityBinding{upstreamDetailBinding("m2", upGone)}},
		},
	}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	ctx := context.Background()

	// An id no conversation targets is an empty section: nothing is bound to it,
	// so no aggregate is read either.
	payload, err := h.buildUpstreamDetail(ctx, UpstreamDetailParams{UpstreamID: upNone, Section: "conversations", Limit: 50}, ActivePayload{})
	if err != nil {
		t.Fatal(err)
	}
	empty := payload.(UpstreamDetailPayload)
	if len(empty.Conversations) != 0 || empty.HasMore || empty.NextCursor != nil || len(empty.Metrics) != 0 {
		t.Fatalf("empty section = %+v", empty)
	}
	if f.detailCallCount() != 1 {
		t.Fatalf("empty section issued %d aggregate calls, want 1", f.detailCallCount())
	}
	raw, err := json.Marshal(empty)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"next_cursor":null`) || !strings.Contains(string(raw), `"has_more":false`) {
		t.Fatalf("empty section frame = %s", raw)
	}

	// An upstream that left the catalogue but still carries live bindings is the
	// other case: the working set decides membership, so its conversation rows
	// stay and keep the id they were bound to, while the catalogue has no name.
	payload, err = h.buildUpstreamDetail(ctx, UpstreamDetailParams{UpstreamID: upGone, Section: "conversations", Limit: 50}, ActivePayload{})
	if err != nil {
		t.Fatal(err)
	}
	removed := payload.(UpstreamDetailPayload)
	if removed.UpstreamID != upGone || len(removed.Conversations) != 1 || removed.Conversations[0].Key != "ck:d2:p2" ||
		len(removed.Metrics) != 1 || removed.Metrics[0].Key != "ck:d2:p2" {
		t.Fatalf("removed upstream section = %+v", removed)
	}
	if f.detailUpstreamID != upGone || f.detailCallCount() != 2 {
		t.Fatalf("removed upstream aggregate = %q after %d calls", f.detailUpstreamID, f.detailCallCount())
	}
	row := removed.Conversations[0]
	if row.DownstreamKeyID == nil || *row.DownstreamKeyID != "d2" || row.PromptCacheKey == nil || *row.PromptCacheKey != "p2" ||
		strings.Join(row.Models, ",") != "m2" || row.Requests != 0 || row.CostUSD != nil {
		t.Fatalf("removed upstream row = %+v", row)
	}
	payload, err = h.buildUpstreamDetail(ctx, UpstreamDetailParams{UpstreamID: upGone, Section: "models", Limit: 50}, ActivePayload{})
	if err != nil {
		t.Fatal(err)
	}
	removedModels := payload.(UpstreamDetailPayload)
	if len(removedModels.Models) != 1 || removedModels.Models[0].Model != "m2" || removedModels.Models[0].Requests != 0 {
		t.Fatalf("removed upstream models = %+v", removedModels.Models)
	}
	// The card keeps the removed id so the target stays visible, and reports no
	// name because the catalogue cannot resolve one.
	convPayload, err := h.buildConversations(ctx, ConversationsParams{Limit: 50, Sort: "last_invocation"}, ActivePayload{})
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, c := range convPayload.(ConversationsPayload).Conversations {
		if c.Key != "ck:d2:p2" {
			continue
		}
		found = true
		if len(c.Affinity) != 1 || c.Affinity[0].EffectiveUpstreamID == nil || *c.Affinity[0].EffectiveUpstreamID != upGone ||
			c.Affinity[0].EffectiveUpstreamName != nil || c.Affinity[0].Source != "exact" {
			t.Fatalf("removed upstream card = %+v", c.Affinity)
		}
	}
	if !found {
		t.Fatal("conversation ck:d2:p2 missing from the card list")
	}
}

// A snapshot that cannot be built makes the membership unknown, so the topic
// answers unavailable instead of an empty list that would read as "none".
func TestUpstreamDetailSnapshotUnavailableIsUnknown(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	f := &fakeQueries{affinityErr: context.DeadlineExceeded}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return now }})
	payload, uerr := h.build(context.Background(), parseSpec("live.upstream-detail", json.RawMessage(
		`{"upstream_id":"0193f0c2-7b1a-7c3e-9f00-0000000000a1","section":"conversations"}`)), ActivePayload{})
	if uerr == nil || uerr.Code != "unavailable" {
		t.Fatalf("payload=%s err=%+v", payload, uerr)
	}
}
