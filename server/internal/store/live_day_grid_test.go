package store

import (
	"testing"
	"time"
)

// The live 1d series has the same rollup-boundary rule as the usage trend:
// a point attributed to the local day before From must lead the grid instead
// of being dropped when the business offset is not a whole hour.
func TestFillLiveDayBucketsKeepsLeadingStraddlingDay(t *testing.T) {
	from := time.Date(2026, 9, 14, 18, 40, 0, 0, time.UTC) // 00:10 IST
	to := from.Add(48 * time.Hour)
	straddling := LiveSeriesPoint{Bucket: time.Date(2026, 9, 13, 18, 30, 0, 0, time.UTC)}
	straddling.Requests = 7
	got, err := fillLiveDayBuckets([]LiveSeriesPoint{straddling}, UsageRange{From: from, To: to, Timezone: "Asia/Kolkata"})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) == 0 || !got[0].Bucket.Equal(straddling.Bucket) || got[0].Requests != 7 {
		t.Fatalf("first bucket = %+v, want the straddling day with 7 requests", got)
	}
}
