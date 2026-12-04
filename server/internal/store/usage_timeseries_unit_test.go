package store

import (
	"testing"
	"time"
)

func TestDayBucketStartsFollowDST(t *testing.T) {
	loc, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	days := dayBucketStarts(
		time.Date(2026, 3, 7, 12, 0, 0, 0, time.UTC),
		time.Date(2026, 3, 9, 12, 0, 0, 0, time.UTC),
		loc,
	)
	if len(days) != 3 {
		t.Fatalf("days = %d, want 3", len(days))
	}
	if gap := days[1].Sub(days[0]); gap != 24*time.Hour {
		t.Fatalf("normal day = %s, want 24h", gap)
	}
	if gap := days[2].Sub(days[1]); gap != 23*time.Hour {
		t.Fatalf("spring-forward day = %s, want 23h", gap)
	}
}

func TestFillUsageDayBucketsAddsIdleDays(t *testing.T) {
	from := time.Date(2026, 12, 2, 20, 0, 0, 0, time.UTC) // 2026-12-03 04:00 +08
	to := time.Date(2026, 12, 4, 4, 0, 0, 0, time.UTC)    // 2026-12-04 12:00 +08
	points := []UsagePoint{{Bucket: time.Date(2026, 12, 3, 16, 0, 0, 0, time.UTC)}}
	points[0].Requests = 2
	filled, err := fillUsageDayBuckets(points, UsageRange{From: from, To: to, Timezone: "Asia/Shanghai"})
	if err != nil {
		t.Fatal(err)
	}
	if len(filled) != 2 {
		t.Fatalf("points = %d, want 2", len(filled))
	}
	if filled[0].Requests != 0 || filled[1].Requests != 2 {
		t.Fatalf("requests = %d,%d, want 0,2", filled[0].Requests, filled[1].Requests)
	}
	if want := time.Date(2026, 12, 2, 16, 0, 0, 0, time.UTC); !filled[0].Bucket.Equal(want) {
		t.Fatalf("first bucket = %s, want %s", filled[0].Bucket.UTC(), want)
	}
}
