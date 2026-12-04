package store

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
)

// 1d buckets start at the business-zone local midnight, not a UTC multiple.
func TestUsageTimeseriesDayBucketsFollowTimezoneIntegration(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	repo, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer repo.Close()

	source := "timeseries-test-" + uuid.NewString()[:8]
	eventID := uuid.NewString()
	// 2026-12-03T20:00Z is 2026-12-04 04:00 in Asia/Shanghai.
	occurred := time.Date(2026, 12, 3, 20, 0, 0, 0, time.UTC)
	if _, err = repo.Pool.Exec(ctx, `insert into usage_events
 (event_id,request_id,occurred_at,source,external_id,outcome,attempt_count,input_tokens,total_tokens)
 values($1,$2,$3,$4,$5,'success',0,1000,1060)`, eventID, "ts-"+eventID[:8], occurred, source, "ext-"+eventID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, done := context.WithTimeout(context.Background(), 10*time.Second)
		defer done()
		_, _ = repo.Pool.Exec(cleanup, `delete from usage_events where event_id=$1`, eventID)
	})

	window := UsageRange{From: occurred.Add(-12 * time.Hour), To: occurred.Add(12 * time.Hour), Source: &source}
	points, err := repo.UsageTimeseries(ctx, UsageRange{From: window.From, To: window.To, Source: window.Source, Timezone: "Asia/Shanghai"}, "1d")
	if err != nil {
		t.Fatal(err)
	}
	if len(points) != 1 {
		t.Fatalf("points = %d, want 1", len(points))
	}
	if want := time.Date(2026, 12, 4, 0, 0, 0, 0, time.FixedZone("CST", 8*3600)); !points[0].Bucket.Equal(want) {
		t.Fatalf("bucket = %s, want %s", points[0].Bucket.UTC(), want.UTC())
	}
	utcPoints, err := repo.UsageTimeseries(ctx, window, "1d")
	if err != nil {
		t.Fatal(err)
	}
	if len(utcPoints) != 1 {
		t.Fatalf("UTC points = %d, want 1", len(utcPoints))
	}
	if want := time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC); !utcPoints[0].Bucket.Equal(want) {
		t.Fatalf("UTC bucket = %s, want %s", utcPoints[0].Bucket.UTC(), want)
	}
}
