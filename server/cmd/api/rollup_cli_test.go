package main

import (
	"testing"
	"time"
)

// The rebuild floor decides which hours a manual backfill may overwrite. Three
// states reach it, and only one of them may start at the hour holding the
// oldest surviving row.
func TestRebuildFloor(t *testing.T) {
	now := time.Date(2026, 12, 13, 8, 47, 0, 0, time.UTC)
	const days = 30
	pruneLine := now.AddDate(0, 0, -days) // 2026-11-13 08:47
	cases := []struct {
		name   string
		oldest time.Time
		want   time.Time
	}{
		{
			// The gateway history simply starts mid-hour, weeks above the prune
			// line: nothing was deleted from that hour, so rebuilding it is the
			// only way its requests ever reach the rollup.
			name:   "history starts above the prune line",
			oldest: time.Date(2026, 11, 22, 12, 26, 0, 0, time.UTC),
			want:   time.Date(2026, 11, 22, 12, 0, 0, 0, time.UTC),
		},
		{
			// The oldest row sits just past the minute-accurate prune line, so
			// its hour was cut in the middle. Rebuilding it would replace the
			// complete bucket with the surviving fragment.
			name:   "oldest row holds the prune line",
			oldest: pruneLine.Add(9 * time.Minute),
			want:   time.Date(2026, 11, 13, 9, 0, 0, 0, time.UTC),
		},
		{
			// A replayed event drags the oldest row far below the frontier; the
			// prune line still wins.
			name:   "replayed row below the frontier",
			oldest: now.AddDate(0, 0, -45),
			want:   time.Date(2026, 11, 13, 9, 0, 0, 0, time.UTC),
		},
		{
			// An oldest row exactly on the prune line is the same hour, still
			// cut, so the next whole hour wins.
			name:   "oldest row exactly on the prune line",
			oldest: pruneLine,
			want:   time.Date(2026, 11, 13, 9, 0, 0, 0, time.UTC),
		},
	}
	for _, c := range cases {
		if got := rebuildFloor(c.oldest, now, days); !got.Equal(c.want) {
			t.Fatalf("%s: rebuildFloor(%s) = %s, want %s", c.name, c.oldest, got, c.want)
		}
	}
}
