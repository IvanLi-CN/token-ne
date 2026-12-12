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
	// usage_rollup_progress is one global row and ClearRollupResume only moves
	// covered_through forward. A shared test database carries the watermark of
	// every earlier run, so the single row is reset here or this test fails on
	// its second run against the same database.
	if _, err := s.Pool.Exec(ctx, `update usage_rollup_progress set resume_from = null, covered_through = null, updated_at = now() where id`); err != nil {
		t.Fatal(err)
	}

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
	// Four gateway events at one attempt each come from the rollup buckets. The
	// imported row stands for five requests with attempt_count 0 and must not
	// dilute the average, matching the raw path's gateway-only filter; the
	// join still has to read the rollup side instead of leaving it null.
	if overview.AvgAttempts == nil || *overview.AvgAttempts != 1 {
		t.Fatalf("rollup avg attempts = %v", overview.AvgAttempts)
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
	// The two-hour window can straddle a UTC day boundary, and day buckets are
	// filled across the whole window, so the request total is the assertion.
	var dayRequests int64
	for _, day := range days {
		dayRequests += day.Requests
	}
	if err != nil || dayRequests != 9 {
		t.Fatalf("rollup day series = %+v err=%v", days, err)
	}
	s.UsageRollupRetentionDays = 1
	pruned, err := s.PruneUsageRollups(ctx, time.Now().UTC(), 10)
	if err != nil || pruned < 2 {
		t.Fatalf("pruned rollups = %d err=%v", pruned, err)
	}
}

// TestUsageOverviewRollupSplitsRawAndRollupAtReferenceTimeIntegration pins the
// cutoff to an explicit reference instant that is deliberately not hour
// aligned. The API passes a bare time.Now(), so the rollup cutoff lands inside
// an hour; the raw branch and the rollup branch must still count every request
// exactly once across that boundary.
func TestUsageOverviewRollupSplitsRawAndRollupAtReferenceTimeIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)
	model := "rollup-split-" + suffix

	// The reference instant is the wall clock, matching what the API resolves,
	// and keeps its minutes so the 30-day cutoff falls inside an hour.
	reference := time.Now().UTC().Truncate(time.Hour).Add(37 * time.Minute)
	oldHour := reference.Add(-60 * 24 * time.Hour).Truncate(time.Hour)
	recentHour := reference.Add(-time.Hour).Truncate(time.Hour)
	// The cutoff hour is the hour that contains reference-30d. It ends at or
	// below the aligned cutoff, so the rollup owns it wholly; a minute-accurate
	// cutoff would leave its tail to the raw branch as well.
	cutoff := reference.AddDate(0, 0, -30).Truncate(time.Hour)
	boundaryHour := cutoff
	// A whole hour strictly after the cutoff: raw events there are the only
	// source, because the retention task would never have pruned them.
	recentHour = cutoff.Add(2 * time.Hour)

	if _, err := s.Pool.Exec(ctx, `delete from usage_rollup_hourly where requested_model = $1`, model); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `delete from usage_events where requested_model = $1`, model); err != nil {
		t.Fatal(err)
	}

	old := testEvent(instance, version, model, nil, 100, 0, 10)
	old.OccurredAt = oldHour.Add(5 * time.Minute)
	old.Duration = intPtr(400)
	old.TTFT = intPtr(100)
	ingestOne(t, ctx, s, instance, old)

	// One event in the hour the cutoff falls in. Its bucket sits entirely below
	// the aligned cutoff, so the rollup branch owns it and the raw branch must
	// not count it a second time.
	boundary := testEvent(instance, version, model, nil, 100, 0, 10)
	boundary.OccurredAt = boundaryHour.Add(50 * time.Minute)
	boundary.Duration = intPtr(300)
	boundary.TTFT = intPtr(60)
	ingestOne(t, ctx, s, instance, boundary)

	if _, err := s.RollupUsage(ctx, oldHour, oldHour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RollupUsage(ctx, boundaryHour, boundaryHour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	// Only the pinned rows may live in these hours; the shared database could
	// otherwise contribute unrelated gateway rows to the same buckets.
	if _, err := s.Pool.Exec(ctx, `delete from usage_events where requested_model = $1 and occurred_at < $2`, model, recentHour); err != nil {
		t.Fatal(err)
	}

	recent := testEvent(instance, version, model, nil, 100, 0, 10)
	recent.OccurredAt = recentHour.Add(time.Minute)
	recent.Duration = intPtr(500)
	recent.TTFT = intPtr(50)
	ingestOne(t, ctx, s, instance, recent)

	gateway := "gateway"
	window := UsageRange{From: oldHour, To: recentHour.Add(time.Hour), Now: reference, Source: &gateway}
	s.UsageRetentionDays = 30
	groups, err := s.UsageBreakdownRollup(ctx, window, "model")
	if err != nil {
		t.Fatal(err)
	}
	byModel := map[string]UsageTotals{}
	for _, group := range groups {
		byModel[group.Key] = group.UsageTotals
	}
	// Old hour from the rollup, the cutoff hour from the rollup once, the hour
	// after it from raw events once. A minute-accurate cutoff would have
	// counted the cutoff hour twice.
	if got := byModel[model]; got.Requests != 3 {
		t.Fatalf("split requests = %d, want 3 (old rollup + cutoff rollup + raw), all = %+v", got.Requests, byModel)
	}
	// The overview totals are global over the window, and the shared database
	// carries other tests' hours inside it, so they are checked over this
	// test's own three hours only.
	narrow := UsageRange{From: oldHour, To: recentHour.Add(time.Hour), Now: reference, Source: &gateway}
	overview, err := s.UsageOverviewRollup(ctx, narrow)
	if err != nil {
		t.Fatal(err)
	}
	if overview.Requests != 3 {
		t.Fatalf("split overview requests = %d, want 3", overview.Requests)
	}
	if overview.LatencySamples != 3 {
		t.Fatalf("split latency samples = %d, want 3 (boundary counted once)", overview.LatencySamples)
	}
	if overview.AvgAttempts == nil || *overview.AvgAttempts != 1 {
		t.Fatalf("split avg attempts = %v", overview.AvgAttempts)
	}
}

// Re-aggregating an hour must drop dimension buckets that no longer come out of
// the source rows; an upsert alone would keep them forever.
func TestRollupReplacesVanishedDimensionIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)
	model := "rollup-vanish-" + suffix
	hour := time.Now().UTC().Truncate(time.Hour).Add(-200 * time.Hour)
	if _, err := s.Pool.Exec(ctx, `delete from usage_rollup_hourly where requested_model = $1`, model); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `delete from usage_events where requested_model = $1 and occurred_at >= $2 and occurred_at < $3`,
		model, hour, hour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}

	high := "high"
	event := testEvent(instance, version, model, nil, 100, 0, 10)
	event.OccurredAt = hour.Add(5 * time.Minute)
	event.ReasoningEffort = &high
	ingestOne(t, ctx, s, instance, event)
	if _, err := s.RollupUsage(ctx, hour, hour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}

	if _, err := s.Pool.Exec(ctx, `delete from usage_events where requested_model = $1 and occurred_at = $2`,
		model, event.OccurredAt); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RollupUsage(ctx, hour, hour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}

	var left int64
	if err := s.Pool.QueryRow(ctx, `select count(*) from usage_rollup_hourly where bucket_start = $1 and requested_model = $2`,
		hour, model).Scan(&left); err != nil {
		t.Fatal(err)
	}
	if left != 0 {
		t.Fatalf("vanished dimension left %d buckets, want 0", left)
	}
}

// A mark whose creating transaction predates the pass is cleared by it; the
// complement, a mark raised during the pass, is covered by the visibility rule
// in RollupUsage rather than by a clock comparison.
func TestRollupClearsMarkThatPredatesThePassIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	hour := time.Now().UTC().Truncate(time.Hour).Add(-200 * time.Hour)

	if _, err := s.Pool.Exec(ctx, `insert into usage_rollup_dirty_hours (bucket_start)
values ($1) on conflict (bucket_start) do update set marked_at = now()`, hour); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RollupUsage(ctx, hour, hour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}

	var dirty int64
	if err := s.Pool.QueryRow(ctx, `select count(*) from usage_rollup_dirty_hours where bucket_start = $1`, hour).Scan(&dirty); err != nil {
		t.Fatal(err)
	}
	if dirty != 0 {
		t.Fatalf("mark that predates the pass survived: %d", dirty)
	}
}

// The source picker must report the gateway coverage including rolled-up
// history, or an old window looks like gateway usage simply started recently.
func TestUsageSourcesSpanRollupsIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)
	model := "rollup-sources-" + suffix
	hour := time.Now().UTC().Truncate(time.Hour).Add(-500 * time.Hour)

	event := testEvent(instance, version, model, nil, 100, 0, 10)
	event.OccurredAt = hour.Add(5 * time.Minute)
	ingestOne(t, ctx, s, instance, event)
	if _, err := s.RollupUsage(ctx, hour, hour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	// Drop the raw row so only the rollup carries the old coverage.
	if _, err := s.Pool.Exec(ctx, `delete from usage_events where requested_model = $1`, model); err != nil {
		t.Fatal(err)
	}

	sources, err := s.UsageSources(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var gateway *UsageSource
	for i := range sources {
		if sources[i].Source == "gateway" {
			gateway = &sources[i]
		}
	}
	if gateway == nil {
		t.Fatal("gateway source missing")
	}
	if gateway.FirstOccurredAt.After(hour) {
		t.Fatalf("gateway coverage starts at %s, want at or before the rolled-up hour %s",
			gateway.FirstOccurredAt, hour)
	}

}
