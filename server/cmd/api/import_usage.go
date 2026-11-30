package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/historyimport"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

// errRejected marks a run that completed but skipped source rows. main maps it
// to exit code 1 and every other error to 2, so automation can tell "history has
// bad rows" from "the import could not run".
var errRejected = errors.New("source rows were rejected")

func importUsage(args []string) error {
	if len(args) < 1 || args[0] != "usage" {
		return errors.New("expected import usage --format codex-monitor --path <sqlite> [--table rollup] [--source-prefix codex-monitor] [--batch 5000] [--dry-run]")
	}
	var format, path, prefix string
	table := ""
	batch := 5000
	dryRun := false
	args = args[1:]
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--format":
			i++
			if i >= len(args) {
				return errors.New("--format requires a value")
			}
			format = args[i]
		case "--path":
			i++
			if i >= len(args) {
				return errors.New("--path requires a path")
			}
			path = args[i]
		case "--source-prefix":
			i++
			if i >= len(args) {
				return errors.New("--source-prefix requires a value")
			}
			prefix = args[i]
		case "--batch":
			i++
			if i >= len(args) {
				return errors.New("--batch requires a count")
			}
			n, err := strconv.Atoi(args[i])
			if err != nil || n < 1 || n > 50000 {
				return errors.New("--batch must be between 1 and 50000")
			}
			batch = n
		case "--table":
			i++
			if i >= len(args) {
				return errors.New("--table requires a value")
			}
			table = args[i]
		case "--dry-run":
			dryRun = true
		default:
			return fmt.Errorf("unknown import usage option %q", args[i])
		}
	}
	if format != "codex-monitor" {
		return errors.New("--format must be codex-monitor")
	}
	if path == "" {
		return errors.New("--path is required")
	}
	if prefix == "" {
		prefix = "codex-monitor"
	}
	if !historyimport.ValidSource(prefix) {
		return errors.New("--source-prefix must match ^[a-z0-9._-]{1,64}$")
	}
	switch table {
	case "", historyimport.RollupTable, historyimport.ArchivesTable:
	default:
		return errors.New("--table must be rollup or archives when given")
	}
	opts := historyimport.Options{Path: path, SourcePrefix: prefix, Batch: batch, DryRun: dryRun, Table: table}
	report := func(r historyimport.Rejection) {
		fmt.Fprintf(os.Stderr, "rejected source id=%d: %s\n", r.ID, r.Reason)
	}
	if dryRun {
		stats, err := historyimport.Run(context.Background(), opts, nil, report)
		if err != nil {
			return err
		}
		fmt.Printf("read=%d, would_insert=%d, rejected=%d, first=%s, last=%s\n",
			stats.Read, stats.Inserted, stats.Rejected, span(stats.First), span(stats.Last))
		if stats.Rejected > 0 {
			return errRejected
		}
		return nil
	}

	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		return errors.New("DATABASE_URL is required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	repo, err := store.Open(ctx, dsn)
	if err != nil {
		return err
	}
	defer repo.Close()
	stats, err := historyimport.Run(ctx, opts, repo.Pool, report)
	if err != nil {
		return err
	}
	fmt.Printf("read=%d, inserted=%d, duplicates=%d, rejected=%d, first=%s, last=%s\n",
		stats.Read, stats.Inserted, stats.Duplicates, stats.Rejected, span(stats.First), span(stats.Last))
	if stats.Rejected > 0 {
		return errRejected
	}
	return nil
}

func span(at *time.Time) string {
	if at == nil {
		return "-"
	}
	return at.UTC().Format(time.RFC3339)
}
