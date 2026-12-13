package store

import (
	"testing"
	"time"
)

// A business offset of +05:30 puts local midnight at 18:30Z, so the rollup hour
// holding From starts at 18:00Z and belongs to the previous local day. The grid
// has to reach back to that day or the point carrying the window's first half
// hour disappears from the trend while the summary still counts it.
func TestDayGridFromKeepsTheStraddlingDay(t *testing.T) {
	from := time.Date(2026, 9, 14, 18, 30, 0, 0, time.UTC)
	straddling := []UsagePoint{{Bucket: time.Date(2026, 9, 13, 18, 30, 0, 0, time.UTC)}}
	if got := dayGridFrom(straddling, from); !got.Equal(time.Date(2026, 9, 14, 18, 0, 0, 0, time.UTC)) {
		t.Fatalf("dayGridFrom = %s, want the hour holding from", got)
	}
	// No point before from: the grid stays exactly at the requested start, so a
	// whole-hour offset never grows an extra day.
	if got := dayGridFrom(nil, from); !got.Equal(from) {
		t.Fatalf("dayGridFrom(no points) = %s, want %s", got, from)
	}
	inside := []UsagePoint{{Bucket: time.Date(2026, 9, 14, 18, 30, 0, 0, time.UTC)}}
	if got := dayGridFrom(inside, from); !got.Equal(from) {
		t.Fatalf("dayGridFrom(point at from's day) = %s, want %s", got, from)
	}
}

// The widened grid must actually emit the straddling point instead of a zero.
func TestFillUsageDayBucketsEmitsTheStraddlingDay(t *testing.T) {
	from := time.Date(2026, 9, 14, 18, 30, 0, 0, time.UTC)
	to := from.Add(48 * time.Hour)
	straddling := UsagePoint{Bucket: time.Date(2026, 9, 13, 18, 30, 0, 0, time.UTC)}
	straddling.Requests = 7
	r := UsageRange{From: dayGridFrom([]UsagePoint{straddling}, from), To: to, Timezone: "Asia/Kolkata"}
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
