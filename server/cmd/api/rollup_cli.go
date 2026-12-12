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

const rollupUsage = "usage: api rollup [--from RFC3339] [--to RFC3339]"

// rollupCommand backfills hourly gateway aggregates. The scheduled retention
// task rolls up recent complete hours before pruning; this command is the
// manual entry point for a full historical backfill.
func rollupCommand(args []string) error {
	fs := flag.NewFlagSet("rollup", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fromRaw := fs.String("from", "", "first hour, RFC3339")
	toRaw := fs.String("to", "", "exclusive end, RFC3339")
	if e := fs.Parse(args); e != nil {
		return e
	}
	if fs.NArg() != 0 {
		return errors.New("unexpected arguments: " + strings.Join(fs.Args(), " "))
	}
	now := time.Now().UTC()
	to := now
	if *toRaw != "" {
		parsed, e := time.Parse(time.RFC3339, *toRaw)
		if e != nil {
			return fmt.Errorf("--to: %w", e)
		}
		to = parsed
	}
	cfg, e := config.LoadForRetentionCLI()
	if e != nil {
		return e
	}
	days := cfg.UsageRetentionDays
	if days <= 0 {
		days = 30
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
	to = to.UTC().Truncate(time.Hour)
	if !from.Before(to) {
		return errors.New("--from must be earlier than --to")
	}
	// The hour containing the prune cutoff is partly deleted already, so
	// re-aggregating it would shrink a complete bucket. Every window, explicit
	// or default, starts at the first whole retained hour. The boundary follows
	// the wall clock, not --to: a past --to would otherwise let the range reach
	// hours whose raw rows the retention task already deleted, and the rebuild
	// would replace complete buckets with nothing.
	now = now.Truncate(time.Hour)
	if to.After(now) {
		to = now
	}
	firstWhole := now.AddDate(0, 0, -days).Add(time.Hour)
	if from.Before(firstWhole) {
		from = firstWhole
	}
	if !from.Before(to) {
		return errors.New("the retained window holds no complete hour to roll up")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	repo, e := store.Open(ctx, cfg.DatabaseURL)
	if e != nil {
		return e
	}
	defer repo.Close()

	var rows int64
	for start := from; start.Before(to); {
		end := start.Add(24 * time.Hour)
		if end.After(to) {
			end = to
		}
		n, err := repo.RollupUsage(ctx, start, end)
		if err != nil {
			return fmt.Errorf("rollup %s..%s: %w", start, end, err)
		}
		rows += n
		start = end
	}
	fmt.Printf("usage rollup rows: %d\n", rows)
	return nil
}
