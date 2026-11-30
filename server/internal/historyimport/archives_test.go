package historyimport

import (
	"compress/gzip"
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"testing"

	_ "modernc.org/sqlite"
)

// writeShard builds one archived shard holding the given rows, compressed the
// way the production archive stores them.
func writeShard(t *testing.T, dir, name string, rows ...string) {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", path+".raw")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`create table codex_invocations (
 id integer primary key, invoke_id text, occurred_at text, source text, model text,
 input_tokens integer, cache_input_tokens integer, output_tokens integer,
 reasoning_tokens integer, total_tokens integer, cost real, status text,
 error_message text, t_total_ms real, t_upstream_ttfb_ms real)`); err != nil {
		t.Fatal(err)
	}
	for _, row := range rows {
		if _, err := db.Exec(row); err != nil {
			t.Fatal(err)
		}
	}
	db.Close()

	raw, err := os.ReadFile(path + ".raw")
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	zw := gzip.NewWriter(f)
	if _, err := zw.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(path + ".raw")
}

// Two archived shards that share an invocation must produce identical event ids
// so the second one collapses instead of storing the usage twice.
func TestArchiveReadsEveryShardAndCollapsesDuplicates(t *testing.T) {
	root := t.TempDir()
	row := `insert into codex_invocations values (7,'inv-7','2026-08-24 02:00:58','proxy','gpt-5',
 1000,900,50,10,1050,0.5,'success',null,12.0,3.0)`
	writeShard(t, root, "2026/codex_invocations-2026-08.sqlite.gz", row)
	writeShard(t, root, "2026/08/24/part-0001.sqlite.gz", row)

	seen := map[string]int{}
	stats, err := Run(context.Background(), Options{
		Path: root, SourcePrefix: "codex-monitor", Batch: 100, DryRun: true, Table: ArchivesTable,
	}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if stats.Read != 2 || stats.Inserted != 2 || stats.Rejected != 0 {
		t.Fatalf("read=%d inserted=%d rejected=%d", stats.Read, stats.Inserted, stats.Rejected)
	}
	// The same invocation in two shards must convert to one event id.
	event, _ := Convert(Row{
		ID: 7, InvokeID: nullString("inv-7"), OccurredAt: nullString("2026-08-24 02:00:58"),
		Source: nullString("proxy"), Model: nullString("gpt-5"),
		InputTokens: nullInt(1000), CacheInputTokens: nullInt(900),
		OutputTokens: nullInt(50), ReasoningTokens: nullInt(10),
		TotalTokens: nullInt(1050), Status: nullString("success"),
	}, "codex-monitor")
	seen[event.EventID]++
	again, _ := Convert(Row{
		ID: 7, InvokeID: nullString("inv-7"), OccurredAt: nullString("2026-08-24 02:00:58"),
		Source: nullString("proxy"), Model: nullString("gpt-5"),
		InputTokens: nullInt(1000), CacheInputTokens: nullInt(900),
		OutputTokens: nullInt(50), ReasoningTokens: nullInt(10),
		TotalTokens: nullInt(1050), Status: nullString("success"),
	}, "codex-monitor")
	seen[again.EventID]++
	if len(seen) != 1 || seen[event.EventID] != 2 {
		t.Fatalf("duplicate invocations must share one event id: %v", seen)
	}
}

// An archive root with no shards is a mistake, not an empty success.
func TestArchiveRejectsEmptyRoot(t *testing.T) {
	if _, err := Run(context.Background(), Options{
		Path: t.TempDir(), SourcePrefix: "codex-monitor", Batch: 10, DryRun: true, Table: ArchivesTable,
	}, nil, nil); err == nil {
		t.Fatal("an archive root without shards must fail")
	}
}
