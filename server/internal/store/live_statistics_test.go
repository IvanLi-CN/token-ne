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
	}{
		{"mid-hour boundary", base, cutoff},
		{"hour-aligned boundary", aligned, cutoff},
		{"cutoff inside boundary hour", base, time.Date(2026, 12, 21, 10, 45, 0, 0, time.UTC)},
		{"cutoff before window", base, time.Date(2026, 12, 21, 9, 0, 0, 0, time.UTC)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := rawBoundaryEnd(tc.from, tc.cutoff); !got.Equal(tc.from) {
				t.Fatalf("rawBoundaryEnd(%s, %s) = %s, want %s", tc.from, tc.cutoff, got, tc.from)
			}
		})
	}
}

func TestAffinityKeyArraysNormalizesPromptKeys(t *testing.T) {
	downstream, prompts, nullPrompts := affinityKeyArrays([]AffinityKey{
		{DownstreamKeyID: "d1", PromptCacheKey: "  p1  "},
		{DownstreamKeyID: "", PromptCacheKey: " p2 "},
	})
	if len(downstream) != 1 || downstream[0] != "d1" || prompts[0] != "p1" {
		t.Fatalf("downstream = %v, prompts = %v", downstream, prompts)
	}
	if len(nullPrompts) != 1 || nullPrompts[0] != "p2" {
		t.Fatalf("null prompts = %v", nullPrompts)
	}
}
