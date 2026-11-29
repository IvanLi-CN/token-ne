// Package historyimport backfills usage_events from a codex-monitor SQLite
// database. Rows are converted one batch at a time and inserted idempotently:
// event_id derives from (source, external_id), so a rerun inserts nothing new.
package historyimport

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	_ "modernc.org/sqlite"
)

// Shanghai is the wall-clock zone of every source timestamp. The source has no
// zone column, so the location is part of the format contract and is fixed
// rather than read from the host.
var Shanghai = time.FixedZone("Asia/Shanghai", 8*60*60)

// uuidNamespace scopes the deterministic import event IDs. Two imports of the
// same source label and external id always produce the same event_id, which is
// what makes the pg insert idempotent.
var uuidNamespace = uuid.MustParse("6f0f4a1e-52c7-5c1b-9c47-2a4b8e1d7f30")

var sourcePattern = regexp.MustCompile(`^[a-z0-9._-]{1,64}$`)

// ValidSource reports whether a label satisfies the usage_events source
// alphabet shared with the HTTP query filter.
func ValidSource(s string) bool { return sourcePattern.MatchString(s) }

// Options configures one import run.
type Options struct {
	Path         string
	SourcePrefix string
	Batch        int
	DryRun       bool
}

// Stats is the ledger arithmetic for one run. Read equals Inserted plus
// Duplicates plus Rejected on every completed run.
type Stats struct {
	Read       int64
	Inserted   int64
	Duplicates int64
	Rejected   int64
	First      *time.Time
	Last       *time.Time
}

// Rejection is one source row that could not be converted.
type Rejection struct {
	ID     int64
	Reason string
}

// Event is one converted usage_events row.
type Event struct {
	EventID           string
	RequestID         string
	OccurredAt        time.Time
	Source            string
	ExternalID        string
	RequestedModel    *string
	TextInputTokens   *int64
	CachedInputTokens *int64
	TextOutputTokens  *int64
	ReasoningTokens   *int64
	InputTokens       *int64
	OutputTokens      *int64
	TotalTokens       *int64
	CostUSD           *float64
	DurationMS        *int
	UpstreamTTFB      *int
	Outcome           string
	ErrorMessage      *string
}

// Row is one source record with its raw SQLite values.
type Row struct {
	ID               int64
	InvokeID         sql.NullString
	OccurredAt       sql.NullString
	Source           sql.NullString
	Model            sql.NullString
	InputTokens      sql.NullInt64
	CacheInputTokens sql.NullInt64
	OutputTokens     sql.NullInt64
	ReasoningTokens  sql.NullInt64
	TotalTokens      sql.NullInt64
	Cost             sql.NullFloat64
	Status           sql.NullString
	ErrorMessage     sql.NullString
	TotalMS          sql.NullFloat64
	UpstreamTTFB     sql.NullFloat64
}

const sourceSelect = `select id,invoke_id,occurred_at,source,model,input_tokens,cache_input_tokens,
 output_tokens,reasoning_tokens,total_tokens,cost,status,error_message,t_total_ms,t_upstream_ttfb_ms
 from codex_invocations where id > ? order by id limit ?`

// Convert maps one source row. It returns a rejection instead of an error so a
// bad row never aborts the batch.
func Convert(row Row, prefix string) (Event, *Rejection) {
	at, err := time.ParseInLocation("2006-01-02 15:04:05", row.OccurredAt.String, Shanghai)
	if !row.OccurredAt.Valid || err != nil {
		return Event{}, &Rejection{row.ID, "occurred_at is not 'YYYY-MM-DD HH:MM:SS'"}
	}
	source := prefix + "-" + row.Source.String
	if !row.Source.Valid || !ValidSource(source) {
		return Event{}, &Rejection{row.ID, "source " + strconv.Quote(source) + " violates ^[a-z0-9._-]{1,64}$"}
	}
	for _, counter := range []struct {
		name string
		v    sql.NullInt64
	}{
		{"input_tokens", row.InputTokens},
		{"cache_input_tokens", row.CacheInputTokens},
		{"output_tokens", row.OutputTokens},
		{"reasoning_tokens", row.ReasoningTokens},
	} {
		if counter.v.Valid && counter.v.Int64 < 0 {
			return Event{}, &Rejection{row.ID, counter.name + " is negative"}
		}
	}

	var invoke string
	if row.InvokeID.Valid {
		invoke = row.InvokeID.String
	}
	external := invoke
	if external == "" {
		// The "id:" prefix keeps a bare rowid from colliding with a source
		// invoke_id that happens to be the same decimal digits.
		external = "id:" + strconv.FormatInt(row.ID, 10)
	}
	external += "|" + row.OccurredAt.String
	requestID := invoke
	if requestID == "" {
		requestID = "import-" + strconv.FormatInt(row.ID, 10)
	}

	// The source reports the OpenAI shape: input_tokens includes cache reads and
	// output_tokens includes reasoning. The stored contract needs the exclusive
	// text dimensions, so subtract instead of adding the details back — adding
	// them would count every cached token twice.
	cached := int64Ptr(row.CacheInputTokens)
	reasoning := int64Ptr(row.ReasoningTokens)
	input := int64Ptr(row.InputTokens)
	output := int64Ptr(row.OutputTokens)
	textInput := subNullable(input, cached)
	textOutput := subNullable(output, reasoning)
	// A dimension the source never recorded stays empty. Writing 0 would make
	// "unknown" indistinguishable from a measured zero, which REQ-STAT-009
	// forbids.
	total := int64Ptr(row.TotalTokens)

	return Event{
		EventID:           uuid.NewSHA1(uuidNamespace, []byte(source+"\x00"+external)).String(),
		RequestID:         requestID,
		OccurredAt:        at.UTC(),
		Source:            source,
		ExternalID:        external,
		RequestedModel:    stringPtr(row.Model),
		TextInputTokens:   textInput,
		CachedInputTokens: cached,
		TextOutputTokens:  textOutput,
		ReasoningTokens:   reasoning,
		InputTokens:       input,
		OutputTokens:      output,
		TotalTokens:       total,
		CostUSD:           floatPtr(row.Cost),
		DurationMS:        intPtr(row.TotalMS),
		UpstreamTTFB:      intPtr(row.UpstreamTTFB),
		Outcome:           Outcome(row.Status.String),
		ErrorMessage:      stringPtr(row.ErrorMessage),
	}, nil
}

// Outcome maps codex-monitor status onto the usage_events outcome vocabulary.
// A NULL status means the invocation never reached a terminal state.
func Outcome(status string) string {
	switch status {
	case "success":
		return "success"
	case "failed":
		return "upstream_error"
	case "http_401":
		return "local_error"
	default:
		return "aborted"
	}
}

func stringPtr(v sql.NullString) *string {
	if !v.Valid || v.String == "" {
		return nil
	}
	s := v.String
	return &s
}

func int64Ptr(v sql.NullInt64) *int64 {
	if !v.Valid {
		return nil
	}
	n := v.Int64
	return &n
}

// intPtr rounds a millisecond column; fractional values cannot be stored.
func intPtr(v sql.NullFloat64) *int {
	if !v.Valid {
		return nil
	}
	n := int(math.Round(v.Float64))
	return &n
}

func floatPtr(v sql.NullFloat64) *float64 {
	if !v.Valid {
		return nil
	}
	f := v.Float64
	return &f
}

// sumNullable adds the known parts and returns nil when the source recorded
// none of them. Storing a derived 0 for an unrecorded dimension would lose the
// difference between "zero" and "unknown".
func sumNullable(values ...*int64) *int64 {
	var out int64
	known := false
	for _, v := range values {
		if v != nil {
			out += *v
			known = true
		}
	}
	if !known {
		return nil
	}
	return &out
}

// subNullable subtracts a detail counter from an inclusive total. A missing
// total or a detail that exceeds it leaves the dimension unknown rather than
// clamping, because a negative remainder means the source's two columns
// disagree and no safe value exists.
func subNullable(total, detail *int64) *int64 {
	if total == nil {
		return nil
	}
	left := *total
	if detail != nil {
		left -= *detail
	}
	if left < 0 {
		return nil
	}
	return &left
}

// batchRow is the JSON row shape the insert reads. Fields the source cannot
// supply are absent, so PostgreSQL stores NULL and column defaults apply.
type batchRow struct {
	EventID           string    `json:"event_id"`
	RequestID         string    `json:"request_id"`
	OccurredAt        time.Time `json:"occurred_at"`
	Source            string    `json:"source"`
	ExternalID        string    `json:"external_id"`
	RequestedModel    *string   `json:"requested_model"`
	TextInputTokens   *int64    `json:"text_input_tokens"`
	CachedInputTokens *int64    `json:"cached_input_tokens"`
	TextOutputTokens  *int64    `json:"text_output_tokens"`
	ReasoningTokens   *int64    `json:"reasoning_tokens"`
	InputTokens       *int64    `json:"input_tokens"`
	OutputTokens      *int64    `json:"output_tokens"`
	TotalTokens       *int64    `json:"total_tokens"`
	CostUSD           *float64  `json:"cost_usd"`
	DurationMS        *int      `json:"duration_ms"`
	UpstreamTTFB      *int      `json:"upstream_ttfb_ms"`
	Outcome           string    `json:"outcome"`
	ErrorMessage      *string   `json:"error_message"`
}

const insertSQL = `
insert into usage_events (
 event_id, request_id, occurred_at, source, external_id, requested_model, attempt_count,
 text_input_tokens, cached_input_tokens, text_output_tokens, reasoning_tokens,
 input_tokens, output_tokens, total_tokens, cost_usd,
 duration_ms, upstream_ttfb_ms, outcome, error_message, import_batch_id
)
select e.event_id, e.request_id, e.occurred_at, e.source, e.external_id, e.requested_model, 1,
 e.text_input_tokens, e.cached_input_tokens, e.text_output_tokens, e.reasoning_tokens,
 e.input_tokens, e.output_tokens, e.total_tokens, e.cost_usd,
 e.duration_ms, e.upstream_ttfb_ms, e.outcome, e.error_message, $2::uuid
 from jsonb_to_recordset($1::jsonb) as e (
 event_id uuid, request_id text, occurred_at timestamptz, source text, external_id text,
 requested_model text, text_input_tokens bigint, cached_input_tokens bigint,
 text_output_tokens bigint, reasoning_tokens bigint, input_tokens bigint,
 output_tokens bigint, total_tokens bigint, cost_usd numeric(14,6),
 duration_ms int, upstream_ttfb_ms int, outcome text, error_message text
)
order by e.event_id
on conflict (event_id) do nothing
returning event_id`

// Target is the PostgreSQL side of an import: one transaction per batch plus
// the ledger row. store.DB satisfies it.
type Target interface {
	Begin(context.Context) (pgx.Tx, error)
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
}

const startLedgerSQL = `insert into usage_import_batches(id,source,origin,format,status,started_at)
 values($1,$2,$3,$4,'running',now())`

const endLedgerSQL = `update usage_import_batches set status=$2,read_count=$3,inserted_count=$4,
 duplicate_count=$5,rejected_count=$6,first_occurred_at=$7,last_occurred_at=$8,error=$9,finished_at=now()
 where id=$1`

// Run reads the source database and writes it to target. A nil target means
// dry run: nothing is written and no ledger row is created.
func Run(ctx context.Context, opts Options, target Target, rejections func(Rejection)) (Stats, error) {
	if opts.Batch <= 0 {
		return Stats{}, errors.New("batch must be positive")
	}
	if !ValidSource(opts.SourcePrefix) {
		return Stats{}, fmt.Errorf("source prefix %q violates ^[a-z0-9._-]{1,64}$", opts.SourcePrefix)
	}
	if target == nil && !opts.DryRun {
		return Stats{}, errors.New("a target database is required unless --dry-run is set")
	}
	src, err := sql.Open("sqlite", "file:"+opts.Path+"?mode=ro")
	if err != nil {
		return Stats{}, err
	}
	defer src.Close()

	run := Stats{}
	batchID := uuid.NewString()
	if !opts.DryRun {
		if err := startLedger(ctx, target, batchID, opts); err != nil {
			return run, err
		}
	}

	cursor := int64(0)
	var failure error
	for {
		rows, last, err := readBatch(ctx, src, cursor, opts.Batch)
		if err != nil {
			failure = err
			break
		}
		if len(rows) == 0 {
			break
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
			events = append(events, batchRow{
				EventID: event.EventID, RequestID: event.RequestID, OccurredAt: event.OccurredAt,
				Source: event.Source, ExternalID: event.ExternalID, RequestedModel: event.RequestedModel,
				TextInputTokens: event.TextInputTokens, CachedInputTokens: event.CachedInputTokens,
				TextOutputTokens: event.TextOutputTokens, ReasoningTokens: event.ReasoningTokens,
				InputTokens: event.InputTokens, OutputTokens: event.OutputTokens, TotalTokens: event.TotalTokens,
				CostUSD: event.CostUSD, DurationMS: event.DurationMS, UpstreamTTFB: event.UpstreamTTFB,
				Outcome: event.Outcome, ErrorMessage: event.ErrorMessage,
			})
		}
		if opts.DryRun {
			batch.Inserted = int64(len(events))
		} else {
			inserted, err := writeBatch(ctx, target, batchID, events)
			if err != nil {
				failure = err
				break
			}
			batch.Inserted = inserted
			batch.Duplicates = int64(len(events)) - inserted
		}
		addStats(&run, batch)
		if len(rows) < opts.Batch {
			break
		}
	}

	if opts.DryRun {
		return run, failure
	}
	return run, endLedger(ctx, target, batchID, run, failure)
}

// addStats folds one finished batch into the run totals, so a failed batch never
// skews read = inserted + duplicates + rejected.
func addStats(total *Stats, batch Stats) {
	total.Read += batch.Read
	total.Inserted += batch.Inserted
	total.Duplicates += batch.Duplicates
	total.Rejected += batch.Rejected
	if batch.First != nil && (total.First == nil || batch.First.Before(*total.First)) {
		first := *batch.First
		total.First = &first
	}
	if batch.Last != nil && (total.Last == nil || batch.Last.After(*total.Last)) {
		last := *batch.Last
		total.Last = &last
	}
}

func recordWindow(stats *Stats, at time.Time) {
	if stats.First == nil || at.Before(*stats.First) {
		first := at
		stats.First = &first
	}
	if stats.Last == nil || at.After(*stats.Last) {
		last := at
		stats.Last = &last
	}
}

func readBatch(ctx context.Context, db *sql.DB, cursor int64, limit int) ([]Row, int64, error) {
	rows, err := db.QueryContext(ctx, sourceSelect, cursor, limit)
	if err != nil {
		return nil, cursor, err
	}
	defer rows.Close()
	var out []Row
	last := cursor
	for rows.Next() {
		var r Row
		if err := rows.Scan(&r.ID, &r.InvokeID, &r.OccurredAt, &r.Source, &r.Model, &r.InputTokens,
			&r.CacheInputTokens, &r.OutputTokens, &r.ReasoningTokens, &r.TotalTokens, &r.Cost, &r.Status,
			&r.ErrorMessage, &r.TotalMS, &r.UpstreamTTFB); err != nil {
			return nil, cursor, err
		}
		out = append(out, r)
		last = r.ID
	}
	return out, last, rows.Err()
}

// writeBatch inserts one JSON batch in its own transaction and returns the rows
// that were new. The on-conflict clause makes a rerun a no-op.
func writeBatch(ctx context.Context, target Target, batchID string, events []batchRow) (int64, error) {
	if len(events) == 0 {
		return 0, nil
	}
	payload, err := json.Marshal(events)
	if err != nil {
		return 0, err
	}
	tx, err := target.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, insertSQL, payload, batchID)
	if err != nil {
		return 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}

func startLedger(ctx context.Context, target Target, batchID string, opts Options) error {
	_, err := target.Exec(ctx, startLedgerSQL, batchID, opts.SourcePrefix, "historyimport", "codex-monitor")
	return err
}

func endLedger(ctx context.Context, target Target, batchID string, stats Stats, cause error) error {
	status, detail := "completed", any(nil)
	if cause != nil {
		status, detail = "failed", cause.Error()
	}
	// The run context is usually already canceled when a failure reaches here
	// (Ctrl-C, CLI deadline). Finalizing on a detached context is what stops
	// the ledger from staying 'running' forever.
	_, err := target.Exec(context.WithoutCancel(ctx), endLedgerSQL, batchID, status, stats.Read, stats.Inserted,
		stats.Duplicates, stats.Rejected, stats.First, stats.Last, detail)
	if err == nil && cause != nil {
		return cause
	}
	return err
}
