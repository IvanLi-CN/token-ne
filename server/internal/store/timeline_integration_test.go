package store

import (
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestPriceTimelineEventTimeAndRecalcIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	modelID := "p6-timeline-" + suffix
	instance, version := registerUsageSource(t, ctx, s, suffix)
	cleanPriceState(t, ctx, s, []string{modelID}, nil, instance, version)

	old := testModel(t, ctx, s, modelID, Billing{Input: price(1), Cached: price(0.5), Output: price(2)})
	if old.BillingState == nil {
		t.Fatal("initial model has no billing state")
	}
	oldRevision := old.BillingState.PriceRevisionID

	before := testEvent(instance, version, modelID, nil, 1000, 100, 500)
	before.OccurredAt = time.Now().UTC()
	ingestOne(t, ctx, s, instance, before)
	cost, revision, _, _ := storedEvent(t, ctx, s, before.EventID)
	if cost == nil || *cost != "0.001950" || revision == nil || *revision != oldRevision {
		t.Fatalf("before event cost/revision = %s/%s, want 0.001950/%s", displayOptional(cost), displayOptional(revision), oldRevision)
	}

	time.Sleep(10 * time.Millisecond)
	changed := old
	changed.Billing.Output = price(4)
	updated, err := s.SaveModel(ctx, changed, false, priceAudit())
	if err != nil {
		t.Fatal(err)
	}
	if updated.BillingState == nil || updated.BillingState.PriceRevisionID == oldRevision {
		t.Fatalf("price change did not append a revision: %+v", updated.BillingState)
	}
	newRevision := updated.BillingState.PriceRevisionID

	after := testEvent(instance, version, modelID, nil, 1000, 100, 500)
	after.OccurredAt = time.Now().UTC()
	ingestOne(t, ctx, s, instance, after)
	cost, revision, _, _ = storedEvent(t, ctx, s, after.EventID)
	if cost == nil || *cost != "0.002950" || revision == nil || *revision != newRevision {
		t.Fatalf("after event cost/revision = %s/%s, want 0.002950/%s", displayOptional(cost), displayOptional(revision), newRevision)
	}

	timeline, err := s.PriceTimeline(ctx, modelID, nil)
	if err != nil {
		t.Fatal(err)
	}
	if timeline.Current == nil || timeline.Current.PriceRevisionID != newRevision {
		t.Fatalf("current segment = %+v, want %s", timeline.Current, newRevision)
	}
	if len(timeline.Segments) < 2 {
		t.Fatalf("timeline history = %d segments, want at least 2", len(timeline.Segments))
	}

	// Simulate a stale row that predates the timeline repair: the historical
	// event was attributed to the new revision and a wrong cost.
	if _, err := s.Pool.Exec(ctx, `update usage_events set cost_usd=9.999,price_revision_id=$2 where event_id=$1`, before.EventID, newRevision); err != nil {
		t.Fatal(err)
	}
	batchID, err := s.EnqueuePricingRecalc(ctx, priceAudit(), "manual", []string{modelID}, false, nil, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	job, err := scanRecalcJob(s.Pool.QueryRow(ctx, "select "+recalcJobColumns+" from pricing_recalc_jobs where batch_id=$1 and model_id=$2", batchID, modelID))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.ProcessRecalcJob(ctx, job); err != nil {
		t.Fatal(err)
	}
	cost, revision, _, _ = storedEvent(t, ctx, s, before.EventID)
	if cost == nil || *cost != "0.001950" || revision == nil || *revision != oldRevision {
		t.Fatalf("recalculated event cost/revision = %s/%s, want 0.001950/%s", displayOptional(cost), displayOptional(revision), oldRevision)
	}

	// The event after the change keeps the new revision and cost.
	cost, revision, _, _ = storedEvent(t, ctx, s, after.EventID)
	if cost == nil || *cost != "0.002950" || revision == nil || *revision != newRevision {
		t.Fatalf("after event cost/revision = %s/%s, want 0.002950/%s", displayOptional(cost), displayOptional(revision), newRevision)
	}

	batch, err := s.RecalcBatch(ctx, batchID)
	if err != nil {
		t.Fatal(err)
	}
	if batch.Status != "completed" || len(batch.Jobs) != 1 || batch.Jobs[0].Updated == 0 {
		t.Fatalf("batch = %+v", batch)
	}
}

func TestSavePriceTimelineSplitsCurrentAndProtectsHistoryIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	modelID := "p6-timeline-write-" + suffix
	instance, version := registerUsageSource(t, ctx, s, suffix)
	cleanPriceState(t, ctx, s, []string{modelID}, nil, instance, version)

	created := testModel(t, ctx, s, modelID, Billing{Input: price(1), Cached: price(0.5), Output: price(2)})
	timeline, err := s.PriceTimeline(ctx, modelID, nil)
	if err != nil {
		t.Fatal(err)
	}
	if timeline.Current == nil {
		t.Fatal("initial timeline has no current segment")
	}
	old := timeline.Current.Billing
	now := time.Now().UTC().Add(time.Millisecond)
	newBilling := old
	newBilling.Output = price(4)
	input := []TimelineSegmentInput{
		{ValidFrom: timeline.Current.ValidFrom, ValidTo: &now, Billing: old},
		{ValidFrom: now, ValidTo: nil, Billing: newBilling},
	}
	updated, err := s.SavePriceTimeline(ctx, modelID, nil, timeline.Version, input, "split now", false, false, priceAudit())
	if err != nil {
		t.Fatal(err)
	}
	if updated.Version != timeline.Version+1 || updated.Current == nil {
		t.Fatalf("updated timeline = %+v", updated)
	}
	if updated.Current.PriceRevisionID == created.BillingState.PriceRevisionID {
		t.Fatalf("new segment reused the historical revision: %+v", updated.Current)
	}
	if updated.Current.Output == nil || *updated.Current.Output != 4 {
		t.Fatalf("current output = %v, want 4", updated.Current.Output)
	}

	// Changing the historical part is rejected even with the current version.
	bad := []TimelineSegmentInput{
		{ValidFrom: updated.Segments[0].ValidFrom, ValidTo: updated.Segments[0].ValidTo, Billing: Billing{Input: price(9), Cached: price(0.5), Output: price(2)}},
		{ValidFrom: updated.Segments[1].ValidFrom, ValidTo: nil, Billing: updated.Segments[1].Billing},
	}
	if _, err := s.SavePriceTimeline(ctx, modelID, nil, updated.Version, bad, "rewrite history", false, false, priceAudit()); !errors.Is(err, ErrTimelineHistory) {
		t.Fatalf("history rewrite = %v, want ErrTimelineHistory", err)
	}

	// A stale version is rejected before any write.
	if _, err := s.SavePriceTimeline(ctx, modelID, nil, timeline.Version, input, "stale", false, false, priceAudit()); !errors.Is(err, ErrTimelineConflict) {
		t.Fatalf("stale version = %v, want ErrTimelineConflict", err)
	}
}

func TestSavePriceTimelineAllowsReorderingFutureStartsIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	modelID := "p6-timeline-order-" + suffix
	instance, version := registerUsageSource(t, ctx, s, suffix)
	cleanPriceState(t, ctx, s, []string{modelID}, nil, instance, version)

	testModel(t, ctx, s, modelID, Billing{Input: price(1), Cached: price(0.5), Output: price(2)})
	timeline, err := s.PriceTimeline(ctx, modelID, nil)
	if err != nil {
		t.Fatal(err)
	}
	if timeline.Current == nil {
		t.Fatal("initial timeline has no current segment")
	}
	baseStart := timeline.Current.ValidFrom
	baseBilling := timeline.Current.Billing
	firstFuture := time.Now().UTC().Add(time.Minute).Truncate(time.Microsecond)
	secondFuture := firstFuture.Add(time.Hour)
	billingB := Billing{Input: price(1), Cached: price(0.5), Output: price(4)}
	billingC := Billing{Input: price(1), Cached: price(0.5), Output: price(5)}

	first, err := s.SavePriceTimeline(ctx, modelID, nil, timeline.Version, []TimelineSegmentInput{
		{ValidFrom: baseStart, Billing: baseBilling},
		{ValidFrom: firstFuture, Billing: billingB},
		{ValidFrom: secondFuture, Billing: billingC},
	}, "three prices", false, false, priceAudit())
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Segments) != 3 {
		t.Fatalf("segments = %d, want 3", len(first.Segments))
	}

	// Move the second price to the right of the third by changing only its
	// start. The server sorts by start and derives every end from the next
	// start, so the prices reorder without any explicit end values.
	reorderedStart := secondFuture.Add(time.Hour)
	reordered, err := s.SavePriceTimeline(ctx, modelID, nil, first.Version, []TimelineSegmentInput{
		{ValidFrom: baseStart, Billing: baseBilling},
		{ValidFrom: reorderedStart, Billing: billingB},
		{ValidFrom: secondFuture, Billing: billingC},
	}, "reorder future prices", false, false, priceAudit())
	if err != nil {
		t.Fatal(err)
	}
	if len(reordered.Segments) != 3 {
		t.Fatalf("reordered segments = %d, want 3", len(reordered.Segments))
	}
	if !reordered.Segments[1].ValidFrom.Equal(secondFuture) {
		t.Fatalf("second segment start = %s, want %s", reordered.Segments[1].ValidFrom, secondFuture)
	}
	if !reordered.Segments[2].ValidFrom.Equal(reorderedStart) {
		t.Fatalf("third segment start = %s, want %s", reordered.Segments[2].ValidFrom, reorderedStart)
	}
	if reordered.Segments[1].Output == nil || *reordered.Segments[1].Output != 5 {
		t.Fatalf("second price output = %v, want the former third price 5", reordered.Segments[1].Output)
	}
	if reordered.Segments[2].Output == nil || *reordered.Segments[2].Output != 4 {
		t.Fatalf("third price output = %v, want the former second price 4", reordered.Segments[2].Output)
	}
}

func TestSavePriceTimelineConfirmedHistoryRewritesAndForcesRecalcIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	modelID := "p6-timeline-history-" + suffix
	instance, version := registerUsageSource(t, ctx, s, suffix)
	cleanPriceState(t, ctx, s, []string{modelID}, nil, instance, version)

	created := testModel(t, ctx, s, modelID, Billing{Input: price(1), Cached: price(0.5), Output: price(2)})
	timeline, err := s.PriceTimeline(ctx, modelID, nil)
	if err != nil {
		t.Fatal(err)
	}
	if timeline.Current == nil {
		t.Fatal("initial timeline has no current segment")
	}
	newStart := timeline.Current.ValidFrom.Add(-time.Hour).Truncate(time.Microsecond)
	input := []TimelineSegmentInput{{ValidFrom: newStart, Billing: timeline.Current.Billing}}

	if _, err := s.SavePriceTimeline(ctx, modelID, nil, timeline.Version, input, "rewrite history", false, false, priceAudit()); !errors.Is(err, ErrTimelineHistory) {
		t.Fatalf("unconfirmed history rewrite = %v, want ErrTimelineHistory", err)
	}
	updated, err := s.SavePriceTimeline(ctx, modelID, nil, timeline.Version, input, "rewrite history", false, true, priceAudit())
	if err != nil {
		t.Fatal(err)
	}
	if len(updated.Segments) != 1 || !updated.Segments[0].ValidFrom.Equal(newStart) {
		t.Fatalf("updated timeline = %+v, want start %s", updated.Segments, newStart)
	}

	var force bool
	if err := s.Pool.QueryRow(ctx, `select b.force from pricing_recalc_batches b
join pricing_recalc_jobs j on j.batch_id=b.id where j.model_id=$1
order by b.created_at desc limit 1`, modelID).Scan(&force); err != nil {
		t.Fatal(err)
	}
	if !force {
		t.Fatal("confirmed history rewrite must enqueue a forced recalc batch")
	}

	// A later ordinary price save coalesces the queued forced job. The
	// replacement must inherit both force and the earlier rewrite range.
	normal := created
	normal.Billing.Output = price(6)
	if _, err := s.SaveModel(ctx, normal, false, priceAudit()); err != nil {
		t.Fatal(err)
	}
	rows, err := s.Pool.Query(ctx, `select j.id::text,b.origin,j.status,j.force,b.force,j.from_at,j.created_at from pricing_recalc_jobs j
join pricing_recalc_batches b on b.id=j.batch_id where j.model_id=$1 order by j.created_at`, modelID)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var id, origin, status string
		var jobForce, batchForce bool
		var fromAt *time.Time
		var createdAt time.Time
		if err := rows.Scan(&id, &origin, &status, &jobForce, &batchForce, &fromAt, &createdAt); err != nil {
			t.Fatal(err)
		}
		t.Logf("recalc job id=%s origin=%s status=%s force=%v batch_force=%v from=%v created=%v", id, origin, status, jobForce, batchForce, fromAt, createdAt)
	}
	rows.Close()
	var coalescedForce bool
	var coalescedFrom *time.Time
	if err := s.Pool.QueryRow(ctx, `select b.force,j.from_at from pricing_recalc_batches b
join pricing_recalc_jobs j on j.batch_id=b.id where j.model_id=$1 and j.status='queued'
order by j.created_at desc limit 1`, modelID).Scan(&coalescedForce, &coalescedFrom); err != nil {
		t.Fatal(err)
	}
	if !coalescedForce {
		t.Fatal("coalescing a forced recalc with a normal save dropped force")
	}
	if coalescedFrom == nil || coalescedFrom.After(newStart) {
		t.Fatalf("coalesced recalc from = %v, want %v or earlier", coalescedFrom, newStart)
	}
}

func TestPriceTimelineNoOpAndLockOnlyDoNotPublishIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	modelID := "p6-timeline-noop-" + suffix
	instance, version := registerUsageSource(t, ctx, s, suffix)
	cleanPriceState(t, ctx, s, []string{modelID}, nil, instance, version)

	testModel(t, ctx, s, modelID, Billing{Input: price(1), Cached: price(0.5), Output: price(2)})
	timeline, err := s.PriceTimeline(ctx, modelID, nil)
	if err != nil {
		t.Fatal(err)
	}
	if timeline.Current == nil {
		t.Fatal("initial timeline has no current segment")
	}
	input := make([]TimelineSegmentInput, 0, len(timeline.Segments))
	for _, seg := range timeline.Segments {
		input = append(input, TimelineSegmentInput{ValidFrom: seg.ValidFrom, Locked: seg.Locked, Billing: seg.Billing})
	}
	same, err := s.SavePriceTimeline(ctx, modelID, nil, timeline.Version, input, "noop", false, false, priceAudit())
	if err != nil {
		t.Fatal(err)
	}
	if same.Version != timeline.Version {
		t.Fatalf("no-op published version %d, want %d", same.Version, timeline.Version)
	}

	for i := range input {
		input[i].Locked = !input[i].Locked
	}
	locked, err := s.SavePriceTimeline(ctx, modelID, nil, timeline.Version, input, "lock only", true, false, priceAudit())
	if err != nil {
		t.Fatal(err)
	}
	if locked.Version != timeline.Version {
		t.Fatalf("lock-only published version %d, want %d", locked.Version, timeline.Version)
	}
	if locked.Current == nil || locked.Current.Locked != !timeline.Current.Locked {
		t.Fatalf("lock-only current = %+v", locked.Current)
	}
}
