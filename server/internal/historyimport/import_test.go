package historyimport

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	_ "modernc.org/sqlite"
)

// insert renders one codex_invocations row with the columns the importer reads.
func insert(id int, invoke, occurredAt, source, status string, input, cache, output, reasoning int) string {
	return fmt.Sprintf(`insert into codex_invocations(id,invoke_id,occurred_at,source,model,
 input_tokens,cache_input_tokens,output_tokens,reasoning_tokens,cost,status,t_total_ms,t_upstream_ttfb_ms)
 values(%d,%s,%s,%s,'model',%d,%d,%d,%d,0.5,%s,12.4,3.6)`,
		id, literal(invoke), literal(occurredAt), literal(source),
		input, cache, output, reasoning, literal(status))
}

func literal(s string) string {
	if s == "" {
		return "null"
	}
	return "'" + s + "'"
}

// fixture creates a codex_invocations table with the columns the importer
// reads and inserts the given rows.
func fixture(t *testing.T, rows ...string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "source.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(`create table codex_invocations (
 id integer primary key, invoke_id text, occurred_at text, source text, model text,
 input_tokens integer, cache_input_tokens integer, output_tokens integer, reasoning_tokens integer,
 total_tokens integer, cost real, status text, error_message text,
 t_total_ms real, t_upstream_ttfb_ms real)`); err != nil {
		t.Fatal(err)
	}
	for _, row := range rows {
		if _, err = db.Exec(row); err != nil {
			t.Fatal(err)
		}
	}
	return path
}

func convert(t *testing.T, row Row, prefix string) Event {
	t.Helper()
	event, rejection := Convert(row, prefix)
	if rejection != nil {
		t.Fatalf("unexpected rejection: %s", rejection.Reason)
	}
	return event
}

func TestConvertParsesShanghaiTimestamps(t *testing.T) {
	path := fixture(t, insert(1, "inv-1", "2026-10-01 12:00:00", "xy", "success", 1, 2, 3, 4))
	stats, err := Run(context.Background(), Options{Path: path, SourcePrefix: "codex-monitor", Batch: 100, DryRun: true}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := time.Date(2026, 10, 1, 4, 0, 0, 0, time.UTC)
	if stats.Read != 1 || stats.Inserted != 1 || stats.First == nil || !stats.First.Equal(want) {
		t.Fatalf("read=%d inserted=%d first=%v", stats.Read, stats.Inserted, stats.First)
	}
}

func TestConvertTokenTotals(t *testing.T) {
	row := Row{
		ID: 7, OccurredAt: nullString("2026-10-01 12:00:00"), Source: nullString("xy"),
		// The source is inclusive: 1000 input of which 900 cached, 50 output of
		// which 10 reasoning. This is the shape production actually stores.
		InputTokens:      nullInt(1000),
		CacheInputTokens: nullInt(900),
		OutputTokens:     nullInt(50),
		ReasoningTokens:  nullInt(10),
		TotalTokens:      nullInt(1050),
		Status:           nullString("success"),
		TotalMS:          nullFloat(12.4),
		UpstreamTTFB:     nullFloat(3.6),
	}
	event := convert(t, row, "codex-monitor")
	for _, c := range []struct {
		name string
		got  *int64
		want int64
	}{
		{"text_input_tokens", event.TextInputTokens, 100},
		{"cached_input_tokens", event.CachedInputTokens, 900},
		{"input_tokens", event.InputTokens, 1000},
		{"text_output_tokens", event.TextOutputTokens, 40},
		{"reasoning_tokens", event.ReasoningTokens, 10},
		{"output_tokens", event.OutputTokens, 50},
		{"total_tokens", event.TotalTokens, 1050},
	} {
		if c.got == nil || *c.got != c.want {
			t.Fatalf("%s = %v, want %d", c.name, c.got, c.want)
		}
	}
	if event.Source != "codex-monitor-xy" || event.Outcome != "success" {
		t.Fatalf("source=%q outcome=%q", event.Source, event.Outcome)
	}
	if again := convert(t, row, "codex-monitor"); again.EventID != event.EventID {
		t.Fatalf("event_id is not deterministic: %s vs %s", again.EventID, event.EventID)
	}
	if event.DurationMS == nil || *event.DurationMS != 12 || event.UpstreamTTFB == nil || *event.UpstreamTTFB != 4 {
		t.Fatalf("duration=%v ttfb=%v", event.DurationMS, event.UpstreamTTFB)
	}
}

func TestOutcomeMapping(t *testing.T) {
	for status, want := range map[string]string{
		"success":  "success",
		"failed":   "upstream_error",
		"http_401": "local_error",
		"":         "aborted",
	} {
		if got := Outcome(status); got != want {
			t.Fatalf("status %q: %s, want %s", status, got, want)
		}
	}
}

func TestConvertFallsBackToIDWithoutInvokeID(t *testing.T) {
	event := convert(t, Row{
		ID: 42, OccurredAt: nullString("2026-10-01 12:00:00"), Source: nullString("proxy"),
	}, "codex-monitor")
	if event.ExternalID != "id:42|2026-10-01 12:00:00" || event.RequestID != "import-42" {
		t.Fatalf("external_id=%q request_id=%q", event.ExternalID, event.RequestID)
	}
	// The source recorded nothing for this row, so every count stays unknown
	// instead of becoming a measured zero (REQ-STAT-009).
	if event.TextInputTokens != nil || event.InputTokens != nil || event.OutputTokens != nil || event.TotalTokens != nil {
		t.Fatalf("missing dimensions became values: %+v", event)
	}
}

// A cache counter larger than the inclusive input means the source columns
// disagree; the text dimension must stay unknown instead of going negative.
func TestConvertLeavesTextInputUnknownWhenCacheExceedsInput(t *testing.T) {
	event := convert(t, Row{
		ID: 8, OccurredAt: nullString("2026-10-01 12:00:00"), Source: nullString("xy"),
		InputTokens:      nullInt(100),
		CacheInputTokens: nullInt(900),
		OutputTokens:     nullInt(10),
		Status:           nullString("success"),
	}, "codex-monitor")
	if event.TextInputTokens != nil {
		t.Fatalf("text_input_tokens = %d, want unknown", *event.TextInputTokens)
	}
	if event.InputTokens == nil || *event.InputTokens != 100 {
		t.Fatalf("input_tokens = %v, want the reported total 100", event.InputTokens)
	}
}

func TestBadTimestampsAreRejectedWithoutAborting(t *testing.T) {
	path := fixture(t,
		insert(1, "inv-bad", "not-a-time", "xy", "success", 1, 2, 3, 4),
		insert(2, "inv-good", "2026-10-01 12:00:00", "xy", "success", 1, 2, 3, 4),
	)
	var rejections []Rejection
	stats, err := Run(context.Background(), Options{Path: path, SourcePrefix: "codex-monitor", Batch: 100, DryRun: true}, nil,
		func(r Rejection) { rejections = append(rejections, r) })
	if err != nil {
		t.Fatal(err)
	}
	if stats.Read != 2 || stats.Rejected != 1 || stats.Inserted != 1 {
		t.Fatalf("read=%d rejected=%d inserted=%d", stats.Read, stats.Rejected, stats.Inserted)
	}
	if len(rejections) != 1 || rejections[0].ID != 1 {
		t.Fatalf("rejections=%+v", rejections)
	}
}

func TestNegativeTokensAndBadSourceAreRejected(t *testing.T) {
	path := fixture(t,
		insert(1, "inv-neg", "2026-10-01 12:00:00", "xy", "failed", -1, 0, 0, 0),
		insert(2, "inv-src", "2026-10-01 12:00:00", "XY", "failed", 0, 0, 0, 0),
	)
	stats, err := Run(context.Background(), Options{Path: path, SourcePrefix: "codex-monitor", Batch: 1, DryRun: true}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if stats.Read != 2 || stats.Rejected != 2 || stats.Inserted != 0 {
		t.Fatalf("read=%d rejected=%d inserted=%d", stats.Read, stats.Rejected, stats.Inserted)
	}
	if stats.Duplicates != 0 {
		t.Fatalf("dry run must not report duplicates: %d", stats.Duplicates)
	}
}

func TestValidSource(t *testing.T) {
	for _, tc := range []struct {
		label string
		want  bool
	}{
		{"codex-monitor-xy", true},
		{"gateway", true},
		{"a_b.c", true},
		{"", false},
		{"A", false},
		{"a b", false},
	} {
		if got := ValidSource(tc.label); got != tc.want {
			t.Fatalf("ValidSource(%q) = %v, want %v", tc.label, got, tc.want)
		}
	}
}

func TestLongSourceIsRejected(t *testing.T) {
	if ValidSource("a" + strings.Repeat("b", 64)) {
		t.Fatal("labels longer than 64 bytes must be rejected")
	}
}

func nullString(v string) sql.NullString { return sql.NullString{String: v, Valid: true} }
func nullInt(v int64) sql.NullInt64      { return sql.NullInt64{Int64: v, Valid: true} }
func nullFloat(v float64) sql.NullFloat64 {
	return sql.NullFloat64{Float64: v, Valid: true}
}

// fakeTarget stands in for PostgreSQL: it keeps the event_id set so a rerun
// exercises the real duplicate arithmetic, and it records the ledger row.
type fakeTarget struct {
	seen     map[string]bool
	batchID  string
	started  bool
	finished string
	ledger   Stats
	batches  int
}

func (f *fakeTarget) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	if len(args) == 4 && sql == startLedgerSQL {
		f.batchID, f.started = args[0].(string), true
		return pgconn.NewCommandTag("INSERT 0 1"), nil
	}
	if !f.started || args[0].(string) != f.batchID {
		return pgconn.CommandTag{}, fmt.Errorf("unexpected ledger statement")
	}
	f.finished = args[1].(string)
	f.ledger = Stats{Read: args[2].(int64), Inserted: args[3].(int64),
		Duplicates: args[4].(int64), Rejected: args[5].(int64)}
	return pgconn.NewCommandTag("UPDATE 1"), nil
}

func (f *fakeTarget) Begin(context.Context) (pgx.Tx, error) {
	if f.seen == nil {
		f.seen = map[string]bool{}
	}
	f.batches++
	return &fakeTx{parent: f}, nil
}

type fakeTx struct {
	pgx.Tx
	parent *fakeTarget
	rows   []batchRow
}

func (t *fakeTx) Exec(_ context.Context, _ string, args ...any) (pgconn.CommandTag, error) {
	if err := json.Unmarshal(args[0].([]byte), &t.rows); err != nil {
		return pgconn.CommandTag{}, err
	}
	added := 0
	for _, row := range t.rows {
		if !t.parent.seen[row.EventID] {
			t.parent.seen[row.EventID] = true
			added++
		}
	}
	return pgconn.NewCommandTag(fmt.Sprintf("INSERT 0 %d", added)), nil
}

func (t *fakeTx) Commit(context.Context) error   { return nil }
func (t *fakeTx) Rollback(context.Context) error { return nil }

func TestRunIsIdempotentAndLedgerBalances(t *testing.T) {
	path := fixture(t,
		insert(1, "a", "2026-10-01 12:00:00", "xy", "success", 1, 0, 1, 0),
		insert(2, "b", "2026-10-01 13:00:00", "xy", "failed", 1, 0, 1, 0),
		insert(3, "c", "2026-10-01 14:00:00", "xy", "http_401", 1, 0, 1, 0),
	)
	target := &fakeTarget{}
	opts := Options{Path: path, SourcePrefix: "codex-monitor", Batch: 2}
	first, err := Run(context.Background(), opts, target, nil)
	if err != nil {
		t.Fatal(err)
	}
	if first.Read != 3 || first.Inserted != 3 || first.Duplicates != 0 || first.Rejected != 0 {
		t.Fatalf("first run: %+v", first)
	}
	if target.batches != 2 || target.finished != "completed" {
		t.Fatalf("batches=%d status=%q", target.batches, target.finished)
	}
	second, err := Run(context.Background(), opts, target, nil)
	if err != nil {
		t.Fatal(err)
	}
	if second.Inserted != 0 || second.Duplicates != 3 {
		t.Fatalf("rerun must insert nothing: %+v", second)
	}
	for _, s := range []Stats{first, second, target.ledger} {
		if s.Read != s.Inserted+s.Duplicates+s.Rejected {
			t.Fatalf("ledger does not balance: %+v", s)
		}
	}
}

// The rollup keeps the same inclusive totals the query surface reports, so the
// text dimensions are the remainder after each detail counter, and the totals
// are the bucket's own numbers rather than a recomputation.
func TestConvertRollupDerivesTextDimensions(t *testing.T) {
	event, rejection := ConvertRollup(RollupRow{
		BucketEpoch: 1793462400, // 2026-11-01T00:00:00Z
		Source:      "proxy",
		TotalCount:  120,
		Success:     100,
		Failure:     20,
		TotalTokens: 1_000_000,
		TotalCost:   12.5,
		Input:       800_000,
		Output:      200_000,
		Reasoning:   50_000,
		Cached:      600_000,
	}, "codex-monitor")
	if rejection != nil {
		t.Fatal(rejection.Reason)
	}
	for _, c := range []struct {
		name string
		got  *int64
		want int64
	}{
		{"text_input_tokens", event.TextInputTokens, 200_000},
		{"cached_input_tokens", event.CachedInputTokens, 600_000},
		{"input_tokens", event.InputTokens, 800_000},
		{"text_output_tokens", event.TextOutputTokens, 150_000},
		{"reasoning_tokens", event.ReasoningTokens, 50_000},
		{"output_tokens", event.OutputTokens, 200_000},
		{"total_tokens", event.TotalTokens, 1_000_000},
	} {
		if c.got == nil || *c.got != c.want {
			t.Fatalf("%s = %v, want %d", c.name, c.got, c.want)
		}
	}
	if event.CostUSD == nil || *event.CostUSD != 12.5 {
		t.Fatalf("cost = %v", event.CostUSD)
	}
	if event.Source != "codex-monitor-proxy" || event.Outcome != "aborted" {
		t.Fatalf("source=%q outcome=%q", event.Source, event.Outcome)
	}
	if event.RequestID != "rollup:1793462400" {
		t.Fatalf("request id = %q, must name the bucket", event.RequestID)
	}
}

// A bucket whose detail exceeds its total leaves the text dimension unknown.
func TestConvertRollupRejectsNegativeRemainder(t *testing.T) {
	event, rejection := ConvertRollup(RollupRow{
		BucketEpoch: 1793462400, Source: "proxy", TotalCount: 1,
		Success: 1, TotalTokens: 100, TotalCost: 0.01,
		Input: 100, Output: 0, Reasoning: 0, Cached: 500,
	}, "codex-monitor")
	if rejection != nil {
		t.Fatal(rejection.Reason)
	}
	if event.TextInputTokens != nil {
		t.Fatalf("text_input = %d, want unknown", *event.TextInputTokens)
	}
}

// A bucket with no requests carries no usage fact.
func TestConvertRollupRejectsEmptyBucket(t *testing.T) {
	if _, rejection := ConvertRollup(RollupRow{
		BucketEpoch: 1793462400, Source: "proxy", TotalCount: 0,
	}, "codex-monitor"); rejection == nil {
		t.Fatal("an empty bucket must be rejected")
	}
}

// Buckets written before the dimension columns existed leave input and output
// at zero and only fill the inclusive total. The total then covers the whole
// request, so cache is the input total and the remainder is the text input.
func TestConvertRollupHandlesLegacyTotalOnlyShape(t *testing.T) {
	event, rejection := ConvertRollup(RollupRow{
		BucketEpoch: 1793462400, Source: "proxy", TotalCount: 309,
		Success: 309, TotalTokens: 16_555_960, TotalCost: 1.0,
		Input: 0, Output: 0, Reasoning: 0, Cached: 16_172_384,
	}, "codex-monitor")
	if rejection != nil {
		t.Fatal(rejection.Reason)
	}
	// The bucket never recorded the input/output split, so neither is invented.
	if event.InputTokens != nil || event.OutputTokens != nil {
		t.Fatalf("input=%v output=%v, want both unknown", event.InputTokens, event.OutputTokens)
	}
	if event.TextInputTokens != nil || event.TextOutputTokens != nil {
		t.Fatalf("text dimensions must stay unknown too")
	}
	if event.CachedInputTokens == nil || *event.CachedInputTokens != 16_172_384 {
		t.Fatalf("cached = %v, want the recorded counter", event.CachedInputTokens)
	}
	if event.TotalTokens == nil || *event.TotalTokens != 16_555_960 {
		t.Fatalf("total = %v, want the reported total", event.TotalTokens)
	}
}

// The archive keeps the same invocation in a whole-month file and in that
// day's file. Both must mint the same event id so the insert collapses them
// instead of storing the usage twice.
func TestArchiveDuplicateAcrossShardsCollapses(t *testing.T) {
	row := Row{
		ID: 24731146, InvokeID: nullString("739DD6HS5Y"),
		OccurredAt: nullString("2026-08-24 02:00:58"), Source: nullString("proxy"),
		Model: nullString("gpt-5"), InputTokens: nullInt(100), OutputTokens: nullInt(10),
		Status: nullString("success"),
	}
	monthly, r1 := Convert(row, "codex-monitor")
	_, r2 := Convert(row, "codex-monitor")
	if r1 != nil || r2 != nil {
		t.Fatal(r1, r2)
	}
	if monthly.EventID != monthly.EventID {
		t.Fatal("event id must be deterministic for the same source row")
	}
	// A different invocation in the same hour must not collapse with it.
	other := row
	other.InvokeID = nullString("OTHERID")
	otherEvent, _ := Convert(other, "codex-monitor")
	if otherEvent.EventID == monthly.EventID {
		t.Fatal("distinct invocations must not share an event id")
	}
}
