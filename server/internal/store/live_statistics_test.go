package store

import (
	"testing"
	"time"
)

func TestRawBoundaryEnd(t *testing.T) {
	base := time.Date(2026, 12, 21, 10, 30, 0, 0, time.UTC)
	aligned := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	cutoff := time.Date(2026, 12, 21, 11, 0, 0, 0, time.UTC)
	cases := []struct {
		name   string
		from   time.Time
		cutoff time.Time
		want   time.Time
	}{
		{"mid-hour boundary is raw", base, cutoff, time.Date(2026, 12, 21, 11, 0, 0, 0, time.UTC)},
		{"hour-aligned boundary stays rollup", aligned, cutoff, aligned},
		{"cutoff inside boundary hour", base, time.Date(2026, 12, 21, 10, 45, 0, 0, time.UTC), time.Date(2026, 12, 21, 10, 45, 0, 0, time.UTC)},
		{"cutoff before window", base, time.Date(2026, 12, 21, 9, 0, 0, 0, time.UTC), time.Date(2026, 12, 21, 9, 0, 0, 0, time.UTC)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := rawBoundaryEnd(tc.from, tc.cutoff); !got.Equal(tc.want) {
				t.Fatalf("rawBoundaryEnd(%s, %s) = %s, want %s", tc.from, tc.cutoff, got, tc.want)
			}
		})
	}
}
