package store

import (
	"testing"
	"time"
)

// A business offset of +05:30 puts local midnight at 18:30Z, so the rollup hour
// A business offset of +05:30 puts local midnight at 18:30Z. A rollup bucket is
// attributed to the local day of its start, so the hour holding From can belong
// to the previous local day and must still appear in the trend.
func TestFillUsageDayBucketsLeadsWithTheStraddlingDay(t *testing.T) {
	from := time.Date(2026, 9, 14, 18, 40, 0, 0, time.UTC) // 00:10 IST
	to := from.Add(48 * time.Hour)
	straddling := UsagePoint{Bucket: time.Date(2026, 9, 13, 18, 30, 0, 0, time.UTC)}
	straddling.Requests = 7
	r := UsageRange{From: from, To: to, Timezone: "Asia/Kolkata"}
	got, err := fillUsageDayBuckets([]UsagePoint{straddling}, r)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) == 0 || !got[0].Bucket.Equal(straddling.Bucket) || got[0].Requests != 7 {
		t.Fatalf("first bucket = %+v, want the straddling day with 7 requests", got)
	}
}

// A point in From's own local day has a midnight before a mid-day From, but the
// grid must not reach back a day for it: doing so fabricates an empty leading
// day outside [from,to) whenever the offset is not a whole hour.
func TestFillUsageDayBucketsDoesNotInventADay(t *testing.T) {
	from := time.Date(2026, 9, 14, 18, 40, 0, 0, time.UTC) // 00:10 IST on the 15th
	to := from.Add(24 * time.Hour)
	sameDay := UsagePoint{Bucket: time.Date(2026, 9, 14, 18, 30, 0, 0, time.UTC)} // IST midnight, the 15th
	sameDay.Requests = 3
	r := UsageRange{From: from, To: to, Timezone: "Asia/Kolkata"}
	got, err := fillUsageDayBuckets([]UsagePoint{sameDay}, r)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) == 0 || !got[0].Bucket.Equal(sameDay.Bucket) || got[0].Requests != 3 {
		t.Fatalf("first bucket = %+v, want the point in from's own local day", got)
	}
	for _, p := range got {
		if p.Bucket.Before(sameDay.Bucket) {
			t.Fatalf("grid invented the earlier day %s", p.Bucket)
		}
	}
}

// The straddling point must be emitted instead of a zero.
func TestFillUsageDayBucketsEmitsTheStraddlingDay(t *testing.T) {
	from := time.Date(2026, 9, 14, 18, 30, 0, 0, time.UTC)
	to := from.Add(48 * time.Hour)
	straddling := UsagePoint{Bucket: time.Date(2026, 9, 13, 18, 30, 0, 0, time.UTC)}
	straddling.Requests = 7
	r := UsageRange{From: from, To: to, Timezone: "Asia/Kolkata"}
	got, err := fillUsageDayBuckets([]UsagePoint{straddling}, r)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) == 0 || !got[0].Bucket.Equal(straddling.Bucket) || got[0].Requests != 7 {
		t.Fatalf("first bucket = %+v, want the straddling day with 7 requests", got)
	}
}

// The 5m interval has no rollup representation, so the only question is whether
// raw rows still cover the window. They reach to the minute-accurate line, not
// to the rounded rollup boundary, so a window inside the straddling hour is
// servable and must not be refused.
func TestFiveMinuteIsRawUsesTheMinuteLine(t *testing.T) {
	now := time.Date(2026, 12, 13, 10, 37, 0, 0, time.UTC)
	raw := RawCutoff(now, 30)               // 2026-11-13 10:37Z
	rounded := RollupCutoff(now, 30)        // 2026-11-13 11:00Z
	straddling := rounded.Add(-time.Minute) // 10:59Z, still complete
	cases := []struct {
		name string
		from time.Time
		want bool
	}{
		{"at the raw cutoff", raw, true},
		{"inside the straddling hour", straddling, true},
		{"at the rounded boundary", rounded, true},
		{"one nanosecond below the raw cutoff", raw.Add(-time.Nanosecond), false},
	}
	for _, c := range cases {
		if got := fiveMinuteIsRaw(c.from, now, 30); got != c.want {
			t.Fatalf("%s: fiveMinuteIsRaw(%s) = %v, want %v", c.name, c.from, got, c.want)
		}
	}
	// Zero days means the documented 30-day default, not "no retention".
	if !fiveMinuteIsRaw(raw, now, 0) || fiveMinuteIsRaw(raw.Add(-time.Second), now, 0) {
		t.Fatal("zero days did not fall back to the 30-day default")
	}
}
