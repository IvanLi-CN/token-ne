package store

import (
	"testing"
	"time"
)

func TestDeriveStartOnlySegmentsPreservesExplicitGap(t *testing.T) {
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	gapEnd := start.Add(time.Hour)
	next := start.Add(3 * time.Hour)
	in := []TimelineSegmentInput{
		{ValidFrom: start, ValidTo: &gapEnd, Billing: Billing{Input: ptr(1.0)}},
		{ValidFrom: next, Billing: Billing{Input: ptr(2.0)}},
	}
	out, err := deriveStartOnlySegments(in)
	if err != nil {
		t.Fatal(err)
	}
	if len(out) != 2 || out[0].ValidTo == nil || !out[0].ValidTo.Equal(gapEnd) {
		t.Fatalf("explicit gap end lost: %+v", out)
	}
	if out[1].ValidTo != nil {
		t.Fatalf("last segment must stay open: %+v", out[1])
	}
}

func TestDeriveStartOnlySegmentsInfersMissingEnds(t *testing.T) {
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	next := start.Add(time.Hour)
	in := []TimelineSegmentInput{
		{ValidFrom: start, Billing: Billing{Input: ptr(1.0)}},
		{ValidFrom: next, Billing: Billing{Input: ptr(2.0)}},
	}
	out, err := deriveStartOnlySegments(in)
	if err != nil {
		t.Fatal(err)
	}
	if out[0].ValidTo == nil || !out[0].ValidTo.Equal(next) {
		t.Fatalf("derived end = %+v", out[0].ValidTo)
	}
}

func TestDeriveStartOnlySegmentsPreservesFinalExplicitEnd(t *testing.T) {
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	end := start.Add(2 * time.Hour)
	out, err := deriveStartOnlySegments([]TimelineSegmentInput{{
		ValidFrom: start, ValidTo: &end, Billing: Billing{Input: ptr(1.0)},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if len(out) != 1 || out[0].ValidTo == nil || !out[0].ValidTo.Equal(end) {
		t.Fatalf("explicit final end lost: %+v", out)
	}
}

func TestSplitReusableSegmentPreservesRawRevisionBoundaries(t *testing.T) {
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	mid := start.Add(time.Hour)
	end := start.Add(2 * time.Hour)
	billing := Billing{Input: ptr(1.0)}
	existing := []TimelineSegment{
		{ValidFrom: start, ValidTo: &mid, PriceRevisionID: "r1", Billing: billing},
		{ValidFrom: mid, ValidTo: &end, PriceRevisionID: "r2", Billing: billing},
	}
	out := splitReusableSegment(TimelineSegmentInput{ValidFrom: start, ValidTo: &end, Billing: billing}, existing)
	if len(out) != 2 {
		t.Fatalf("split = %+v, want two raw intervals", out)
	}
	if out[0].ValidTo == nil || !out[0].ValidTo.Equal(mid) || !out[1].ValidFrom.Equal(mid) {
		t.Fatalf("split boundaries = %+v", out)
	}

	changed := billing
	changed.Output = ptr(2.0)
	if got := splitReusableSegment(TimelineSegmentInput{ValidFrom: start, ValidTo: &end, Billing: changed}, existing); len(got) != 1 {
		t.Fatalf("changed billing split = %+v, want one interval", got)
	}
}
