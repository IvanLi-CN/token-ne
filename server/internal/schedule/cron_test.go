package schedule

import (
	"testing"
	"time"
)

func TestNextFiveField(t *testing.T) {
	base := time.Date(2026, 12, 1, 10, 7, 0, 0, time.UTC)
	cases := []struct {
		expr string
		want time.Time
	}{
		{"*/5 * * * *", time.Date(2026, 12, 1, 10, 10, 0, 0, time.UTC)},
		{"0 * * * *", time.Date(2026, 12, 1, 11, 0, 0, 0, time.UTC)},
		{"0 3 * * *", time.Date(2026, 12, 2, 3, 0, 0, 0, time.UTC)},
		{"0 0 1 * *", time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)},
		{"0 0 * * MON", time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)},
		{"0 0 */1 * MON", time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)},
		{"0 0 1 JAN *", time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)},
		{"@hourly", time.Date(2026, 12, 1, 11, 0, 0, 0, time.UTC)},
	}
	for _, tc := range cases {
		got, err := Next(tc.expr, base)
		if err != nil {
			t.Fatalf("%s: %v", tc.expr, err)
		}
		if !got.Equal(tc.want) {
			t.Fatalf("%s: got %s want %s", tc.expr, got, tc.want)
		}
	}
}

func TestNextDayOfWeekAndDayOfMonthAreOr(t *testing.T) {
	base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	got, err := Next("0 0 15 * MON", base)
	if err != nil {
		t.Fatal(err)
	}
	// 2026-12-07 is the first Monday; day 15 is later.
	if got.Day() != 7 {
		t.Fatalf("got %s, want first Monday before day 15", got)
	}
}

func TestRejectsInvalidCron(t *testing.T) {
	for _, expr := range []string{"", "* * * *", "61 * * * *", "*/0 * * * *", "0 0 32 * *", "0 0 * 13 *", "0 0 * * 8", "0 0 31 2 *", "nope"} {
		if err := Validate(expr); err == nil {
			t.Fatalf("%q accepted", expr)
		}
	}
}

func TestIntervalAndLegacyMapping(t *testing.T) {
	now := time.Date(2026, 12, 1, 10, 7, 0, 0, time.UTC)
	if got := IntervalSeconds("*/5 * * * *", now); got != 300 {
		t.Fatalf("5-minute interval = %d", got)
	}
	if got := IntervalSeconds("* * * * *", now); got != 300 {
		t.Fatalf("per-minute compatibility interval = %d", got)
	}
	if got := IntervalSeconds("0 3 * * *", now); got != 86400 {
		t.Fatalf("daily interval = %d", got)
	}
	if got := IntervalSeconds("0 0 1,4,28 * *", time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC)); got != 86400 {
		t.Fatalf("minimum gap interval = %d", got)
	}
	for seconds, want := range map[int]string{300: "*/5 * * * *", 3600: "0 * * * *", 21600: "0 */6 * * *", 86400: "0 0 * * *", 604800: "0 0 * * 0"} {
		got, ok := CronFromInterval(seconds)
		if !ok || got != want {
			t.Fatalf("%d -> %q, %v want %q", seconds, got, ok, want)
		}
	}
	if _, ok := CronFromInterval(301); ok {
		t.Fatal("non-minute interval mapped")
	}
}

func TestNextStarredStepDayFieldsRequireAnd(t *testing.T) {
	base := time.Date(2026, 12, 8, 10, 7, 0, 0, time.UTC)
	got, err := Next("0 0 */2 * MON", base)
	if err != nil {
		t.Fatal(err)
	}
	if want := time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC); !got.Equal(want) {
		t.Fatalf("got %s want %s", got, want)
	}
}
