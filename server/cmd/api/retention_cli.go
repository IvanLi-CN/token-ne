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
	"github.com/IvanLi-CN/token-ne/server/internal/retention"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

const retentionUsage = "usage: api retention prune [--batch N] [--max-batches N]"

// retentionCommand aggregates pending gateway hours and then runs bounded
// usage, rollup, audit and route-rejection pruning once. Aggregating first is
// not optional: deleting raw events whose hours were never rolled up leaves a
// permanent gap. The API's built-in retention.prune scheduled task owns the
// cadence; this command is the manual / break-glass entry point and is never
// required for a default deployment.
func retentionCommand(args []string) error {
	if len(args) == 0 || args[0] != "prune" {
		return errors.New(retentionUsage)
	}
	batch, maxBatches, e := parseRetentionArgs(args[1:])
	if e != nil {
		return e
	}
	cfg, e := config.LoadForRetentionCLI()
	if e != nil {
		return e
	}
	// Only the pool handshake uses this one; the prune loop gets its own
	// budget after the backfill.
	openCtx, openCancel := context.WithTimeout(context.Background(), time.Minute)
	defer openCancel()
	repo, e := store.Open(openCtx, cfg.DatabaseURL)
	if e != nil {
		return e
	}
	defer repo.Close()
	repo.UsageRetentionDays = cfg.UsageRetentionDays
	repo.RouteRejectionRetentionDays = cfg.RouteRejectionRetentionDays
	repo.UsageRollupRetentionDays = cfg.UsageRollupRetentionDays
	now := time.Now().UTC()
	// Raw gateway events may only be deleted once their hours are aggregated;
	// running straight into PruneUsage would leave gaps no rollup can fill.
	// The first run on an existing deployment backfills the whole retained
	// window, which is far more work than the prune passes that follow, so it
	// gets its own deadline instead of sharing the short prune budget.
	service := &retention.Service{Store: repo, RetentionDays: cfg.UsageRetentionDays}
	// A child deadline never extends its parent, so this must NOT derive from
	// the ten-minute prune budget: nesting would cap the backfill at ten
	// minutes and fail the whole command before a single prune batch runs.
	rollupCtx, rollupCancel := context.WithTimeout(context.Background(), 30*time.Minute)
	_, e = service.RollupBeforePrune(rollupCtx, now, nil)
	rollupCancel()
	if e != nil {
		return fmt.Errorf("rollup before prune: %w", e)
	}
	// The prune budget starts only now. Sharing the context that opened the
	// pool would leave it expired whenever the backfill outran ten minutes, so
	// every prune batch would fail with a deadline error after the rollup had
	// already committed.
	pruneCtx, pruneCancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer pruneCancel()
	var usage, rollups, audit, rejections int64
	var conversations, conversationsAdvanced int64
	conversationDays := cfg.ConversationRetentionDays
	if conversationDays <= 0 {
		conversationDays = 30
	}
	idleAfter := time.Duration(cfg.ConversationIdleAfterMinutes) * time.Minute
	if idleAfter <= 0 {
		idleAfter = 5 * time.Minute
	}
	endAfter := time.Duration(cfg.ConversationEndAfterMinutes) * time.Minute
	if endAfter <= 0 {
		endAfter = 30 * time.Minute
	}
	var statusErr error
	if advanced, err := repo.AdvanceConversationStatuses(pruneCtx, now, idleAfter, endAfter); err != nil {
		statusErr = fmt.Errorf("advance conversation statuses: %w", err)
	} else {
		conversationsAdvanced = advanced
	}
	for range maxBatches {
		u, err := repo.PruneUsage(pruneCtx, now, batch)
		if err != nil {
			return errors.Join(statusErr, fmt.Errorf("prune usage: %w", err))
		}
		// PruneUsageRollups counts hours, not rows: the same --batch value is
		// reused as an hour bound, so one batch drops at most that many hourly
		// buckets per table. The printed total is rows across both tables.
		rollupCount, err := repo.PruneUsageRollups(pruneCtx, now, batch)
		if err != nil {
			return errors.Join(statusErr, fmt.Errorf("prune usage rollups: %w", err))
		}
		a, err := repo.PruneAudit(pruneCtx, now, batch)
		if err != nil {
			return errors.Join(statusErr, fmt.Errorf("prune audit: %w", err))
		}
		r, err := repo.PruneRouteRejections(pruneCtx, now, batch)
		if err != nil {
			return errors.Join(statusErr, fmt.Errorf("prune route rejections: %w", err))
		}
		c, err := repo.PruneConversations(pruneCtx, now.AddDate(0, 0, -conversationDays), batch)
		if err != nil {
			return errors.Join(statusErr, fmt.Errorf("prune conversations: %w", err))
		}
		usage += u
		rollups += rollupCount
		audit += a
		rejections += r
		conversations += c
		if u == 0 && rollupCount == 0 && a == 0 && r == 0 && c == 0 {
			break
		}
	}
	fmt.Printf("usage_events pruned: %d\nusage_rollups pruned: %d\naudit_events pruned: %d\nroute_rejections pruned: %d\nconversations pruned: %d\nconversations advanced: %d\n", usage, rollups, audit, rejections, conversations, conversationsAdvanced)
	return statusErr
}

func parseRetentionArgs(args []string) (int, int, error) {
	fs := flag.NewFlagSet("retention prune", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	batch := fs.Int("batch", 1000, "rows per table per batch")
	maxBatches := fs.Int("max-batches", 10, "maximum batches per table")
	if e := fs.Parse(args); e != nil {
		return 0, 0, e
	}
	if fs.NArg() != 0 {
		return 0, 0, errors.New("unexpected arguments: " + strings.Join(fs.Args(), " "))
	}
	if *batch < 1 || *batch > 10000 {
		return 0, 0, errors.New("--batch must be between 1 and 10000")
	}
	if *maxBatches < 1 {
		return 0, 0, errors.New("--max-batches must be at least 1")
	}
	return *batch, *maxBatches, nil
}
