package store

import (
	"context"
	"crypto/sha256"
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
	// The window assertions below are global, and a shared database can still
	// hold raw rows from an earlier run that drew the same hour. RollupUsage
	// rebuilds the hour from exactly these rows, so a leftover would be counted
	// twice and fail a correct implementation.
	if _, err := s.Pool.Exec(ctx, `delete from usage_events where occurred_at >= $1 and occurred_at < $2`, hour, hour.Add(time.Hour)); err != nil {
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
		// Deliberately two buckets apart: five samples all inside one bucket
		// would make P50 and P95 identical for any percentile argument.
		event.Duration = ptr(50)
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
	late.Duration = ptr(400)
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
		t.Fatalf("imported rollup groups before the build=%d err=%v", len(groups), err)
	}

	// Below the cutoff an imported hour is served from the rollup, so until its
	// own bucket exists the window holds the gateway hours alone. The build step
	// closes that gap: ops/sql/usage-history-dedupe/05-build-import-rollups.sql
	// aggregates every imported hour and 06-verify fails when one is missing.
	unbuilt, err := s.UsageOverviewRollup(ctx, UsageRange{From: hour, To: hour.Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}
	if unbuilt.Requests != 4 {
		t.Fatalf("window without the imported bucket = %d requests, want the 4 gateway ones", unbuilt.Requests)
	}
	unbuiltImported, err := s.UsageOverviewRollup(ctx, UsageRange{From: hour, To: hour.Add(time.Hour), Source: &imported})
	if err != nil || unbuiltImported.Requests != 0 {
		t.Fatalf("imported source before its bucket = %d requests err=%v", unbuiltImported.Requests, err)
	}
	// The bucket and histogram the build writes for that hour, shape for shape.
	if _, err := s.Pool.Exec(ctx, `
insert into usage_rollup_hourly(bucket_start, source, requested_model, reasoning_effort, requests, success_requests, cost_known_requests, total_tokens, cost_usd)
values($1,$2,$3,$4,5,5,5,1000,0.05)`, hour, imported, model, high); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `
insert into usage_rollup_latency_hourly(bucket_start, source, duration_hist, ttft_hist, ttft_sum_ms)
select $1, $2,
 (select array_agg(case when b = width_bucket(500, `+latencyThresholdsSQL+`) then 1::bigint else 0::bigint end order by b) from generate_series(0,22) b),
 (select array_agg(case when b = width_bucket(50, `+latencyThresholdsSQL+`) then 1::bigint else 0::bigint end order by b) from generate_series(0,22) b),
 50`, hour, imported); err != nil {
		t.Fatal(err)
	}

	overview, err := s.UsageOverviewRollup(ctx, UsageRange{From: hour, To: hour.Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}
	if overview.Requests != 9 || overview.CostKnownRequests != 5 || overview.LatencySamples != 5 || overview.P95Latency == nil || *overview.P95Latency != 512 {
		t.Fatalf("rollup overview = %+v", overview)
	}
	// Three 50ms samples sit in the [32,64) bucket and two 400/500ms samples in
	// [256,512). Pinning both percentiles is what makes a percentile argument
	// that ignores p fail.
	if overview.P50Latency == nil || *overview.P50Latency != 64 {
		t.Fatalf("rollup p50 latency = %v, want 64", overview.P50Latency)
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
	// The series must read the rollup buckets: with the gateway raw rows gone a
	// raw-only implementation would report the five imported requests alone.
	if _, err := s.Pool.Exec(ctx, `delete from usage_events where source = 'gateway' and occurred_at >= $1 and occurred_at < $2`, hour, hour.Add(2*time.Hour)); err != nil {
		t.Fatal(err)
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
	// Earlier runs leave buckets below this hour. The prune takes the ten oldest
	// hours, so those leftovers would satisfy the count below without touching
	// the hour under test.
	for _, table := range []string{"usage_rollup_hourly", "usage_rollup_latency_hourly"} {
		if _, err := s.Pool.Exec(ctx, `delete from `+table+` where bucket_start < $1`, hour); err != nil {
			t.Fatal(err)
		}
	}
	pruned, err := s.PruneUsageRollups(ctx, time.Now().UTC(), 10)
	if err != nil || pruned < 2 {
		t.Fatalf("pruned rollups = %d err=%v", pruned, err)
	}
	var survived int
	if err := s.Pool.QueryRow(ctx, `select (select count(*) from usage_rollup_hourly where bucket_start = $1 and source = 'gateway')
  + (select count(*) from usage_rollup_latency_hourly where bucket_start = $1 and source = 'gateway')`, hour).Scan(&survived); err != nil {
		t.Fatal(err)
	}
	if survived != 0 {
		t.Fatalf("the pruned hour still has %d gateway rollup rows", survived)
	}
	// An imported hour is aggregated from raw rows that are never pruned, so its
	// bucket is the only copy the reads see below the cutoff: it must outlive a
	// prune that ages out the gateway side of the same hour.
	var importedSurvived int
	if err := s.Pool.QueryRow(ctx, `select count(*) from usage_rollup_hourly where bucket_start = $1 and source = $2`, hour, imported).Scan(&importedSurvived); err != nil {
		t.Fatal(err)
	}
	if importedSurvived != 1 {
		t.Fatalf("the prune dropped the imported bucket: %d rows left", importedSurvived)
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

	// The overview assertions are absolute, so the three hours this test owns
	// must hold nothing else. A baseline delta cannot be used instead:
	// RollupUsage replaces a whole hour, so re-running this test would delete
	// the buckets the baseline counted. These hours sit around the retention
	// cutoff, which no other test in this package uses.
	// The overview window spans [boundaryHour, recentHour+1h), so every hour it
	// touches must be cleared, not just the two that hold this test's rows: a
	// previous run's recent event lands in the hour between them.
	for _, at := range []time.Time{oldHour, boundaryHour, boundaryHour.Add(time.Hour), recentHour} {
		if _, err := s.Pool.Exec(ctx, `delete from usage_events where occurred_at >= $1 and occurred_at < $2`, at, at.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		for _, table := range []string{"usage_rollup_hourly", "usage_rollup_latency_hourly"} {
			if _, err := s.Pool.Exec(ctx, `delete from `+table+` where bucket_start = $1`, at); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := s.Pool.Exec(ctx, `delete from usage_rollup_dirty_hours where bucket_start = $1`, at); err != nil {
			t.Fatal(err)
		}
	}
	s.UsageRetentionDays = 30
	gateway := "gateway"
	window := UsageRange{From: oldHour, To: recentHour.Add(time.Hour), Now: reference, Source: &gateway}
	// Rows this model left in earlier runs land elsewhere in the 60-hour
	// breakdown window; clear the window before inserting the pinned rows.
	if _, err := s.Pool.Exec(ctx, `delete from usage_events where requested_model = $1 and occurred_at >= $2 and occurred_at < $3`, model, oldHour, recentHour.Add(time.Hour)); err != nil {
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
	// Drop only the oldest hour's raw rows, the way the retention task prunes:
	// its bucket stays. The boundary row must survive, or a minute-accurate
	// cutoff has nothing left to count twice and the split assertion below
	// cannot fail.
	if _, err := s.Pool.Exec(ctx, `delete from usage_events where requested_model = $1 and occurred_at >= $2 and occurred_at < $3`, model, oldHour, oldHour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}

	recent := testEvent(instance, version, model, nil, 100, 0, 10)
	recent.OccurredAt = recentHour.Add(time.Minute)
	recent.Duration = intPtr(500)
	recent.TTFT = intPtr(50)
	ingestOne(t, ctx, s, instance, recent)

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
	// The overview totals are global over the window, so they are read over a
	// window only this test's hours can reach: from the boundary hour to the
	// raw hour. The 60-day breakdown window above stays model-scoped.
	overviewWindow := UsageRange{From: boundaryHour, To: recentHour.Add(time.Hour), Now: reference, Source: &gateway}
	overview, err := s.UsageOverviewRollup(ctx, overviewWindow)
	if err != nil {
		t.Fatal(err)
	}
	if overview.Requests != 2 {
		t.Fatalf("split overview requests = %d, want 2 (boundary from the rollup, raw hour once)", overview.Requests)
	}
	if overview.LatencySamples != 2 {
		t.Fatalf("split latency samples = %d, want 2 (the boundary hour counted once)", overview.LatencySamples)
	}
	if overview.AvgAttempts == nil || *overview.AvgAttempts != 1 {
		t.Fatalf("split avg attempts = %v, want 1", overview.AvgAttempts)
	}

	// The raw branch keeps the minute-accurate From: starting 37 minutes into
	// the recent hour must drop the event at +1m. A bound floored to the hour
	// would count it.
	minuteFrom := UsageRange{From: recentHour.Add(37 * time.Minute), To: recentHour.Add(time.Hour), Now: reference, Source: &gateway}
	minuteGroups, err := s.UsageBreakdownRollup(ctx, minuteFrom, "model")
	if err != nil {
		t.Fatal(err)
	}
	for _, group := range minuteGroups {
		if group.Key == model {
			t.Fatalf("raw branch ignored the minute-accurate From: %d requests", group.Requests)
		}
	}
	// The rollup branch lowers only its own bound to the hour holding From:
	// starting 37 minutes into the old hour must still count its bucket.
	oldFrom := UsageRange{From: oldHour.Add(37 * time.Minute), To: oldHour.Add(time.Hour), Now: reference, Source: &gateway}
	oldGroups, err := s.UsageBreakdownRollup(ctx, oldFrom, "model")
	if err != nil {
		t.Fatal(err)
	}
	var fromHour int64
	for _, group := range oldGroups {
		if group.Key == model {
			fromHour = group.Requests
		}
	}
	if fromHour != 1 {
		t.Fatalf("rollup branch dropped the bucket holding From: %d requests, want 1", fromHour)
	}
}

// Re-aggregating an hour must drop dimension buckets that no longer come out of
// the source rows; an upsert alone would keep them forever.
func TestRollupReplacesVanishedDimensionIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)
	model := "rollup-vanish-" + suffix
	// An hour no other test uses: the latency table carries no model column, so
	// the assertions below must not share an hour with their rows.
	hour := time.Now().UTC().Truncate(time.Hour).Add(-213 * time.Hour)
	resolvedA := "resolved-a-" + suffix
	resolvedB := "resolved-b-" + suffix
	if _, err := s.Pool.Exec(ctx, `delete from usage_rollup_hourly where requested_model = $1`, model); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `delete from usage_rollup_latency_hourly where bucket_start = $1`, hour); err != nil {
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
	if _, err := s.Pool.Exec(ctx, `update usage_events set resolved_model = $1 where requested_model = $2 and occurred_at = $3`,
		resolvedA, model, event.OccurredAt); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RollupUsage(ctx, hour, hour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}

	// A correction moves the event to another resolved model without changing how
	// many rows the hour holds, so the hour is complete and may be rebuilt.
	if _, err := s.Pool.Exec(ctx, `update usage_events set resolved_model = $1 where requested_model = $2 and occurred_at = $3`,
		resolvedB, model, event.OccurredAt); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RollupUsage(ctx, hour, hour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}

	var stale, current int64
	if err := s.Pool.QueryRow(ctx, `select count(*) from usage_rollup_hourly where bucket_start = $1 and requested_model = $2 and resolved_model = $3`,
		hour, model, resolvedA).Scan(&stale); err != nil {
		t.Fatal(err)
	}
	if stale != 0 {
		t.Fatalf("superseded dimension left %d buckets, want 0", stale)
	}
	if err := s.Pool.QueryRow(ctx, `select count(*) from usage_rollup_hourly where bucket_start = $1 and requested_model = $2 and resolved_model = $3`,
		hour, model, resolvedB).Scan(&current); err != nil {
		t.Fatal(err)
	}
	if current != 1 {
		t.Fatalf("current dimension holds %d buckets, want 1", current)
	}
	// The event still exists, so the hour's latency row must survive the rebuild.
	var latencyRows int64
	if err := s.Pool.QueryRow(ctx, `select count(*) from usage_rollup_latency_hourly where bucket_start = $1`, hour).Scan(&latencyRows); err != nil {
		t.Fatal(err)
	}
	if latencyRows != 1 {
		t.Fatalf("rebuild left %d latency rows, want 1", latencyRows)
	}
}

// TestRollupKeepsBucketWhoseRawRowsWerePrunedIntegration pins the writer-side
// guard. A prune removes a prefix in time, so an hour whose bucket records more
// requests than raw rows still survive was cut in the middle: the bucket is the
// complete record and the rows left are a fragment. Rebuilding it would replace
// the complete record with the fragment, permanently under-counting the hour.
func TestRollupKeepsBucketWhoseRawRowsWerePrunedIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)
	model := "rollup-pruned-" + suffix
	hour := time.Now().UTC().Truncate(time.Hour).Add(-251 * time.Hour)
	if _, err := s.Pool.Exec(ctx, `delete from usage_rollup_hourly where requested_model = $1`, model); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `delete from usage_rollup_latency_hourly where bucket_start = $1`, hour); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `delete from usage_events where requested_model = $1 and occurred_at >= $2 and occurred_at < $3`,
		model, hour, hour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}

	early := testEvent(instance, version, model, nil, 100, 0, 10)
	early.OccurredAt = hour.Add(5 * time.Minute)
	late := testEvent(instance, version, model, nil, 100, 0, 10)
	late.OccurredAt = hour.Add(55 * time.Minute)
	ingestOne(t, ctx, s, instance, early)
	ingestOne(t, ctx, s, instance, late)
	if _, err := s.RollupUsage(ctx, hour, hour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}

	// The prune line sits mid-hour: only the later row survives.
	if _, err := s.Pool.Exec(ctx, `delete from usage_events where requested_model = $1 and occurred_at = $2`,
		model, early.OccurredAt); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RollupUsage(ctx, hour, hour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}

	var requests int64
	if err := s.Pool.QueryRow(ctx, `select coalesce(sum(requests),0) from usage_rollup_hourly
where bucket_start = $1 and requested_model = $2`, hour, model).Scan(&requests); err != nil {
		t.Fatal(err)
	}
	if requests != 2 {
		t.Fatalf("cut hour records %d requests, want the complete 2", requests)
	}
	var latencyRows int64
	if err := s.Pool.QueryRow(ctx, `select count(*) from usage_rollup_latency_hourly where bucket_start = $1`, hour).Scan(&latencyRows); err != nil {
		t.Fatal(err)
	}
	if latencyRows != 1 {
		t.Fatalf("cut hour left %d latency rows, want the preserved 1", latencyRows)
	}
}

// New dimensional rollup tables and the network-byte columns start empty after
// migration. A prune-cut boundary hour has a complete usage_rollup_hourly
// bucket but only a raw fragment; the first backfill must populate the new
// tables and byte columns from that fragment without replacing the complete
// bucket or overwriting the backfill on later passes.
func TestRollupBackfillsCutHourDimensionsAndNetworkBytesIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)
	model := "rollup-cut-backfill-" + suffix
	downstream := uuid.NewString()
	upstream := addUpstream(t, ctx, s, "cut-backfill-"+suffix)
	keyHash := sha256.Sum256([]byte("cut-backfill-" + suffix))
	if _, err := s.SaveKey(ctx, Key{
		ID: downstream, Name: "cut-backfill-" + suffix, Prefix: "cut", Enabled: true,
		Allowed: []string{"*"}, MaxInflight: 64, Hash: keyHash[:],
	}, true, Audit{Actor: "test", Action: "key.create", Payload: []byte(`{}`)}); err != nil {
		t.Fatal(err)
	}
	prompt := "cut-prompt-" + suffix
	hour := time.Now().UTC().Truncate(time.Hour).Add(-(400 + time.Duration(uuid.New().ID()%10000)) * time.Hour)
	clean := func() {
		for _, statement := range []string{
			`delete from usage_events where occurred_at >= $1 and occurred_at < $2`,
			`delete from usage_rollup_hourly where bucket_start = $1`,
			`delete from usage_rollup_latency_hourly where bucket_start = $1`,
			`delete from usage_conversation_rollup_hourly where bucket_start = $1`,
			`delete from usage_upstream_rollup_hourly where bucket_start = $1`,
			`delete from usage_model_rollup_hourly where bucket_start = $1`,
			`delete from usage_rollup_dirty_hours where bucket_start = $1`,
		} {
			args := []any{hour}
			if statement == `delete from usage_events where occurred_at >= $1 and occurred_at < $2` {
				args = append(args, hour.Add(time.Hour))
			}
			if _, err := s.Pool.Exec(ctx, statement, args...); err != nil {
				t.Fatal(err)
			}
		}
	}
	clean()
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		for _, statement := range []string{
			`delete from usage_events where occurred_at >= $1 and occurred_at < $2`,
			`delete from usage_rollup_hourly where bucket_start = $1`,
			`delete from usage_rollup_latency_hourly where bucket_start = $1`,
			`delete from usage_conversation_rollup_hourly where bucket_start = $1`,
			`delete from usage_upstream_rollup_hourly where bucket_start = $1`,
			`delete from usage_model_rollup_hourly where bucket_start = $1`,
			`delete from usage_rollup_dirty_hours where bucket_start = $1`,
		} {
			args := []any{hour}
			if statement == `delete from usage_events where occurred_at >= $1 and occurred_at < $2` {
				args = append(args, hour.Add(time.Hour))
			}
			_, _ = s.Pool.Exec(cleanupCtx, statement, args...)
		}
		_, _ = s.Pool.Exec(cleanupCtx, `delete from downstream_api_keys where id=$1`, downstream)
		_, _ = s.Pool.Exec(cleanupCtx, `delete from upstreams where id=$1`, upstream)
	})

	early := testEvent(instance, version, model, &upstream, 100, 0, 10)
	early.OccurredAt = hour.Add(5 * time.Minute)
	early.DownstreamKeyID = &downstream
	early.PromptCacheKey = &prompt
	early.RequestBytes = int64p(100)
	early.ResponseBytes = int64p(200)
	late := testEvent(instance, version, model, &upstream, 100, 0, 10)
	late.OccurredAt = hour.Add(55 * time.Minute)
	late.DownstreamKeyID = &downstream
	late.PromptCacheKey = &prompt
	late.RequestBytes = int64p(300)
	late.ResponseBytes = int64p(400)
	ingestOne(t, ctx, s, instance, early)
	ingestOne(t, ctx, s, instance, late)

	if _, err := s.RollupUsage(ctx, hour, hour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	// Simulate the post-migration defaults: the existing complete bucket has no
	// byte totals, and the new dimension tables have no row for this hour.
	if _, err := s.Pool.Exec(ctx, `update usage_rollup_hourly set request_bytes=0, response_bytes=0 where bucket_start=$1 and requested_model=$2`, hour, model); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"usage_conversation_rollup_hourly", "usage_upstream_rollup_hourly", "usage_model_rollup_hourly"} {
		if _, err := s.Pool.Exec(ctx, `delete from `+table+` where bucket_start=$1`, hour); err != nil {
			t.Fatal(err)
		}
	}
	// Simulate a prior prune cutting the first row out of this hour.
	if _, err := s.Pool.Exec(ctx, `delete from usage_events where event_id=$1`, early.EventID); err != nil {
		t.Fatal(err)
	}

	if _, err := s.RollupUsage(ctx, hour, hour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	assertBackfill := func() {
		t.Helper()
		var requests, requestBytes, responseBytes int64
		if err := s.Pool.QueryRow(ctx, `select requests, request_bytes, response_bytes from usage_rollup_hourly where bucket_start=$1 and requested_model=$2 and upstream_id=$3 and downstream_key_id=$4 and source='gateway'`, hour, model, upstream, downstream).Scan(&requests, &requestBytes, &responseBytes); err != nil {
			t.Fatal(err)
		}
		if requests != 2 || requestBytes != 300 || responseBytes != 400 {
			t.Fatalf("complete bucket = requests %d bytes %d/%d, want 2 and late fragment 300/400", requests, requestBytes, responseBytes)
		}
		for _, query := range []string{
			`select coalesce(sum(requests),0) from usage_conversation_rollup_hourly where bucket_start=$1 and downstream_key_id=$2 and prompt_cache_key=$3 and upstream_id=$4`,
			`select coalesce(sum(requests),0) from usage_upstream_rollup_hourly where bucket_start=$1 and upstream_id=$2`,
			`select coalesce(sum(requests),0) from usage_model_rollup_hourly where bucket_start=$1 and upstream_id=$2 and model=$3`,
		} {
			var got int64
			var err error
			switch query {
			case `select coalesce(sum(requests),0) from usage_conversation_rollup_hourly where bucket_start=$1 and downstream_key_id=$2 and prompt_cache_key=$3 and upstream_id=$4`:
				err = s.Pool.QueryRow(ctx, query, hour, downstream, prompt, upstream).Scan(&got)
			case `select coalesce(sum(requests),0) from usage_upstream_rollup_hourly where bucket_start=$1 and upstream_id=$2`:
				err = s.Pool.QueryRow(ctx, query, hour, upstream).Scan(&got)
			default:
				err = s.Pool.QueryRow(ctx, query, hour, upstream, model).Scan(&got)
			}
			if err != nil || got != 1 {
				t.Fatalf("dimension backfill %q = %d err=%v, want surviving fragment 1", query, got, err)
			}
		}
	}
	assertBackfill()
	// A later pass must keep the backfilled rows and bytes instead of replacing
	// them with another fragment or zeroing them again.
	if _, err := s.RollupUsage(ctx, hour, hour.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	assertBackfill()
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
	// Marks outside the rolled-up range must survive: the clear is bounded by
	// the range, and dropping the bounds would erase the marks that recalc and
	// attribution just raised for other hours.
	outside := []time.Time{hour.Add(-3 * time.Hour), hour.Add(3 * time.Hour)}
	for _, at := range outside {
		if _, err := s.Pool.Exec(ctx, `insert into usage_rollup_dirty_hours (bucket_start)
values ($1) on conflict (bucket_start) do update set marked_at = now()`, at); err != nil {
			t.Fatal(err)
		}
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
	for _, at := range outside {
		var kept int64
		if err := s.Pool.QueryRow(ctx, `select count(*) from usage_rollup_dirty_hours where bucket_start = $1`, at).Scan(&kept); err != nil {
			t.Fatal(err)
		}
		if kept != 1 {
			t.Fatalf("mark at %s was cleared by a pass that never covered it: %d", at, kept)
		}
		if _, err := s.Pool.Exec(ctx, `delete from usage_rollup_dirty_hours where bucket_start = $1`, at); err != nil {
			t.Fatal(err)
		}
	}
}

// The source picker must report the gateway coverage including rolled-up
// history, or an old window looks like gateway usage simply started recently.
func TestUsageSourcesSpanRollupsIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)
	model := "rollup-sources-" + suffix
	hour := time.Now().UTC().Truncate(time.Hour).Add(-20000 * time.Hour)
	// Buckets older than this hour would win the min() no matter which branch
	// reads them, so the coverage start could only be asserted on a pristine
	// database. Raw rows older than the hour cannot contribute: the reader
	// already excludes everything below the retention cutoff.
	if _, err := s.Pool.Exec(ctx, `delete from usage_rollup_hourly where bucket_start < $1`, hour); err != nil {
		t.Fatal(err)
	}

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
	// Exact: the only row at this hour is the rolled-up bucket, so a reader
	// that ignored the rollup union would report a later start.
	if !gateway.FirstOccurredAt.Equal(hour) {
		t.Fatalf("gateway coverage starts at %s, want exactly the rolled-up hour %s",
			gateway.FirstOccurredAt, hour)
	}
}

// A rollup bucket that covers partly priced requests must report only the
// priced ones as known. Deriving the count from `cost_usd is not null` would
// mark the whole bucket known and emit a cost-per-token rate computed from
// partial cost.
func TestUsageRollupKeepsPartialCostCoverageIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	hour := time.Now().UTC().Truncate(time.Hour).Add(-30000 * time.Hour)
	partial := "rollup-partial-" + suffix
	full := "rollup-full-" + suffix
	// The overview assertion below is window-wide, so every run of this test in
	// the same hour must start from empty: the model names carry a fresh suffix
	// but the window does not.
	for _, table := range []string{"usage_rollup_hourly", "usage_rollup_latency_hourly"} {
		if _, err := s.Pool.Exec(ctx, `delete from `+table+` where bucket_start >= $1 and bucket_start < $2`, hour, hour.Add(2*time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.Pool.Exec(ctx, `delete from usage_events where occurred_at >= $1 and occurred_at < $2`, hour, hour.Add(2*time.Hour)); err != nil {
		t.Fatal(err)
	}
	for _, row := range []struct {
		model  string
		at     time.Time
		known  int64
		usd    string
		tokens int64
	}{
		{partial, hour, 3, "1.500000", 1000},
		{full, hour.Add(time.Hour), 10, "1.000000", 1000},
	} {
		if _, err := s.Pool.Exec(ctx, `
insert into usage_rollup_hourly(bucket_start, source, requested_model, requests, cost_known_requests, total_tokens, cost_usd)
values($1,'gateway',$2,10,$3,$4,$5)`, row.at, row.model, row.known, row.tokens, row.usd); err != nil {
			t.Fatal(err)
		}
	}

	s.UsageRetentionDays = 30
	gateway := "gateway"
	window := UsageRange{From: hour, To: hour.Add(2 * time.Hour), Now: time.Now().UTC(), Source: &gateway}
	groups, err := s.UsageRollupBreakdown(ctx, window, "model", 100)
	if err != nil {
		t.Fatal(err)
	}
	byModel := map[string]UsageGroup{}
	for _, group := range groups {
		byModel[group.Key] = group
	}
	got := byModel[partial]
	if got.Requests != 10 || got.CostKnownRequests != 3 || got.CostUnknownRequests != 7 {
		t.Fatalf("partial bucket requests=%d known=%d unknown=%d, want 10/3/7",
			got.Requests, got.CostKnownRequests, got.CostUnknownRequests)
	}
	if got.CostPerMillionTokens != nil {
		t.Fatalf("partial bucket emitted a rate %v from partial cost", *got.CostPerMillionTokens)
	}
	complete := byModel[full]
	if complete.CostUnknownRequests != 0 || complete.CostPerMillionTokens == nil {
		t.Fatalf("fully priced bucket unknown=%d rate=%v, want 0 and a rate",
			complete.CostUnknownRequests, complete.CostPerMillionTokens)
	}
	// The same rule lives a second time in the totals union that the overview and
	// the trend read. Deriving known requests from `cost_usd is not null` there
	// would report all twenty requests as priced and emit a rate from partial
	// cost, which the model-scoped breakdown above cannot see.
	overview, err := s.UsageOverviewRollup(ctx, window)
	if err != nil {
		t.Fatal(err)
	}
	if overview.Requests != 20 || overview.CostKnownRequests != 13 || overview.CostUnknownRequests != 7 {
		t.Fatalf("partial overview requests=%d known=%d unknown=%d, want 20/13/7",
			overview.Requests, overview.CostKnownRequests, overview.CostUnknownRequests)
	}
}

// Pruning must advance both rollup tables by the same hours. `limit` counts
// hours, not rows: the totals table holds one row per hour and dimension
// combination while the histogram holds exactly one, so a per-table row limit
// would delete different hours from each and leave hours whose counts survive
// without their percentiles.
func TestPruneUsageRollupsKeepsTablesPairedIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	// Older than any other test's hours, so the bounded delete picks these.
	base := time.Now().UTC().Truncate(time.Hour).Add(-40000 * time.Hour)
	next := base.Add(time.Hour)
	for _, table := range []string{"usage_rollup_hourly", "usage_rollup_latency_hourly"} {
		// Everything older goes, not just this run's two hours: the previous run
		// left its `next` hour behind, and a later run's bounded delete would pick
		// that hour instead of `base`.
		if _, err := s.Pool.Exec(ctx, `delete from `+table+` where bucket_start < $1`, base.Add(2*time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	// Three dimension rows in the first hour: a row limit of one would remove
	// only part of it from the totals table while clearing a whole hour from
	// the histogram.
	for _, model := range []string{"a", "b", "c"} {
		if _, err := s.Pool.Exec(ctx, `insert into usage_rollup_hourly(bucket_start, source, requested_model, requests, total_tokens, cost_usd)
values($1,'gateway',$2,1,10,0.1)`, base, "prune-"+suffix+"-"+model); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.Pool.Exec(ctx, `insert into usage_rollup_hourly(bucket_start, source, requested_model, requests, total_tokens, cost_usd)
values($1,'gateway',$2,1,10,0.1)`, next, "prune-"+suffix+"-d"); err != nil {
		t.Fatal(err)
	}
	hist := `array_fill(0::bigint, ARRAY[23])`
	for _, at := range []time.Time{base, next} {
		if _, err := s.Pool.Exec(ctx, `insert into usage_rollup_latency_hourly(bucket_start, source, duration_hist, ttft_hist)
values($1,'gateway',`+hist+`,`+hist+`)`, at); err != nil {
			t.Fatal(err)
		}
	}

	s.UsageRollupRetentionDays = 1
	pruned, err := s.PruneUsageRollups(ctx, time.Now().UTC(), 1)
	if err != nil {
		t.Fatal(err)
	}
	// One hour from each table: three totals rows plus one histogram row.
	if pruned != 4 {
		t.Fatalf("pruned rows = %d, want 4 (one hour from each table)", pruned)
	}
	count := func(table string, at time.Time) int64 {
		var n int64
		if err := s.Pool.QueryRow(ctx, `select count(*) from `+table+` where bucket_start = $1`, at).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if got := count("usage_rollup_hourly", base); got != 0 {
		t.Fatalf("pruned hour kept %d totals rows", got)
	}
	if got := count("usage_rollup_latency_hourly", base); got != 0 {
		t.Fatalf("pruned hour kept %d histogram rows", got)
	}
	if got := count("usage_rollup_hourly", next); got != 1 {
		t.Fatalf("next hour lost totals rows: %d", got)
	}
	if got := count("usage_rollup_latency_hourly", next); got != 1 {
		t.Fatalf("next hour lost histogram rows: %d", got)
	}
}

// A mark raised by a transaction that is still open while the pass runs is not
// part of the aggregates, so the pass must leave it alone. Clearing it would
// drop that event's hour for good: the hour is below the trailing refresh
// window, so no later pass would list it again.
//
// This pins visibility only: an uncommitted row is invisible to the pass, so
// the assertion holds for any clear predicate. The value match itself is
// pinned by TestClearRollupMarksKeepsAReRaisedMarkIntegration below.
func TestRollupKeepsMarkRaisedDuringThePassIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	hour := time.Now().UTC().Truncate(time.Hour).Add(-220 * time.Hour)
	late := hour.Add(time.Hour)
	if _, err := s.Pool.Exec(ctx, `delete from usage_rollup_dirty_hours where bucket_start >= $1 and bucket_start < $2`,
		hour, hour.Add(2*time.Hour)); err != nil {
		t.Fatal(err)
	}
	// One visible mark so the clear actually runs, and one raised by a
	// transaction that is still open while the pass aggregates.
	if _, err := s.Pool.Exec(ctx, `insert into usage_rollup_dirty_hours (bucket_start) values ($1)`, hour); err != nil {
		t.Fatal(err)
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `insert into usage_rollup_dirty_hours (bucket_start, marked_at)
values ($1, now() - interval '1 day')`, late); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RollupUsage(ctx, hour, hour.Add(2*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	count := func(at time.Time) int64 {
		var n int64
		if err := s.Pool.QueryRow(ctx, `select count(*) from usage_rollup_dirty_hours where bucket_start = $1`, at).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if got := count(hour); got != 0 {
		t.Fatalf("mark that predates the pass survived: %d", got)
	}
	if got := count(late); got != 1 {
		t.Fatalf("mark raised during the pass was cleared: %d", got)
	}
	if _, err := s.Pool.Exec(ctx, `delete from usage_rollup_dirty_hours where bucket_start = $1`, late); err != nil {
		t.Fatal(err)
	}
}

// The clear matches on (bucket_start, marked_at), not on the hour alone. A
// transaction that re-raises a mark after the pass read it carries a newer
// marked_at; deleting it would freeze that hour at the totals this pass
// computed. Every other test in this file still passes with a bucket-only
// predicate, so the predicate is pinned here.
func TestClearRollupMarksKeepsAReRaisedMarkIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	hour := time.Now().UTC().Truncate(time.Hour).Add(-230 * time.Hour)
	if _, err := s.Pool.Exec(ctx, `delete from usage_rollup_dirty_hours where bucket_start = $1`, hour); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from usage_rollup_dirty_hours where bucket_start = $1`, hour)
	})
	markedAt := func() time.Time {
		var at time.Time
		if err := s.Pool.QueryRow(ctx, `select marked_at from usage_rollup_dirty_hours where bucket_start = $1`, hour).Scan(&at); err != nil {
			t.Fatal(err)
		}
		return at
	}
	clear := func(at time.Time) {
		t.Helper()
		tx, err := s.Pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(ctx)
		if err := clearRollupMarks(ctx, tx, []time.Time{hour}, []time.Time{at}); err != nil {
			t.Fatal(err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
	}
	count := func() int64 {
		var n int64
		if err := s.Pool.QueryRow(ctx, `select count(*) from usage_rollup_dirty_hours where bucket_start = $1`, hour).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}

	if _, err := s.Pool.Exec(ctx, `insert into usage_rollup_dirty_hours (bucket_start) values ($1)`, hour); err != nil {
		t.Fatal(err)
	}
	stale := markedAt()
	// Re-raise the mark the way a second transaction would after the pass read it.
	if _, err := s.Pool.Exec(ctx, `update usage_rollup_dirty_hours set marked_at = $2 where bucket_start = $1`, hour, stale.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	clear(stale)
	if got := count(); got != 1 {
		t.Fatalf("re-raised mark was cleared by a stale (bucket_start, marked_at) pair: %d", got)
	}
	clear(markedAt())
	if got := count(); got != 0 {
		t.Fatalf("current mark survived its own clear: %d", got)
	}
}

// The oldest surviving row marks the rebuild floor, and its offset inside the
// hour is what tells a cut hour from one where the history simply starts.
// Returning the next whole hour here would skip the hour that merely happens to
// be the first one with gateway traffic, and a manual backfill would never
// aggregate it before the retention task pruned its rows.
func TestOldestGatewayHourReturnsTheFrontierInstantIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)
	model := "rollup-oldest-" + suffix
	// Far below every other test's rows so it is the global minimum.
	at := time.Now().UTC().Truncate(time.Hour).AddDate(0, 0, -1000).Add(26 * time.Minute)
	event := testEvent(instance, version, model, nil, 100, 0, 10)
	event.OccurredAt = at
	ingestOne(t, ctx, s, instance, event)
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from usage_events where requested_model = $1`, model)
	})

	got, err := s.OldestGatewayHour(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Equal(at) {
		t.Fatalf("OldestGatewayHour = %s, want the instant of the oldest row %s", got, at)
	}
}

// The "skip the in-progress hour" rule lives in the SQL predicate, so only a
// real server can pin its direction: the fake that other ingest tests use
// matches the query text and passes whichever way the comparison points.
func TestMarkRollupHoursDirtySkipsTheRunningHourIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	current := time.Now().UTC().Truncate(time.Hour)
	past := current.Add(-2 * time.Hour)
	if _, err := s.Pool.Exec(ctx, `delete from usage_rollup_dirty_hours where bucket_start = any($1)`, []time.Time{past, current}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from usage_rollup_dirty_hours where bucket_start = any($1)`, []time.Time{past, current})
	})

	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if err := markRollupHoursDirty(ctx, tx, []time.Time{past, current}); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	// Crossing the hour between the two reads would make `current` a finished
	// hour, which the predicate is supposed to mark.
	if time.Now().UTC().Truncate(time.Hour) != current {
		t.Skip("the clock crossed the hour while the test ran")
	}

	var marked []time.Time
	rows, err := s.Pool.Query(ctx, `select bucket_start from usage_rollup_dirty_hours where bucket_start = any($1) order by bucket_start`, []time.Time{past, current})
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var at time.Time
		if err := rows.Scan(&at); err != nil {
			t.Fatal(err)
		}
		marked = append(marked, at)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if len(marked) != 1 || !marked[0].Equal(past) {
		t.Fatalf("marked hours = %v, want only %v", marked, past)
	}
}

// TestRollupWaitsForTheWriterLockIntegration pins the advisory lock that
// serializes bucket replacement. Without it two overlapping passes can each
// delete the bucket inside their own snapshot and then reinsert, so a dimension
// the newer pass removed survives from the older one and its events are counted
// twice with no mark left to repair them.
func TestRollupWaitsForTheWriterLockIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	hour := time.Now().UTC().Truncate(time.Hour).Add(-time.Duration(2000+uuid.New().ID()%10000) * time.Hour)

	holder, err := s.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = holder.Rollback(ctx) }()
	if err := lockRollupWriters(ctx, holder); err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() {
		_, err := s.RollupUsage(ctx, hour, hour.Add(time.Hour))
		done <- err
	}()
	// Only a completed pass fails this window; a pass that has not been scheduled
	// yet simply leaves the assertion untested, so a loaded runner cannot make it
	// flaky in the passing direction.
	select {
	case err := <-done:
		t.Fatalf("RollupUsage finished while another transaction held the writer lock: %v", err)
	case <-time.After(300 * time.Millisecond):
	}

	if err := holder.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("RollupUsage did not resume after the writer lock was released")
	}
}

// TestPruneWaitsForTheWriterLockIntegration pins the prune-side half of the same
// lock. A prune that cuts an hour while a pass aggregates it freezes a fragment
// as that hour's only record, so both prune paths must wait for the writer.
func TestPruneWaitsForTheWriterLockIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	// PruneUsageRollups short-circuits before taking the lock when the operator
	// kept every rollup, so the bound has to be set for it to be exercised.
	s.UsageRollupRetentionDays = 1
	prunes := []struct {
		name string
		run  func(context.Context) error
	}{
		{"PruneUsage", func(ctx context.Context) error {
			_, err := s.PruneUsage(ctx, time.Now().UTC(), 10)
			return err
		}},
		{"PruneUsageRollups", func(ctx context.Context) error {
			_, err := s.PruneUsageRollups(ctx, time.Now().UTC(), 10)
			return err
		}},
	}
	for _, tc := range prunes {
		t.Run(tc.name, func(t *testing.T) {
			// A prune that never resumes must still release its connection, or a
			// failed assertion would block the pool's Close until the binary's
			// own timeout.
			pruneCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
			defer cancel()
			holder, err := s.Pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = holder.Rollback(context.Background()) }()
			if err := lockRollupWriters(ctx, holder); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { done <- tc.run(pruneCtx) }()
			// Only a completed prune fails this window; an unscheduled one leaves
			// the assertion untested, so a loaded runner cannot make it flaky.
			select {
			case err := <-done:
				t.Fatalf("finished while another transaction held the writer lock: %v", err)
			case <-time.After(300 * time.Millisecond):
			}
			if err := holder.Rollback(context.Background()); err != nil {
				t.Fatal(err)
			}
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(15 * time.Second):
				t.Fatal("did not resume after the writer lock was released")
			}
		})
	}
}
