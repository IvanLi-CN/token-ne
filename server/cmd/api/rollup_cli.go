package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/config"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

const rollupUsage = "usage: api rollup [--from RFC3339] [--to RFC3339] [--timeout DURATION]"

// rollupCommand backfills hourly gateway aggregates. The scheduled retention
// task rolls up recent complete hours before pruning; this command is the
// manual entry point for a full historical backfill.
func rollupCommand(args []string) error {
	fs := flag.NewFlagSet("rollup", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fromRaw := fs.String("from", "", "first hour, RFC3339")
	toRaw := fs.String("to", "", "exclusive end, RFC3339")
	timeout := fs.Duration("timeout", 30*time.Minute, "overall deadline, e.g. 2h")
	if e := fs.Parse(args); e != nil {
		if errors.Is(e, flag.ErrHelp) {
			return errors.New(rollupUsage)
		}
		return e
	}
	if fs.NArg() != 0 {
		return errors.New(rollupUsage + ": unexpected arguments: " + strings.Join(fs.Args(), " "))
	}
	if *timeout <= 0 {
		return errors.New("--timeout must be positive")
	}
	// wall keeps its minutes: the retention prune line is minute accurate, and
	// rounding it away would move the rebuild floor into the hour it straddles.
	wall := time.Now().UTC()
	now := wall.Truncate(time.Hour)
	cfg, e := config.LoadForRetentionCLI()
	if e != nil {
		return e
	}
	days := cfg.UsageRetentionDays
	if days <= 0 {
		days = 30
	}
	// The default end is the current hour. Clamping --to before the default
	// start is derived keeps a future --to from pushing the window into hours
	// that have not happened.
	to := now
	if *toRaw != "" {
		parsed, e := time.Parse(time.RFC3339, *toRaw)
		if e != nil {
			return fmt.Errorf("--to: %w", e)
		}
		to = parsed.UTC().Truncate(time.Hour)
		if to.After(now) {
			to = now
		}
	}
	from := to.AddDate(0, 0, -days)
	if *fromRaw != "" {
		parsed, e := time.Parse(time.RFC3339, *fromRaw)
		if e != nil {
			return fmt.Errorf("--from: %w", e)
		}
		from = parsed
	}
	from = from.UTC().Truncate(time.Hour)
	if !from.Before(to) {
		return errors.New("--from must be earlier than --to")
	}
	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()
	repo, e := store.Open(ctx, cfg.DatabaseURL)
	if e != nil {
		return e
	}
	defer repo.Close()

	oldest, e := repo.OldestGatewayHour(ctx)
	if e != nil {
		return e
	}
	if oldest.IsZero() {
		return errors.New("no raw gateway rows survive to re-aggregate")
	}
	floor := rebuildFloor(oldest, wall, days)
	// rebuildFloor trusts the configured retention, but the surviving frontier
	// was produced by a prune that may have run under a different
	// USAGE_RETENTION_DAYS. When the frontier sits inside the floor hour and a
	// bucket already covers it, that bucket is the complete record and the rows
	// left are the fragment the prune did not reach, so the floor moves past it.
	covered, e := repo.RollupHourCovered(ctx, floor)
	if e != nil {
		return e
	}
	floor = advancePastCutHour(floor, oldest, covered)
	if from.Before(floor) {
		from = floor
	}
	if !from.Before(to) {
		return errors.New("the requested range holds no hour with surviving raw rows")
	}

	var rows int64
	for start := from; start.Before(to); {
		end := start.Add(24 * time.Hour)
		if end.After(to) {
			end = to
		}
		n, err := repo.RollupUsage(ctx, start, end)
		if err != nil {
			return fmt.Errorf("rollup %s..%s (completed through %s): %w", start, end, start, err)
		}
		rows += n
		// Chunks commit independently, so printing each one tells the operator
		// where a timed-out run stopped and where to resume.
		fmt.Printf("rolled up %s..%s rows=%d\n", start.Format(time.RFC3339), end.Format(time.RFC3339), n)
		start = end
	}
	fmt.Printf("usage rollup rows: %d\n", rows)
	return nil
}

// rebuildFloor picks the first hour a rebuild may touch. The hour holding the
// oldest surviving row is safe when the gateway history simply starts there,
// and unsafe when it holds the minute-accurate prune line, because that hour
// was cut in the middle and rebuilding it would replace a complete bucket with
// the surviving fragment. Ingestion also accepts an arbitrarily old
// occurred_at, so one replayed row can drag the oldest row below the real
// frontier; the prune line is the bound that survives that.
func rebuildFloor(oldest, now time.Time, days int) time.Time {
	floor := oldest.UTC().Truncate(time.Hour)
	if retention := store.RollupCutoff(now, days); floor.Before(retention) {
		return retention
	}
	return floor
}

// advancePastCutHour raises the floor past the hour holding the surviving
// frontier when a bucket already covers that hour. The frontier sits mid-hour
// in two different situations and only the bucket tells them apart: after a
// prune cut the hour in half (the bucket is complete, the rows are not), or
// because the gateway history starts there (the bucket was built from exactly
// those rows). Skipping is correct in both; rebuilding is only correct in the
// second, where it changes nothing.
func advancePastCutHour(floor, oldest time.Time, covered bool) time.Time {
	if !covered {
		return floor
	}
	if !floor.Equal(oldest.UTC().Truncate(time.Hour)) || oldest.UTC().Equal(floor) {
		return floor
	}
	return floor.Add(time.Hour)
}
