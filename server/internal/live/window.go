package live

import "time"

// Live statistics windows are shared by every window-aware live topic.
const (
	window5m  = "5m"
	window1h  = "1h"
	window24h = "24h"
	window48h = "48h"
	window1w  = "1w"
	windowAll = "all"
)

func validWindow(value string) bool {
	switch value {
	case window5m, window1h, window24h, window48h, window1w, windowAll:
		return true
	default:
		return false
	}
}

// windowRange is the resolved rolling range for one live statistics window.
// All has no previous equal-length window; its From is the earliest time a
// rollup query can represent, while the payload renders bounds.from as null
// when there is no history.
type windowRange struct {
	Name        string
	From        time.Time
	To          time.Time
	PrevFrom    time.Time
	PrevTo      time.Time
	HasBaseline bool
	Interval    string
	All         bool
}

func resolveWindow(name string, now time.Time) windowRange {
	if name == "" {
		name = window24h
	}
	to := now.UTC()
	out := windowRange{Name: name, To: to}
	switch name {
	case window5m:
		out.From = to.Add(-5 * time.Minute)
		out.Interval = "1m"
	case window1h:
		out.From = to.Add(-time.Hour)
		out.Interval = "5m"
	case window24h:
		out.From = to.Add(-24 * time.Hour)
		out.Interval = "1h"
	case window48h:
		out.From = to.Add(-48 * time.Hour)
		out.Interval = "1h"
	case window1w:
		out.From = to.Add(-7 * 24 * time.Hour)
		out.Interval = "6h"
	default:
		// all: year 1970 is safely below every usage timestamp and keeps the
		// SQL parameter typed as a real timestamptz.
		out.Name = windowAll
		out.All = true
		out.From = time.Unix(0, 0).UTC()
		out.Interval = "1d"
	}
	if !out.All {
		length := out.To.Sub(out.From)
		out.PrevFrom = out.From.Add(-length)
		out.PrevTo = out.From
		out.HasBaseline = true
	}
	return out
}

func windowBoundsFrom(r windowRange) *time.Time {
	if r.All {
		return nil
	}
	from := r.From
	return &from
}

// LiveWindowRange exposes the shared rolling-window resolution to the HTTP
// handlers that serve windowed conversation statistics.
func LiveWindowRange(name string, now time.Time) (from, to time.Time, all bool, ok bool) {
	if !validWindow(name) {
		return time.Time{}, time.Time{}, false, false
	}
	r := resolveWindow(name, now)
	return r.From, r.To, r.All, true
}
