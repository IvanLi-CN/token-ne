package store

import (
	"testing"
	"time"
)

func testTime() time.Time { return time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC) }

func TestEvaluateRecalcEventsKeepsExpectedRevisionForUnpriceableUsage(t *testing.T) {
	global := TimelineState{Raw: []TimelineSegment{{
		ValidFrom:       testTime(),
		PriceRevisionID: "rev-1",
		Input:           ptr(1.0),
		Output:          ptr(2.0),
	}}}
	events := []recalcEvent{{
		ID:              "00000000-0000-0000-0000-000000000001",
		OccurredAt:      testTime(),
		Cost:            ptr("0.001"),
		PriceRevisionID: nil,
		Input:           ptr(int64(10)),
		Output:          ptr(int64(10)),
		// TextInput/TextOutput are deliberately nil: the usage is unpriceable.
	}}
	updates, touched, unknown := evaluateRecalcEvents(events, global, nil, false, map[string]*RecalcSegment{})
	if unknown != 0 || len(touched) != 0 || len(updates) != 1 {
		t.Fatalf("updates=%+v touched=%v unknown=%d", updates, touched, unknown)
	}
	if updates[0].Cost != nil || updates[0].Revision == nil || *updates[0].Revision != "rev-1" {
		t.Fatalf("unpriceable update = %+v", updates[0])
	}
}

func TestEvaluateRecalcEventsClearsGapOnlyWhenForced(t *testing.T) {
	events := []recalcEvent{{
		ID:              "00000000-0000-0000-0000-000000000002",
		OccurredAt:      testTime(),
		Cost:            ptr("0.001"),
		PriceRevisionID: ptr("old-revision"),
		Input:           ptr(int64(10)),
		Output:          ptr(int64(10)),
		TextInput:       ptr(int64(10)),
		TextOutput:      ptr(int64(10)),
	}}
	updates, _, _ := evaluateRecalcEvents(events, TimelineState{}, nil, false, map[string]*RecalcSegment{})
	if len(updates) != 0 {
		t.Fatalf("non-forced gap updates = %+v", updates)
	}
	updates, _, _ = evaluateRecalcEvents(events, TimelineState{}, nil, true, map[string]*RecalcSegment{})
	if len(updates) != 1 || updates[0].Cost != nil || updates[0].Revision != nil {
		t.Fatalf("forced gap updates = %+v", updates)
	}
}

func TestEvaluateRecalcEventsSkipsAlreadyUnknown(t *testing.T) {
	global := TimelineState{Raw: []TimelineSegment{{
		ValidFrom:       testTime(),
		PriceRevisionID: "rev-1",
		Input:           ptr(1.0),
		Output:          ptr(2.0),
	}}}
	events := []recalcEvent{{
		ID:              "00000000-0000-0000-0000-000000000003",
		OccurredAt:      testTime(),
		PriceRevisionID: ptr("rev-1"),
		Input:           ptr(int64(10)),
		Output:          ptr(int64(10)),
	}}
	updates, _, unknown := evaluateRecalcEvents(events, global, nil, false, map[string]*RecalcSegment{})
	if unknown != 1 || len(updates) != 0 {
		t.Fatalf("unknown=%d updates=%+v", unknown, updates)
	}
}

func TestMergeOptionalBillingKeepsGapDimensions(t *testing.T) {
	current := Billing{Input: ptr(1.0), Cached: ptr(0.5), Output: ptr(2.0), CacheWrite: ptr(3.0), AudioIn: ptr(4.0)}
	incoming := Billing{Input: ptr(9.0), Cached: ptr(8.0), Output: ptr(7.0)}
	merged := mergeOptionalBilling(current, incoming)
	if merged.Input == nil || *merged.Input != 9 || merged.CacheWrite == nil || *merged.CacheWrite != 3 || merged.AudioIn == nil || *merged.AudioIn != 4 {
		t.Fatalf("merged billing = %+v", merged)
	}
}
