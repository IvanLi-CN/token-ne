package historyimport

import (
	"compress/gzip"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/google/uuid"
)

// ArchivesTable selects the shard-directory source.
const ArchivesTable = "archives"

// shard is one archived SQLite file on disk.
type shard struct {
	path string
}

// listShards collects every archived shard under root in a stable order. The
// archive keeps one directory per day plus occasional whole-month files, and
// the same invocation can appear in both, so the caller dedupes by event id.
func listShards(root string) ([]shard, error) {
	var out []shard
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".sqlite.gz") {
			return nil
		}
		out = append(out, shard{path: path})
		return nil
	})
	if err != nil {
		return nil, err
	}
	sort.Slice(out, func(i, j int) bool { return out[i].path < out[j].path })
	return out, nil
}

// inflateShard expands one archived shard into a temporary SQLite file and
// returns its path plus a cleanup func. The archive stores a full database, so
// it cannot be read in place without decompressing it first.
func inflateShard(s shard) (string, func(), error) {
	src, err := os.Open(s.path)
	if err != nil {
		return "", nil, err
	}
	defer src.Close()
	zr, err := gzip.NewReader(src)
	if err != nil {
		return "", nil, err
	}
	defer zr.Close()

	dst, err := os.CreateTemp("", "shard-*.db")
	if err != nil {
		return "", nil, err
	}
	name := dst.Name()
	cleanup := func() { _ = os.Remove(name) }
	if _, err := io.Copy(dst, zr); err != nil {
		dst.Close()
		cleanup()
		return "", nil, err
	}
	if err := dst.Close(); err != nil {
		cleanup()
		return "", nil, err
	}
	return name, cleanup, nil
}

// readShardBatch reads one batch from a single inflated shard.
func readShardBatch(ctx context.Context, db *sql.DB, cursor int64, limit int) ([]Row, int64, error) {
	return readBatch(ctx, db, cursor, limit)
}

// runArchive walks every shard under opts.Path and converts the rows. Each
// shard is independent: its ids restart at the shard's own minimum, so the
// cursor is per shard and the event id carries the shard identity to keep two
// shards from minting the same event and masking a row with `on conflict`.
func runArchive(ctx context.Context, opts Options, target Target, rejections func(Rejection)) (Stats, error) {
	shards, err := listShards(opts.Path)
	if err != nil {
		return Stats{}, err
	}
	if len(shards) == 0 {
		return Stats{}, fmt.Errorf("no .sqlite.gz shards under %s", opts.Path)
	}

	run := Stats{}
	batchID := uuid.NewString()
	if !opts.DryRun {
		if err := startLedger(ctx, target, batchID, opts); err != nil {
			return run, err
		}
	}
	var failure error
	for _, sh := range shards {
		if failure != nil {
			break
		}
		path, cleanup, err := inflateShard(sh)
		if err != nil {
			failure = fmt.Errorf("%s: %w", sh.path, err)
			break
		}
		err = func() error {
			defer cleanup()
			db, err := sql.Open("sqlite", "file:"+path+"?mode=ro")
			if err != nil {
				return err
			}
			defer db.Close()
			return drainShard(ctx, db, opts, target, batchID, sh.path, &run, rejections)
		}()
		if err != nil {
			failure = err
		}
	}
	if opts.DryRun {
		return run, failure
	}
	return run, endLedger(ctx, target, batchID, run, failure)
}

// drainShard converts and writes one inflated shard, folding its counts into
// the run totals.
func drainShard(ctx context.Context, db *sql.DB, opts Options, target Target, batchID, shardPath string, run *Stats, rejections func(Rejection)) error {
	cursor := int64(0)
	for {
		rows, last, err := readShardBatch(ctx, db, cursor, opts.Batch)
		if err != nil {
			return fmt.Errorf("%s: %w", shardPath, err)
		}
		if len(rows) == 0 {
			return nil
		}
		cursor = last

		events := make([]batchRow, 0, len(rows))
		batch := Stats{Read: int64(len(rows))}
		for _, row := range rows {
			event, rejection := Convert(row, opts.SourcePrefix)
			if rejection != nil {
				batch.Rejected++
				if rejections != nil {
					rejections(*rejection)
				}
				continue
			}
			recordWindow(&batch, event.OccurredAt)
			events = append(events, toBatchRow(event))
		}
		if opts.DryRun {
			batch.Inserted = int64(len(events))
		} else {
			inserted, err := writeBatch(ctx, target, batchID, events)
			if err != nil {
				return fmt.Errorf("%s: %w", shardPath, err)
			}
			batch.Inserted = inserted
			batch.Duplicates = int64(len(events)) - inserted
		}
		addStats(run, batch)
		if len(rows) < opts.Batch {
			return nil
		}
	}
}

// errNoShards reports an archive root that holds nothing importable.
var errNoShards = errors.New("archive root has no shards")
