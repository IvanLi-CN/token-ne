// Package schedule parses the five-field cron expressions used by durable
// scheduled tasks. Expressions run in UTC so a schedule does not depend on the
// API process host timezone.
package schedule

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// DefaultCron is the default subscription refresh cadence: hourly.
const DefaultCron = "0 * * * *"

var (
	// ErrInvalidCron is returned for an expression outside the supported
	// five-field cron subset.
	ErrInvalidCron = errors.New("invalid cron expression")
	monthNames     = map[string]int{"JAN": 1, "FEB": 2, "MAR": 3, "APR": 4, "MAY": 5, "JUN": 6, "JUL": 7, "AUG": 8, "SEP": 9, "OCT": 10, "NOV": 11, "DEC": 12}
	weekdayNames   = map[string]int{"SUN": 0, "MON": 1, "TUE": 2, "WED": 3, "THU": 4, "FRI": 5, "SAT": 6}
)

type field struct {
	bits uint64
	any  bool
}

// Expression is a parsed five-field cron expression.
type Expression struct {
	Spec string
	min  field
	hour field
	dom  field
	mon  field
	dow  field
}

// Parse validates expr and returns a reusable schedule.
func Parse(expr string) (Expression, error) {
	text := strings.TrimSpace(expr)
	if alias, ok := aliases[strings.ToLower(text)]; ok {
		text = alias
	}
	parts := strings.Fields(text)
	if len(parts) != 5 {
		return Expression{}, fmt.Errorf("%w: expected five fields", ErrInvalidCron)
	}
	min, err := parseField(parts[0], 0, 59, nil)
	if err != nil {
		return Expression{}, fmt.Errorf("%w: minute: %v", ErrInvalidCron, err)
	}
	hour, err := parseField(parts[1], 0, 23, nil)
	if err != nil {
		return Expression{}, fmt.Errorf("%w: hour: %v", ErrInvalidCron, err)
	}
	dom, err := parseField(parts[2], 1, 31, nil)
	if err != nil {
		return Expression{}, fmt.Errorf("%w: day of month: %v", ErrInvalidCron, err)
	}
	mon, err := parseField(parts[3], 1, 12, monthNames)
	if err != nil {
		return Expression{}, fmt.Errorf("%w: month: %v", ErrInvalidCron, err)
	}
	dow, err := parseField(parts[4], 0, 7, weekdayNames)
	if err != nil {
		return Expression{}, fmt.Errorf("%w: day of week: %v", ErrInvalidCron, err)
	}
	if has(dow.bits, 7) {
		dow.bits |= 1
		dow.bits &^= 1 << 7
	}
	return Expression{Spec: text, min: min, hour: hour, dom: dom, mon: mon, dow: dow}, nil
}

var aliases = map[string]string{
	"@hourly":   "0 * * * *",
	"@daily":    "0 0 * * *",
	"@midnight": "0 0 * * *",
	"@weekly":   "0 0 * * 0",
	"@monthly":  "0 0 1 * *",
	"@yearly":   "0 0 1 1 *",
	"@annually": "0 0 1 1 *",
}

// Validate reports whether expr can be scheduled. An expression that matches
// no date in the supported horizon is rejected rather than stored forever.
func Validate(expr string) error {
	parsed, err := Parse(expr)
	if err != nil {
		return err
	}
	if parsed.Next(time.Now()).IsZero() {
		return ErrInvalidCron
	}
	return nil
}

// Next returns the first matching minute strictly after after, in UTC. It
// returns the zero time when no matching minute exists in the next ten years.
func (e Expression) Next(after time.Time) time.Time {
	t := after.UTC().Truncate(time.Minute).Add(time.Minute)
	limit := t.AddDate(10, 0, 0)
	for t.Before(limit) {
		if !has(e.mon.bits, int(t.Month())) {
			t = nextMonth(t)
			continue
		}
		if !e.dayMatches(t) {
			t = time.Date(t.Year(), t.Month(), t.Day()+1, 0, 0, 0, 0, time.UTC)
			continue
		}
		if !has(e.hour.bits, t.Hour()) {
			t = time.Date(t.Year(), t.Month(), t.Day(), t.Hour()+1, 0, 0, 0, time.UTC)
			continue
		}
		if has(e.min.bits, t.Minute()) {
			return t
		}
		t = t.Add(time.Minute)
	}
	return time.Time{}
}

// Next returns the next run for expr.
func Next(expr string, after time.Time) (time.Time, error) {
	parsed, err := Parse(expr)
	if err != nil {
		return time.Time{}, err
	}
	return parsed.Next(after), nil
}

// IntervalSeconds approximates a cron expression as a compatibility interval.
// The exact trigger remains the cron expression; the value is used only for
// display fallback and bounded retry policy.
func IntervalSeconds(expr string, now time.Time) int {
	next, err := Next(expr, now)
	if err != nil || next.IsZero() {
		return 3600
	}
	parsed, err := Parse(expr)
	if err != nil {
		return 3600
	}
	// interval_seconds is the smallest gap between two future matches, not just
	// the first gap: `0 0 1,4,28 * *` must not change with the save date.
	seconds := 0
	previous := next
	for i := 0; i < 16; i++ {
		following := parsed.Next(previous)
		if following.IsZero() {
			break
		}
		gap := int(following.Sub(previous) / time.Second)
		if gap > 0 && (seconds == 0 || gap < seconds) {
			seconds = gap
		}
		previous = following
	}
	if seconds == 0 {
		return 3600
	}
	if seconds < 300 {
		return 300
	}
	if seconds > 7*24*60*60 {
		return 7 * 24 * 60 * 60
	}
	return seconds
}

// CronFromInterval maps common legacy interval values to equivalent cron.
// It returns false when seconds cannot be represented without changing the
// requested cadence.
func CronFromInterval(seconds int) (string, bool) {
	if seconds < 60 || seconds%60 != 0 {
		return "", false
	}
	if seconds == 7*24*60*60 {
		return "0 0 * * 0", true
	}
	minutes := seconds / 60
	if minutes < 60 {
		if 60%minutes != 0 {
			return "", false
		}
		return fmt.Sprintf("*/%d * * * *", minutes), true
	}
	if minutes%60 != 0 {
		return "", false
	}
	hours := minutes / 60
	if hours == 1 {
		return "0 * * * *", true
	}
	if hours < 24 && 24%hours == 0 {
		return fmt.Sprintf("0 */%d * * *", hours), true
	}
	if hours == 24 {
		return "0 0 * * *", true
	}
	return "", false
}

func (e Expression) dayMatches(t time.Time) bool {
	dom := has(e.dom.bits, t.Day())
	dow := has(e.dow.bits, int(t.Weekday()))
	if e.dom.any || e.dow.any {
		return dom && dow
	}
	return dom || dow
}

func nextMonth(t time.Time) time.Time {
	year, month := t.Year(), t.Month()+1
	if month > time.December {
		year, month = year+1, time.January
	}
	return time.Date(year, month, 1, 0, 0, 0, 0, time.UTC)
}

func has(bits uint64, value int) bool { return value >= 0 && value < 64 && bits&(1<<uint(value)) != 0 }

func parseField(input string, min, max int, names map[string]int) (field, error) {
	raw := strings.TrimSpace(input)
	if raw == "" {
		return field{}, errors.New("empty field")
	}
	out := field{}
	for _, part := range strings.Split(raw, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			return field{}, errors.New("empty list item")
		}
		if part == "*" || part == "?" {
			out.any = true
			for i := min; i <= max; i++ {
				out.bits |= 1 << uint(i)
			}
			continue
		}
		step := 1
		base := part
		if slash := strings.IndexByte(part, '/'); slash >= 0 {
			base = part[:slash]
			parsed, err := strconv.Atoi(part[slash+1:])
			if err != nil || parsed < 1 {
				return field{}, fmt.Errorf("step %q", part[slash+1:])
			}
			step = parsed
		}
		start, end := min, max
		if base != "*" {
			if dash := strings.IndexByte(base, '-'); dash >= 0 {
				var err error
				start, err = parseValue(base[:dash], names)
				if err != nil {
					return field{}, err
				}
				end, err = parseValue(base[dash+1:], names)
				if err != nil {
					return field{}, err
				}
			} else {
				value, err := parseValue(base, names)
				if err != nil {
					return field{}, err
				}
				start, end = value, value
				if step > 1 {
					end = max
				}
			}
		}
		if start < min || end > max || start > end {
			return field{}, fmt.Errorf("range %s outside %d-%d", part, min, max)
		}
		if base == "*" {
			out.any = true
		}
		for i := start; i <= end; i += step {
			out.bits |= 1 << uint(i)
		}
	}
	if out.bits == 0 {
		return field{}, errors.New("matches no values")
	}
	return out, nil
}

func parseValue(raw string, names map[string]int) (int, error) {
	text := strings.ToUpper(strings.TrimSpace(raw))
	if names != nil {
		if value, ok := names[text]; ok {
			return value, nil
		}
	}
	value, err := strconv.Atoi(text)
	if err != nil {
		return 0, fmt.Errorf("value %q", raw)
	}
	return value, nil
}
