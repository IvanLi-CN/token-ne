package store

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
)

// TestLiveUpstreamConversationsLatencyIntegration pins the nearest-rank rule:
// a pair of samples (640, 3837) must read p95 = 3837, not the interpolated
// 3677.15. The columns also carry an explicit `::float8` cast so the aggregate
// type is pinned rather than inferred from the int column.
func TestLiveUpstreamConversationsLatencyIntegration(t *testing.T) {
	s, keyID, modelID, upstream := affinityIntegrationStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	suffix := uuid.NewString()[:8]
	prompt := "latency-" + suffix
	model := modelID
	now := time.Now().UTC().Truncate(time.Microsecond)
	dayStart := now.Add(-24 * time.Hour)
	ids := make([]string, 0, 2)
	for _, sample := range []struct {
		ttft, ttfb, duration int
	}{{640, 700, 1000}, {3837, 4000, 5000}} {
		id := uuid.NewString()
		ids = append(ids, id)
		if _, err := s.Pool.Exec(ctx, `insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,downstream_key_id,upstream_id,endpoint,requested_model,resolved_model,prompt_cache_key,stream,outcome,ttft_ms,attempt_ttfb_ms,duration_ms)
	values($1::uuid,$2,$3,'test','test',$4::uuid,$5::uuid,'/v1/chat/completions',$6,$6,$7,false,'success',$8,$9,$10)`,
			id, "latency-"+suffix+"-"+id[:8], now.Add(-time.Minute), keyID, upstream, model, prompt,
			sample.ttft, sample.ttfb, sample.duration); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from usage_events where event_id=any($1::uuid[])`, ids)
	})

	rows, err := s.LiveUpstreamConversations(ctx, upstream, []AffinityKey{{DownstreamKeyID: keyID, PromptCacheKey: prompt}}, now, dayStart)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	row := rows[0]
	if row.M5.TTFTP95MS == nil || *row.M5.TTFTP95MS != 3837 {
		t.Fatalf("ttft p95 = %v, want 3837 (nearest rank)", row.M5.TTFTP95MS)
	}
	if row.M5.TTFBAvgMS == nil || *row.M5.TTFBAvgMS != 2350 {
		t.Fatalf("ttfb avg = %v, want 2350", row.M5.TTFBAvgMS)
	}
	if row.M5.DurationP95MS == nil || *row.M5.DurationP95MS != 5000 {
		t.Fatalf("duration p95 = %v, want 5000", row.M5.DurationP95MS)
	}
}

// TestLiveUpstreamUsageIntegration pins the live upstream card aggregate and
// recent-call query against the real schema: it covers the shared columns'
// $2/$3 placeholders, the business-day and five-minute windows, per-upstream
// recent ordering and the per-upstream limit.
func TestLiveUpstreamUsageIntegration(t *testing.T) {
	s, keyID, modelID, upstream := affinityIntegrationStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	suffix := uuid.NewString()[:8]
	now := time.Now().UTC().Truncate(time.Microsecond)
	dayStart := now.Add(-24 * time.Hour)
	type seed struct {
		at      time.Time
		outcome string
		success int
		failure int
		total   int64
		input   int64
		cached  int64
		output  int64
		cost    float64
		ttft    int
		ttfb    int
		dur     int
	}
	seeds := []seed{
		{now.Add(-30 * time.Second), "success", 1, 0, 300, 200, 100, 100, 0.02, 120, 150, 900},
		{now.Add(-2 * time.Minute), "upstream_error", 0, 1, 0, 0, 0, 0, 0.01, 400, 500, 1500},
		{now.Add(-6 * time.Minute), "success", 1, 0, 500, 300, 150, 200, 0.05, 200, 250, 1100},
		{now.Add(-2 * time.Hour), "success", 1, 0, 1000, 500, 200, 500, 0.10, 300, 350, 1200},
		// Outside the business day: must not enter the day totals or M5.
		{dayStart.Add(-time.Hour), "success", 1, 0, 9999, 9999, 0, 0, 1, 100, 100, 100},
	}
	ids := make([]string, 0, len(seeds))
	for i, sample := range seeds {
		id := uuid.NewString()
		ids = append(ids, id)
		if _, err := s.Pool.Exec(ctx, `insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,downstream_key_id,upstream_id,endpoint,requested_model,resolved_model,prompt_cache_key,stream,outcome,request_count,success_count,failure_count,input_tokens,cached_input_tokens,output_tokens,total_tokens,cost_usd,ttft_ms,attempt_ttfb_ms,duration_ms)
values($1::uuid,$2,$3,'test','test',$4::uuid,$5::uuid,'/v1/chat/completions',$6,$6,$7,false,$8,1,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
			id, fmt.Sprintf("live-usage-%s-%d", suffix, i), sample.at, keyID, upstream, modelID,
			"cache-"+suffix, sample.outcome, sample.success, sample.failure, sample.input,
			sample.cached, sample.output, sample.total, sample.cost, sample.ttft, sample.ttfb, sample.dur); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from usage_events where event_id=any($1::uuid[])`, ids)
	})

	usageWindow, err := s.LiveUpstreamUsageWindow(ctx, dayStart, now, now)
	if err != nil {
		t.Fatal(err)
	}
	usage, ok := usageWindow[upstream]
	if !ok {
		t.Fatalf("no usage row for upstream %s", upstream)
	}
	if usage.Requests != 4 || usage.SuccessRequests != 3 || usage.FailureRequests != 1 ||
		usage.TotalTokens != 1800 || usage.InputTokens != 1000 || usage.CachedInputTokens != 450 ||
		usage.OutputTokens != 800 {
		t.Fatalf("usage = %+v", usage)
	}
	if usage.CostUSD == nil || *usage.CostUSD != 0.18 || usage.FailureCostUSD == nil || *usage.FailureCostUSD != 0.01 {
		t.Fatalf("usage costs = %+v", usage)
	}
	m5, err := s.LiveUpstreamLatency5m(ctx, now)
	if err != nil {
		t.Fatal(err)
	}
	m5Row, ok := m5[upstream]
	if !ok || m5Row.Requests != 2 || m5Row.TotalTokens != 300 || m5Row.CostUSD == nil || *m5Row.CostUSD != 0.03 ||
		m5Row.TTFTAvgMS == nil || *m5Row.TTFTAvgMS != 260 || m5Row.TTFBAvgMS == nil || *m5Row.TTFBAvgMS != 325 {
		t.Fatalf("m5 usage = %+v", m5Row)
	}

	recent, err := s.LiveUpstreamRecent(ctx, now.Add(-5*time.Minute), now, 2)
	if err != nil {
		t.Fatal(err)
	}
	got := []string{}
	for _, event := range recent {
		if event.UpstreamID != nil && *event.UpstreamID == upstream {
			got = append(got, event.EventID)
		}
	}
	if len(got) != 2 || got[0] != ids[0] || got[1] != ids[1] {
		t.Fatalf("recent event ids = %v, want [%s %s]", got, ids[0], ids[1])
	}
	limited, err := s.LiveUpstreamRecent(ctx, now.Add(-5*time.Minute), now, 1)
	if err != nil {
		t.Fatal(err)
	}
	got = got[:0]
	for _, event := range limited {
		if event.UpstreamID != nil && *event.UpstreamID == upstream {
			got = append(got, event.EventID)
		}
	}
	if len(got) != 1 || got[0] != ids[0] {
		t.Fatalf("limited recent event ids = %v, want [%s]", got, ids[0])
	}
}

// Imported history is permanent and can be older than the gateway retention
// window; LiveUpstreamRecent must not clamp the selected window to RawCutoff.
func TestLiveUpstreamRecentIncludesImportedHistoryIntegration(t *testing.T) {
	s, _, _, upstream := affinityIntegrationStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	s.UsageRetentionDays = 1
	now := time.Now().UTC().Truncate(time.Microsecond)
	old := now.Add(-48 * time.Hour)
	id := uuid.NewString()
	if _, err := s.Pool.Exec(ctx, `insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,upstream_id,endpoint,requested_model,resolved_model,prompt_cache_key,stream,source,outcome,request_count,success_count,failure_count,total_tokens)
values($1::uuid,$2,$3,'test','test',$4::uuid,'/v1/chat/completions','m','m','imported-history',false,'imported','success',1,1,0,10)`,
		id, "imported-"+uuid.NewString()[:8], old, upstream); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from usage_events where event_id=$1::uuid`, id)
	})
	recent, err := s.LiveUpstreamRecent(ctx, old.Add(-time.Hour), old.Add(time.Hour), 4)
	if err != nil {
		t.Fatal(err)
	}
	for _, event := range recent {
		if event.EventID == id {
			return
		}
	}
	t.Fatalf("imported event %s missing from recent rows %+v", id, recent)
}

// A prompt-only conversation (null downstream_key_id) is a valid AffinityKey
// with an empty downstream string; the latency query must bind it as NULL and
// return its histogram instead of failing the uuid[] cast.
func TestLiveUpstreamConversationLatencyPromptOnlyIntegration(t *testing.T) {
	s, _, modelID, upstream := affinityIntegrationStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	now := time.Now().UTC().Truncate(time.Microsecond)
	prompt := "prompt-only-" + uuid.NewString()[:8]
	id := uuid.NewString()
	if _, err := s.Pool.Exec(ctx, `insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,downstream_key_id,upstream_id,endpoint,requested_model,resolved_model,prompt_cache_key,stream,outcome,ttft_ms,attempt_ttfb_ms,duration_ms)
values($1::uuid,$2,$3,'test','test',null,$4::uuid,'/v1/chat/completions',$5,$5,$6,false,'success',320,410,900)`,
		id, "prompt-only-"+uuid.NewString()[:8], now.Add(-time.Minute), upstream, modelID, prompt); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from usage_events where event_id=$1::uuid`, id)
	})
	key := AffinityKey{DownstreamKeyID: "", PromptCacheKey: prompt}
	got, err := s.LiveUpstreamConversationLatency(ctx, upstream, []AffinityKey{key}, now.Add(-5*time.Minute), now, now)
	if err != nil {
		t.Fatal(err)
	}
	pair, ok := got[key]
	if !ok || pair.M5.TTFTAvgMS == nil || *pair.M5.TTFTAvgMS != 320 {
		t.Fatalf("prompt-only latency = %+v (ok=%v)", pair, ok)
	}
}
