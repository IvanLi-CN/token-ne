package store

import (
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/google/uuid"
)

func TestRollupUsageKeepsReasoningEffortAndExcludesImportedRowsIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)

	hour := time.Now().UTC().Truncate(time.Hour).Add(-time.Duration(744+uuid.New().ID()%10000) * time.Hour)
	if _, err := s.Pool.Exec(ctx, `delete from usage_rollup_hourly where bucket_start = $1`, hour); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `delete from usage_rollup_dirty_hours where bucket_start = $1`, hour); err != nil {
		t.Fatal(err)
	}
	high := "high"
	low := "low"
	model := "rollup-" + suffix
	makeEvent := func(effort *string) usage.Event {
		event := testEvent(instance, version, model, nil, 100, 20, 10)
		event.OccurredAt = hour.Add(5 * time.Minute)
		event.ReasoningEffort = effort
		event.Stream = ptr(true)
		event.Duration = ptr(400)
		event.TTFT = ptr(100)
		return event
	}
	for _, event := range []usage.Event{makeEvent(&high), makeEvent(&high), makeEvent(&low)} {
		ingestOne(t, ctx, s, instance, event)
	}
	imported := "imported-" + suffix
	if _, err := s.Pool.Exec(ctx, `
insert into usage_events(event_id,request_id,occurred_at,core_version,core_instance,endpoint,requested_model,stream,outcome,source,request_count,total_tokens,cost_usd,attempt_count,duration_ms,ttft_ms,reasoning_effort)
values($1,$2,$3,$4,$5,'/v1/chat/completions',$6,false,'success',$7,5,1000,0.05,0,500,50,$8)`,
		uuid.NewString(), "rollup-imported-"+suffix, hour.Add(10*time.Minute), version, instance, model, imported, high); err != nil {
		t.Fatal(err)
	}

	var dirty int
	if err := s.Pool.QueryRow(ctx, `select count(*) from usage_rollup_dirty_hours where bucket_start = $1`, hour).Scan(&dirty); err != nil {
		t.Fatal(err)
	}
	if dirty != 1 {
		t.Fatalf("dirty hours = %d, want 1", dirty)
	}
	rows, err := s.RollupUsage(ctx, hour, hour.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Pool.QueryRow(ctx, `select count(*) from usage_rollup_dirty_hours where bucket_start = $1`, hour).Scan(&dirty); err != nil {
		t.Fatal(err)
	}
	if dirty != 0 {
		t.Fatalf("dirty hours after rollup = %d, want 0", dirty)
	}
	if rows != 2 {
		t.Fatalf("rollup rows = %d, want 2", rows)
	}

	var highRequests, lowRequests, importedSeen int64
	if err := s.Pool.QueryRow(ctx, `
select coalesce(sum(requests) filter (where reasoning_effort = 'high'),0),
       coalesce(sum(requests) filter (where reasoning_effort = 'low'),0),
       count(*) filter (where source <> 'gateway')
from usage_rollup_hourly
where bucket_start = $1 and requested_model = $2`, hour, model).Scan(&highRequests, &lowRequests, &importedSeen); err != nil {
		t.Fatal(err)
	}
	if highRequests != 2 || lowRequests != 1 || importedSeen != 0 {
		t.Fatalf("rollup high=%d low=%d imported=%d", highRequests, lowRequests, importedSeen)
	}

	late := makeEvent(&high)
	late.OccurredAt = hour.Add(30 * time.Minute)
	ingestOne(t, ctx, s, instance, late)
	if rows, err := s.RollupUsage(ctx, hour, hour.Add(time.Hour)); err != nil || rows != 2 {
		t.Fatalf("late-event rollup rows=%d err=%v", rows, err)
	}
	if err := s.Pool.QueryRow(ctx, `select coalesce(sum(requests) filter (where reasoning_effort='high'),0), coalesce(sum(requests) filter (where reasoning_effort='low'),0) from usage_rollup_hourly where bucket_start=$1 and requested_model=$2`, hour, model).Scan(&highRequests, &lowRequests); err != nil {
		t.Fatal(err)
	}
	if highRequests != 3 || lowRequests != 1 {
		t.Fatalf("late-event rollup high=%d low=%d", highRequests, lowRequests)
	}
	if err := s.SetRollupResume(ctx, hour); err != nil {
		t.Fatal(err)
	}
	progress, err := s.RollupProgress(ctx)
	if err != nil || progress.ResumeFrom == nil || !progress.ResumeFrom.Equal(hour) {
		t.Fatalf("rollup progress = %+v err=%v", progress, err)
	}
	if err := s.ClearRollupResume(ctx, hour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	progress, err = s.RollupProgress(ctx)
	if err != nil || progress.ResumeFrom != nil || progress.CoveredThrough == nil || !progress.CoveredThrough.Equal(hour.Add(time.Hour)) {
		t.Fatalf("cleared rollup progress = %+v err=%v", progress, err)
	}

	groups, err := s.UsageRollupBreakdown(ctx, UsageRange{From: hour, To: hour.Add(time.Hour)}, "reasoning_effort", 10)
	if err != nil {
		t.Fatal(err)
	}
	byEffort := map[string]int64{}
	for _, group := range groups {
		byEffort[group.Key] = group.Requests
	}
	if byEffort["high"] != 3 || byEffort["low"] != 1 {
		t.Fatalf("rollup effort groups = %+v", byEffort)
	}

	gateway := "gateway"
	groups, err = s.UsageRollupBreakdown(ctx, UsageRange{From: hour, To: hour.Add(time.Hour), Source: &gateway}, "reasoning_effort", 10)
	if err != nil || len(groups) != 2 {
		t.Fatalf("gateway-filtered rollup groups=%d err=%v", len(groups), err)
	}
	groups, err = s.UsageRollupBreakdown(ctx, UsageRange{From: hour, To: hour.Add(time.Hour), Source: &imported}, "reasoning_effort", 10)
	if err != nil || len(groups) != 0 {
		t.Fatalf("imported-filtered rollup groups=%d err=%v", len(groups), err)
	}

	overview, err := s.UsageOverviewRollup(ctx, UsageRange{From: hour, To: hour.Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}
	if overview.Requests != 9 || overview.CostKnownRequests != 5 || overview.LatencySamples != 5 || overview.P95Latency == nil || *overview.P95Latency != 512 {
		t.Fatalf("rollup overview = %+v", overview)
	}
	models, err := s.UsageBreakdownRollup(ctx, UsageRange{From: hour, To: hour.Add(time.Hour)}, "model")
	if err != nil || len(models) != 1 || models[0].Key != model || models[0].Requests != 9 {
		t.Fatalf("rollup model breakdown = %+v err=%v", models, err)
	}
	gatewayOverview, err := s.UsageOverviewRollup(ctx, UsageRange{From: hour, To: hour.Add(time.Hour), Source: &gateway})
	if err != nil || gatewayOverview.Requests != 4 {
		t.Fatalf("gateway rollup overview = %+v err=%v", gatewayOverview, err)
	}
	importedOverview, err := s.UsageOverviewRollup(ctx, UsageRange{From: hour, To: hour.Add(time.Hour), Source: &imported})
	if err != nil || importedOverview.Requests != 5 {
		t.Fatalf("imported rollup overview = %+v err=%v", importedOverview, err)
	}
	series, err := s.UsageTimeseriesRollup(ctx, UsageRange{From: hour, To: hour.Add(2 * time.Hour)}, "1h")
	if err != nil || len(series) != 1 || series[0].Requests != 9 {
		t.Fatalf("rollup series = %+v err=%v", series, err)
	}
	days, err := s.UsageTimeseriesRollup(ctx, UsageRange{From: hour, To: hour.Add(2 * time.Hour), Timezone: "UTC"}, "1d")
	if err != nil || len(days) != 1 || days[0].Requests != 9 {
		t.Fatalf("rollup day series = %+v err=%v", days, err)
	}
	s.UsageRollupRetentionDays = 1
	pruned, err := s.PruneUsageRollups(ctx, time.Now().UTC(), 10)
	if err != nil || pruned < 2 {
		t.Fatalf("pruned rollups = %d err=%v", pruned, err)
	}
}
