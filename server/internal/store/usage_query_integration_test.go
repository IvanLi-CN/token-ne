package store

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestUsageOverviewUsesRollupCountsAndImportedLatencyIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)
	cleanPriceState(t, ctx, s, []string{}, nil, instance, version)

	now := time.Now().UTC().Add(2 * time.Hour)
	gateway := testEvent(instance, version, "usage-overview-"+suffix, nil, 100, 0, 100)
	gateway.OccurredAt = now.Add(-time.Minute)
	gateway.Duration = intPtr(100)
	gateway.TTFT = intPtr(10)
	ingestOne(t, ctx, s, instance, gateway)

	imported := "imported-" + suffix
	if _, err := s.Pool.Exec(ctx, `
insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,endpoint,requested_model,stream,outcome,source,request_count,total_tokens,cost_usd,attempt_count,duration_ms,ttft_ms)
values($1,$2,$3,$4,$5,'/v1/chat/completions',$6,false,'success',$7,5,1000,0.01,0,null,null)`,
		uuid.NewString(), "rollup:"+suffix, now.Add(-30*time.Second), version, instance, "usage-overview-"+suffix, imported); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `
insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,endpoint,requested_model,stream,outcome,source,request_count,total_tokens,cost_usd,attempt_count,duration_ms,ttft_ms)
values($1,$2,$3,$4,$5,'/v1/chat/completions',$6,false,'success',$7,1,1000,0.01,0,500,50)`,
		uuid.NewString(), "imported-"+suffix, now.Add(-20*time.Second), version, instance, "usage-overview-"+suffix, imported); err != nil {
		t.Fatal(err)
	}

	overview, err := s.UsageOverview(ctx, UsageRange{From: now.Add(-2 * time.Minute), To: now.Add(time.Minute)})
	if err != nil {
		t.Fatal(err)
	}
	if overview.Requests != 7 || overview.LatencySamples != 2 || overview.P95Latency == nil || *overview.P95Latency != 500 {
		t.Fatalf("overview = %+v", overview)
	}
	if overview.TTFTSamples != 2 || overview.AvgTTFT == nil || *overview.AvgTTFT != 30 {
		t.Fatalf("ttft overview = %+v", overview)
	}
	if overview.AvgAttempts == nil || *overview.AvgAttempts != 1 {
		t.Fatalf("attempt average = %v", overview.AvgAttempts)
	}

	sources, err := s.UsageSources(ctx)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]int64{}
	for _, source := range sources {
		got[source.Source] = source.Requests
	}
	if got[imported] != 6 {
		t.Fatalf("sources = %+v", got)
	}

	groups, err := s.UsageBreakdown(ctx, UsageRange{From: now.Add(-2 * time.Minute), To: now.Add(time.Minute)}, "source")
	if err != nil {
		t.Fatal(err)
	}
	if len(groups) != 2 || groups[0].Key != imported || groups[0].Requests != 6 {
		t.Fatalf("groups = %+v", groups)
	}
}

func intPtr(v int) *int { return &v }
