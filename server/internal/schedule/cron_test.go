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
		got, err := Next(tc.expr, base, time.UTC)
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
	got, err := Next("0 0 15 * MON", base, time.UTC)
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
		if err := Validate(expr, time.UTC); err == nil {
			t.Fatalf("%q accepted", expr)
		}
	}
}

func TestIntervalAndLegacyMapping(t *testing.T) {
	now := time.Date(2026, 12, 1, 10, 7, 0, 0, time.UTC)
	if got := IntervalSeconds("*/5 * * * *", now, time.UTC); got != 300 {
		t.Fatalf("5-minute interval = %d", got)
	}
	if got := IntervalSeconds("* * * * *", now, time.UTC); got != 300 {
		t.Fatalf("per-minute compatibility interval = %d", got)
	}
	if got := IntervalSeconds("0 3 * * *", now, time.UTC); got != 86400 {
		t.Fatalf("daily interval = %d", got)
	}
	if got := IntervalSeconds("0 0 1,4,28 * *", time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC), time.UTC); got != 86400 {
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
	got, err := Next("0 0 */2 * MON", base, time.UTC)
	if err != nil {
		t.Fatal(err)
	}
	if want := time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC); !got.Equal(want) {
		t.Fatalf("got %s want %s", got, want)
	}
}

func TestNextUsesBusinessTimezoneWallClock(t *testing.T) {
	loc, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	base := time.Date(2026, 12, 1, 10, 7, 0, 0, time.UTC) // 18:07 local
	got, err := Next("0 3 * * *", base, loc)
	if err != nil {
		t.Fatal(err)
	}
	if want := time.Date(2026, 12, 2, 3, 0, 0, 0, loc); !got.Equal(want) {
		t.Fatalf("got %s want %s", got, want)
	}
}

func TestNextSkipsNonexistentLocalMinute(t *testing.T) {
	loc, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	base := time.Date(2026, 3, 8, 0, 0, 0, 0, loc)
	got, err := Next("30 2 * * *", base, loc)
	if err != nil {
		t.Fatal(err)
	}
	// 2026-03-08 02:30 does not exist; the day is skipped, not shifted to 03:30.
	if want := time.Date(2026, 3, 9, 2, 30, 0, 0, loc); !got.Equal(want) {
		t.Fatalf("got %s want %s", got, want)
	}
}

func TestNextRunsAmbiguousLocalMinuteOnce(t *testing.T) {
	loc, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	first := time.Date(2026, 11, 1, 1, 30, 0, 0, loc) // EDT occurrence
	got, err := Next("30 1 * * *", first.Add(time.Second), loc)
	if err != nil {
		t.Fatal(err)
	}
	// The EST repeat at 06:30Z must not fire a second time.
	if want := time.Date(2026, 11, 2, 1, 30, 0, 0, loc); !got.Equal(want) {
		t.Fatalf("got %s want %s", got, want)
	}
}

func TestIntervalSecondsIsIndependentOfDSTAndSaveDate(t *testing.T) {
	loc, err := time.LoadLocation("Europe/Berlin")
	if err != nil {
		t.Fatal(err)
	}
	for _, now := range []time.Time{
		time.Date(2026, 3, 20, 12, 0, 0, 0, time.UTC),
		time.Date(2026, 10, 20, 12, 0, 0, 0, time.UTC),
	} {
		if got := IntervalSeconds("0 3 * * *", now, loc); got != 86400 {
			t.Fatalf("daily interval near DST = %d, want 86400", got)
		}
	}
}

func TestNextUsesEarlierOccurrenceWhenGoPicksLater(t *testing.T) {
	loc, err := time.LoadLocation("Europe/Berlin")
	if err != nil {
		t.Fatal(err)
	}
	// Go's time.Date returns the CET occurrence (01:30Z) for this ambiguous
	// minute; the first occurrence is 00:30Z CEST.
	base := time.Date(2026, 10, 24, 3, 0, 0, 0, time.UTC)
	got, err := Next("30 2 * * *", base, loc)
	if err != nil {
		t.Fatal(err)
	}
	if want := time.Date(2026, 10, 25, 0, 30, 0, 0, time.UTC); !got.Equal(want) {
		t.Fatalf("got %s want %s", got.UTC(), want)
	}
	// Once the first occurrence passed, the repeated wall minute must not fire
	// again; the next match is the following day.
	afterFirst := time.Date(2026, 10, 25, 0, 30, 1, 0, time.UTC)
	got, err = Next("30 2 * * *", afterFirst, loc)
	if err != nil {
		t.Fatal(err)
	}
	if want := time.Date(2026, 10, 26, 2, 30, 0, 0, loc); !got.Equal(want) {
		t.Fatalf("after first occurrence got %s want %s", got.UTC(), want.UTC())
	}
}
