package store

import (
	"context"
	"errors"
	"log/slog"
	"strconv"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/cost"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

var (
	errRecalcStopped    = errors.New("price recalculation job is no longer running")
	errRecalcSuperseded = errors.New("price recalculation target is stale")
	ErrRecalcTerminal   = errors.New("price recalculation batch is already terminal")
)

// RecalcBatch groups one manual or automatic recalculation request. Jobs are
// per model so a large all-model repair can make progress model by model.
type RecalcBatch struct {
	ID              string      `json:"id"`
	Origin          string      `json:"origin"`
	Actor           *string     `json:"actor,omitempty"`
	RequestedModels []string    `json:"requested_models"`
	AllModels       bool        `json:"all_models"`
	FromAt          *time.Time  `json:"from_at,omitempty"`
	ToAt            *time.Time  `json:"to_at,omitempty"`
	Force           bool        `json:"force"`
	Status          string      `json:"status"`
	CreatedAt       time.Time   `json:"created_at"`
	UpdatedAt       time.Time   `json:"updated_at"`
	Jobs            []RecalcJob `json:"jobs,omitempty"`
}

// RecalcJob is one model's slice of a batch. Segments record the per-price
// window result the Web panel renders.
type RecalcJob struct {
	ID                     string          `json:"id"`
	BatchID                string          `json:"batch_id"`
	ModelID                string          `json:"model_id"`
	FromAt                 *time.Time      `json:"from_at,omitempty"`
	ToAt                   *time.Time      `json:"to_at,omitempty"`
	Force                  bool            `json:"force"`
	LedgerPricingVersion   int64           `json:"ledger_pricing_version"`
	LedgerID               *string         `json:"ledger_id,omitempty"`
	BindingEffectiveAt     *time.Time      `json:"binding_effective_at,omitempty"`
	BindingNextEffectiveAt *time.Time      `json:"binding_next_effective_at,omitempty"`
	Status                 string          `json:"status"`
	Scanned                int64           `json:"scanned"`
	Updated                int64           `json:"updated"`
	Skipped                int64           `json:"skipped"`
	Unknown                int64           `json:"unknown"`
	Error                  *string         `json:"error,omitempty"`
	CursorAt               *time.Time      `json:"-"`
	CursorEventID          *string         `json:"-"`
	StartedAt              *time.Time      `json:"started_at,omitempty"`
	FinishedAt             *time.Time      `json:"finished_at,omitempty"`
	CreatedAt              time.Time       `json:"created_at"`
	UpdatedAt              time.Time       `json:"updated_at"`
	Segments               []RecalcSegment `json:"segments,omitempty"`
}

// RecalcSegment is one timeline interval and the counters for events that
// matched it. PriceRevisionID is null only for a future/gap row if one is
// recorded.
type RecalcSegment struct {
	ID              string     `json:"id"`
	JobID           string     `json:"job_id"`
	Seq             int        `json:"seq"`
	ValidFrom       time.Time  `json:"valid_from"`
	ValidTo         *time.Time `json:"valid_to"`
	PriceRevisionID *string    `json:"price_revision_id,omitempty"`
	Status          string     `json:"status"`
	Scanned         int64      `json:"scanned"`
	Updated         int64      `json:"updated"`
	Skipped         int64      `json:"skipped"`
	Unknown         int64      `json:"unknown"`
	Error           *string    `json:"error,omitempty"`
	StartedAt       *time.Time `json:"started_at,omitempty"`
	FinishedAt      *time.Time `json:"finished_at,omitempty"`
}

const recalcJobColumns = `id::text,batch_id::text,model_id,from_at,to_at,force,ledger_id::text,ledger_pricing_version,binding_effective_at,binding_next_effective_at,status,
scanned,updated,skipped,unknown,error,cursor_at,cursor_event_id::text,started_at,finished_at,created_at,updated_at`

func scanRecalcJob(row pgx.Row) (RecalcJob, error) {
	var j RecalcJob
	err := row.Scan(&j.ID, &j.BatchID, &j.ModelID, &j.FromAt, &j.ToAt, &j.Force, &j.LedgerID, &j.LedgerPricingVersion, &j.BindingEffectiveAt, &j.BindingNextEffectiveAt, &j.Status,
		&j.Scanned, &j.Updated, &j.Skipped, &j.Unknown, &j.Error, &j.CursorAt, &j.CursorEventID,
		&j.StartedAt, &j.FinishedAt, &j.CreatedAt, &j.UpdatedAt)
	return j, normalize(err)
}

// EnqueuePricingRecalc creates one batch and one job per selected model. For an
// automatic change only the affected model is queued, and an older queued
// automatic job for that model is cancelled so the worker converges on the
// latest timeline.
func (s *Store) ClaimNextRecalcJob(ctx context.Context) (RecalcJob, bool, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return RecalcJob{}, false, err
	}
	defer tx.Rollback(ctx)
	// One worker may claim globally at a time across replicas.
	if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock(hashtext('pricing-recalc-claim'))`); err != nil {
		return RecalcJob{}, false, normalize(err)
	}
	if _, err := tx.Exec(ctx, `update pricing_recalc_jobs set status='queued',updated_at=now()
where status='running' and updated_at < now()-interval '15 minutes'`); err != nil {
		return RecalcJob{}, false, normalize(err)
	}
	job, err := scanRecalcJob(tx.QueryRow(ctx, "select "+recalcJobColumns+` from pricing_recalc_jobs
where status='queued'
  and not exists (select 1 from pricing_recalc_jobs running where running.status='running')
order by created_at,id for update skip locked limit 1`))
	if errors.Is(err, ErrNotFound) {
		return RecalcJob{}, false, nil
	}
	if err != nil {
		return RecalcJob{}, false, err
	}
	var startedAt time.Time
	if err := tx.QueryRow(ctx, `update pricing_recalc_jobs set status='running',started_at=now(),updated_at=now() where id=$1 returning started_at`, job.ID).Scan(&startedAt); err != nil {
		return RecalcJob{}, false, normalize(err)
	}
	job.StartedAt = &startedAt
	if _, err := tx.Exec(ctx, `update pricing_recalc_batches set status='running',updated_at=now() where id=$1 and status='queued'`, job.BatchID); err != nil {
		return RecalcJob{}, false, normalize(err)
	}
	if err := tx.Commit(ctx); err != nil {
		return RecalcJob{}, false, err
	}
	job.Status = "running"
	return job, true, nil
}

// RunPricingRecalc is the process-local worker. It processes one job per tick
// so normal API traffic keeps making progress on a long repair.
func (s *Store) RunPricingRecalc(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		interval = 2 * time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			job, ok, err := s.ClaimNextRecalcJob(ctx)
			if err != nil {
				slog.Error("claim price recalculation job failed", "error", err)
				continue
			}
			if !ok {
				continue
			}
			if err := s.ProcessRecalcJob(ctx, job); err != nil {
				slog.Error("price recalculation job failed", "job", job.ID, "model", job.ModelID, "error", err)
			}
		}
	}
}

// ProcessRecalcJob scans gateway usage for one model and rewrites the stored
// cost and revision when the event-time timeline disagrees. Events whose
// stored revision is absent from the current timeline are left alone unless
// force is set.
func (s *Store) ProcessRecalcJob(ctx context.Context, job RecalcJob) error {
	if job.Status == "queued" {
		var startedAt time.Time
		if err := s.Pool.QueryRow(ctx, `update pricing_recalc_jobs
set status='running',started_at=coalesce(started_at,now()),updated_at=now()
where id=$1 and status='queued' returning started_at`, job.ID).Scan(&startedAt); err != nil {
			return normalize(err)
		}
		job.Status = "running"
		job.StartedAt = &startedAt
	}
	if err := s.checkRecalcTarget(ctx, job); err != nil {
		return err
	}
	var live bool
	if err := s.Pool.QueryRow(ctx, `select exists(select 1 from models where model_id=$1 and archived_at is null)`, job.ModelID).Scan(&live); err != nil {
		return s.failRecalcJob(ctx, job, err)
	}
	if !live {
		return s.finishRecalcJob(ctx, job, "superseded")
	}
	var states []TimelineState
	var err error
	if job.LedgerID != nil && *job.LedgerID != "" {
		states, err = s.timelineStatesForLedger(ctx, job.ModelID, *job.LedgerID)
	} else {
		states, err = s.ModelTimelineStates(ctx, job.ModelID)
	}
	if errors.Is(err, ErrNotFound) {
		return s.finishRecalcJob(ctx, job, "superseded")
	}
	if err != nil {
		return s.failRecalcJob(ctx, job, err)
	}
	global, overrides := splitTimelineStates(states)
	segIndex, err := s.ensureRecalcSegments(ctx, job, states)
	if err != nil {
		if errors.Is(err, errRecalcStopped) {
			return nil
		}
		return s.failRecalcJob(ctx, job, err)
	}
	if err := s.resetRecalcJobIfFresh(ctx, job); err != nil {
		if errors.Is(err, errRecalcStopped) {
			return nil
		}
		return s.failRecalcJob(ctx, job, err)
	}
	claimed := job
	job, err = s.reloadRecalcJob(ctx, job.ID)
	if err != nil {
		return s.failRecalcJob(ctx, claimed, err)
	}
	job.StartedAt = claimed.StartedAt
	// The reload also refreshes counters after a resume.
	for i := range segIndex {
		_ = i
	}
	cursorAt, cursorID := job.CursorAt, job.CursorEventID
	for {
		events, lastAt, lastID, err := s.scanRecalcEvents(ctx, job, cursorAt, cursorID)
		if err != nil {
			return s.failRecalcJob(ctx, job, err)
		}
		if len(events) == 0 {
			break
		}
		updates, touched, unknown := evaluateRecalcEvents(events, global, overrides, job.Force, segIndex)
		job.Unknown += unknown
		if err := s.applyRecalcBatch(ctx, job.ID, events, updates, touched, &job); err != nil {
			if errors.Is(err, errRecalcSuperseded) {
				return s.finishRecalcJob(ctx, job, "superseded")
			}
			if errors.Is(err, errRecalcStopped) {
				return nil
			}
			return s.failRecalcJob(ctx, job, err)
		}
		if lastAt == nil || lastID == nil {
			break
		}
		cursorAt, cursorID = lastAt, lastID
		if selected, err := s.recalcCancelled(ctx, job.ID); err != nil {
			return s.failRecalcJob(ctx, job, err)
		} else if selected {
			return s.finishRecalcJob(ctx, job, "cancelled")
		}
	}
	for key, seg := range segIndex {
		_ = key
		if seg.Status != "completed" {
			seg.Status = "completed"
			seg.FinishedAt = nowPtr()
		}
	}
	if err := s.writeRecalcSegmentTotals(ctx, job, segIndex); err != nil {
		if errors.Is(err, errRecalcSuperseded) {
			return s.finishRecalcJob(ctx, job, "superseded")
		}
		return s.failRecalcJob(ctx, job, err)
	}
	if err := s.finishRecalcJob(ctx, job, "completed"); err != nil {
		if errors.Is(err, errRecalcSuperseded) {
			return s.finishRecalcJob(ctx, job, "superseded")
		}
		return err
	}
	return nil
}

func splitTimelineStates(states []TimelineState) (TimelineState, map[string]TimelineState) {
	var global TimelineState
	overrides := map[string]TimelineState{}
	for _, st := range states {
		if st.Timeline.UpstreamID == nil {
			global = st
		} else {
			overrides[*st.Timeline.UpstreamID] = st
		}
	}
	return global, overrides
}

func nowPtr() *time.Time { v := time.Now().UTC(); return &v }

func segmentKey(seg TimelineSegment) string {
	return seg.PriceRevisionID + "|" + seg.ValidFrom.UTC().Format(time.RFC3339Nano)
}

func (s *Store) checkRecalcTarget(ctx context.Context, job RecalcJob) error {
	if job.LedgerID == nil || *job.LedgerID == "" {
		return s.finishRecalcJob(ctx, job, "superseded")
	}
	var version int64
	err := s.Pool.QueryRow(ctx, `select pricing_version from price_ledgers where id=$1`, *job.LedgerID).Scan(&version)
	if errors.Is(err, ErrNotFound) || errors.Is(err, pgx.ErrNoRows) {
		return s.finishRecalcJob(ctx, job, "superseded")
	}
	if err != nil {
		return err
	}
	// A rebind must not drop a job for its captured interval: the job prices
	// with its own ledger, so only that ledger's version can supersede it.
	if version != job.LedgerPricingVersion {
		return s.finishRecalcJob(ctx, job, "superseded")
	}
	return nil
}

func (s *Store) failRecalcJob(ctx context.Context, job RecalcJob, cause error) error {
	if ctx.Err() != nil || errors.Is(cause, context.Canceled) || errors.Is(cause, context.DeadlineExceeded) {
		// A shutdown or request deadline is not a terminal data failure. Leave
		// the job running so the stale-lease reclaim can resume it.
		return cause
	}
	finishCtx := context.WithoutCancel(ctx)
	message := truncateRunes(cause.Error(), 500)
	target := job.ID
	audit := Audit{
		Actor: "system", Action: "pricing.recalc.job.failed", TargetType: "pricing_recalc_job",
		TargetID: &target, Payload: []byte(`{}`),
	}
	if err := s.mutate(finishCtx, audit, func(tx pgx.Tx) error {
		if _, err := tx.Exec(finishCtx, `select pg_advisory_xact_lock(hashtext('pricing-recalc-claim'))`); err != nil {
			return normalize(err)
		}
		tag, err := tx.Exec(finishCtx, `update pricing_recalc_jobs set status='failed',error=$2,finished_at=now(),updated_at=now()
where id=$1 and status='running' and started_at is not distinct from $3`, job.ID, message, job.StartedAt)
		if err != nil {
			return normalize(err)
		}
		if tag.RowsAffected() == 0 {
			return errRecalcStopped
		}
		if _, err := tx.Exec(finishCtx, `update pricing_recalc_segments set status='failed',finished_at=coalesce(finished_at,now())
where job_id=$1 and status in ('pending','running')`, job.ID); err != nil {
			return normalize(err)
		}
		return refreshRecalcBatchStatusOn(finishCtx, tx, job.ID)
	}); err != nil {
		if errors.Is(err, errRecalcStopped) {
			return nil
		}
		return err
	}
	return cause
}

func (s *Store) finishRecalcJob(ctx context.Context, job RecalcJob, status string) error {
	target := job.ID
	audit := Audit{
		Actor: "system", Action: "pricing.recalc.job." + status, TargetType: "pricing_recalc_job",
		TargetID: &target, Payload: []byte(`{}`),
	}
	err := s.mutate(ctx, audit, func(tx pgx.Tx) error {
		if status == "completed" {
			if job.LedgerID == nil || *job.LedgerID == "" {
				return errRecalcSuperseded
			}
			var pricingVersion int64
			if err := tx.QueryRow(ctx, `select pricing_version from price_ledgers where id=$1 for update`, *job.LedgerID).Scan(&pricingVersion); err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return errRecalcSuperseded
				}
				return err
			}
			if pricingVersion != job.LedgerPricingVersion {
				return errRecalcSuperseded
			}
		}
		if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock(hashtext('pricing-recalc-claim'))`); err != nil {
			return normalize(err)
		}
		tag, err := tx.Exec(ctx, `update pricing_recalc_jobs set status=$2,finished_at=now(),updated_at=now()
where id=$1 and status='running' and started_at is not distinct from $3`, job.ID, status, job.StartedAt)
		if err != nil {
			return normalize(err)
		}
		if tag.RowsAffected() == 0 {
			return errRecalcStopped
		}
		if status != "completed" {
			segmentStatus := "failed"
			if status == "superseded" {
				segmentStatus = "skipped"
			}
			if _, err := tx.Exec(ctx, `update pricing_recalc_segments set status=$2,finished_at=coalesce(finished_at,now())
where job_id=$1 and status in ('pending','running')`, job.ID, segmentStatus); err != nil {
				return normalize(err)
			}
		}
		return refreshRecalcBatchStatusOn(ctx, tx, job.ID)
	})
	if errors.Is(err, errRecalcStopped) {
		return nil
	}
	return err
}

func (s *Store) refreshRecalcBatchStatus(ctx context.Context, jobID string) error {
	return refreshRecalcBatchStatusOn(ctx, s.Pool, jobID)
}

func refreshRecalcBatchStatusOn(ctx context.Context, q timelineQueryer, jobID string) error {
	_, err := q.Exec(ctx, `update pricing_recalc_batches b
set status=case
  when exists(select 1 from pricing_recalc_jobs j where j.batch_id=b.id and j.status in ('queued','running')) then 'running'
  when exists(select 1 from pricing_recalc_jobs j where j.batch_id=b.id and j.status='failed') then 'failed'
  when exists(select 1 from pricing_recalc_jobs j where j.batch_id=b.id and j.status='completed') then 'completed'
  else 'cancelled' end,
updated_at=now()
where b.id=(select batch_id from pricing_recalc_jobs where id=$1)`, jobID)
	return normalize(err)
}

func (s *Store) reloadRecalcJob(ctx context.Context, jobID string) (RecalcJob, error) {
	return scanRecalcJob(s.Pool.QueryRow(ctx, "select "+recalcJobColumns+" from pricing_recalc_jobs where id=$1", jobID))
}

func (s *Store) resetRecalcJobIfFresh(ctx context.Context, job RecalcJob) error {
	if job.CursorAt != nil {
		return nil
	}
	tag, err := s.Pool.Exec(ctx, `update pricing_recalc_jobs set scanned=0,updated=0,skipped=0,unknown=0,cursor_at=null,cursor_event_id=null
where id=$1 and status='running' and started_at is not distinct from $2`, job.ID, job.StartedAt)
	if err != nil {
		return normalize(err)
	}
	if tag.RowsAffected() == 0 {
		return errRecalcStopped
	}
	return nil
}

// ensureRecalcSegments creates the per-timeline-segment rows once per job and
// returns the in-memory index used while scanning.
func (s *Store) ensureRecalcSegments(ctx context.Context, job RecalcJob, states []TimelineState) (map[string]*RecalcSegment, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	var status string
	var startedAt *time.Time
	if err := tx.QueryRow(ctx, `select status,started_at from pricing_recalc_jobs where id=$1 for update`, job.ID).Scan(&status, &startedAt); err != nil {
		return nil, normalize(err)
	}
	if status != "running" || (job.StartedAt != nil && (startedAt == nil || !startedAt.Equal(*job.StartedAt))) {
		return nil, errRecalcStopped
	}
	existing, err := recalcSegments(ctx, tx, job.ID)
	if err != nil {
		return nil, err
	}
	index := map[string]*RecalcSegment{}
	if len(existing) > 0 {
		for i := range existing {
			seg := &existing[i]
			if seg.PriceRevisionID != nil {
				index[*seg.PriceRevisionID+"|"+seg.ValidFrom.UTC().Format(time.RFC3339Nano)] = seg
			}
		}
		return index, nil
	}
	seq := 0
	for _, st := range states {
		for _, raw := range st.Raw {
			id := uuid.NewString()
			if _, err := tx.Exec(ctx, `insert into pricing_recalc_segments(id,job_id,seq,valid_from,valid_to,price_revision_id,status)
values($1,$2,$3,$4,$5,$6,'pending')`, id, job.ID, seq, raw.ValidFrom, raw.ValidTo, raw.PriceRevisionID); err != nil {
				var pgErr *pgconn.PgError
				if errors.As(err, &pgErr) && pgErr.Code == "23505" {
					return nil, errRecalcStopped
				}
				return nil, normalize(err)
			}
			rev := raw.PriceRevisionID
			seg := &RecalcSegment{ID: id, JobID: job.ID, Seq: seq, ValidFrom: raw.ValidFrom, ValidTo: raw.ValidTo, PriceRevisionID: &rev, Status: "pending"}
			index[segmentKey(raw)] = seg
			seq++
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return index, nil
}

type recalcEvent struct {
	ID              string
	OccurredAt      time.Time
	UpstreamID      *string
	Cost            *string
	PriceRevisionID *string
	TextInput       *int64
	TextOutput      *int64
	Input           *int64
	Cached          *int64
	CacheWrite      *int64
	AudioIn         *int64
	AudioOut        *int64
	Output          *int64
	ImageIn         *int64
	CachedImageIn   *int64
	ImageOut        *int64
	Reasoning       *int64
}

func (e recalcEvent) usage() cost.Usage {
	return cost.Usage{
		TextInput: e.TextInput, TextOutput: e.TextOutput,
		Input: e.Input, Cached: e.Cached, CacheWrite: e.CacheWrite,
		AudioIn: e.AudioIn, AudioOut: e.AudioOut, Reasoning: e.Reasoning, Output: e.Output,
		ImageIn: e.ImageIn, CachedImageIn: e.CachedImageIn, ImageOut: e.ImageOut,
	}
}

func (s *Store) scanRecalcEvents(ctx context.Context, job RecalcJob, cursorAt *time.Time, cursorID *string) ([]recalcEvent, *time.Time, *string, error) {
	rows, err := s.Pool.Query(ctx, `select event_id::text,occurred_at,upstream_id::text,cost_usd::text,price_revision_id::text,
text_input_tokens,text_output_tokens,input_tokens,cached_input_tokens,cache_write_tokens,
audio_input_tokens,audio_output_tokens,output_tokens,image_input_tokens,cached_image_input_tokens,image_output_tokens,reasoning_tokens
from usage_events
where source='gateway' and ((resolved_model is not null and resolved_model=$1) or (resolved_model is null and requested_model=$1))
  and ($2::timestamptz is null or occurred_at >= $2)
  and ($3::timestamptz is null or occurred_at < $3)
  and ($4::timestamptz is null or occurred_at > $4 or (occurred_at = $4 and event_id > $5::uuid))
  and ($6::timestamptz is null or occurred_at >= $6)
  and ($7::timestamptz is null or occurred_at < $7)
  and ($8::uuid is null or exists (
      select 1 from model_price_ledger_bindings b
      where b.model_id=coalesce(usage_events.resolved_model, usage_events.requested_model)
        and b.ledger_id=$8
        and b.effective_at <= usage_events.occurred_at
        and (b.released_at is null or b.released_at > usage_events.occurred_at)))
order by occurred_at,event_id limit 500`, job.ModelID, job.FromAt, job.ToAt, cursorAt, cursorID,
		job.BindingEffectiveAt, job.BindingNextEffectiveAt, job.LedgerID)
	if err != nil {
		return nil, nil, nil, err
	}
	defer rows.Close()
	out := []recalcEvent{}
	var lastAt *time.Time
	var lastID *string
	for rows.Next() {
		var e recalcEvent
		if err := rows.Scan(&e.ID, &e.OccurredAt, &e.UpstreamID, &e.Cost, &e.PriceRevisionID,
			&e.TextInput, &e.TextOutput, &e.Input, &e.Cached, &e.CacheWrite,
			&e.AudioIn, &e.AudioOut, &e.Output, &e.ImageIn, &e.CachedImageIn, &e.ImageOut, &e.Reasoning); err != nil {
			return nil, nil, nil, err
		}
		at := e.OccurredAt
		id := e.ID
		lastAt, lastID = &at, &id
		out = append(out, e)
	}
	return out, lastAt, lastID, rows.Err()
}

type recalcUpdate struct {
	ID         string
	Cost       *string
	Revision   *string
	OccurredAt time.Time
}

func findTimelineSegment(segs []TimelineSegment, at time.Time) *TimelineSegment {
	for i := range segs {
		if !segs[i].ValidFrom.After(at) && (segs[i].ValidTo == nil || segs[i].ValidTo.After(at)) {
			return &segs[i]
		}
	}
	return nil
}

// evaluateRecalcEvents computes expected costs and increments the job and
// segment counters. It returns only rows that need a write.
func evaluateRecalcEvents(events []recalcEvent, global TimelineState, overrides map[string]TimelineState, force bool, segIndex map[string]*RecalcSegment) ([]recalcUpdate, map[*RecalcSegment]bool, int64) {
	updates := []recalcUpdate{}
	touched := map[*RecalcSegment]bool{}
	var unknown int64
	for _, e := range events {
		var expected *TimelineSegment
		if e.UpstreamID != nil {
			if st, ok := overrides[*e.UpstreamID]; ok {
				expected = findTimelineSegment(st.Raw, e.OccurredAt)
			}
		}
		if expected == nil {
			expected = findTimelineSegment(global.Raw, e.OccurredAt)
		}
		var seg *RecalcSegment
		if expected != nil {
			seg = segIndex[segmentKey(*expected)]
		}
		if seg != nil {
			seg.Scanned++
			touched[seg] = true
		}
		var wantCost, wantRevision *string
		if expected != nil {
			priced, ok := cost.Calculate(timelineCostPrices(*expected), timelineCostTiers(*expected), e.usage())
			rev := expected.PriceRevisionID
			wantRevision = &rev
			if !ok {
				if sameOptionalString(e.Cost, nil) && sameOptionalString(e.PriceRevisionID, wantRevision) {
					unknown++
					if seg != nil {
						seg.Unknown++
					}
					continue
				}
				// Keep the expected revision even when the cost is unknown; a
				// stale revision must not survive forever just because a token
				// dimension is absent.
				wantCost = nil
			} else {
				wantCost = priced
			}
		}
		if sameOptionalString(e.Cost, wantCost) && sameOptionalString(e.PriceRevisionID, wantRevision) {
			if seg != nil {
				seg.Skipped++
			}
			continue
		}
		if expected == nil && !force {
			if seg != nil {
				seg.Skipped++
			}
			continue
		}
		updates = append(updates, recalcUpdate{ID: e.ID, Cost: wantCost, Revision: wantRevision, OccurredAt: e.OccurredAt})
		if seg != nil {
			seg.Updated++
		}
	}
	return updates, touched, unknown
}

func sameOptionalString(a, b *string) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

func (s *Store) applyRecalcBatch(ctx context.Context, jobID string, events []recalcEvent, updates []recalcUpdate, touched map[*RecalcSegment]bool, job *RecalcJob) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var status string
	var startedAt *time.Time
	if err := tx.QueryRow(ctx, `select status,started_at from pricing_recalc_jobs where id=$1 for update`, jobID).Scan(&status, &startedAt); err != nil {
		return normalize(err)
	}
	if status != "running" {
		return errRecalcStopped
	}
	if job.StartedAt != nil && (startedAt == nil || !startedAt.Equal(*job.StartedAt)) {
		return errRecalcSuperseded
	}
	var pricingVersion int64
	if err := tx.QueryRow(ctx, `select l.pricing_version
from pricing_recalc_jobs j
join price_ledgers l on l.id=j.ledger_id
where j.id=$1`, jobID).Scan(&pricingVersion); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return errRecalcSuperseded
		}
		return normalize(err)
	}
	if pricingVersion != job.LedgerPricingVersion {
		return errRecalcSuperseded
	}
	repricedHours := make([]time.Time, 0, len(updates))
	for _, u := range updates {
		if _, err := tx.Exec(ctx, `update usage_events
set cost_usd=$2::numeric,price_revision_id=$3::uuid,
    price_resolution_state=case when $3::uuid is null then 'unpriced_gap' else 'resolved' end
where event_id=$1 and source='gateway'`, u.ID, u.Cost, u.Revision); err != nil {
			return normalize(err)
		}
		repricedHours = append(repricedHours, u.OccurredAt)
		job.Updated++
	}
	// Repriced hours must be re-aggregated: once their raw rows are pruned the
	// bucket is the only source, and it still holds the old cost.
	if err := markRollupHoursDirty(ctx, tx, rollupHoursOf(repricedHours)); err != nil {
		return normalize(err)
	}
	job.Scanned += int64(len(events))
	job.Skipped = job.Scanned - job.Updated - job.Unknown
	if len(events) > 0 {
		last := events[len(events)-1]
		job.CursorAt = &last.OccurredAt
		job.CursorEventID = &last.ID
	}
	if _, err := tx.Exec(ctx, `update pricing_recalc_jobs set scanned=$2,updated=$3,skipped=$4,unknown=$5,cursor_at=$6,cursor_event_id=$7::uuid,updated_at=now() where id=$1`,
		job.ID, job.Scanned, job.Updated, job.Skipped, job.Unknown, job.CursorAt, job.CursorEventID); err != nil {
		return normalize(err)
	}
	for seg := range touched {
		if _, err := tx.Exec(ctx, `update pricing_recalc_segments set scanned=$2,updated=$3,skipped=$4,unknown=$5,status='running',started_at=coalesce(started_at,now()) where id=$1`,
			seg.ID, seg.Scanned, seg.Updated, seg.Skipped, seg.Unknown); err != nil {
			return normalize(err)
		}
	}
	return tx.Commit(ctx)
}

func (s *Store) writeRecalcSegmentTotals(ctx context.Context, job RecalcJob, index map[string]*RecalcSegment) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var status string
	var startedAt *time.Time
	if err := tx.QueryRow(ctx, `select status,started_at from pricing_recalc_jobs where id=$1 for update`, job.ID).Scan(&status, &startedAt); err != nil {
		return normalize(err)
	}
	if status != "running" || (job.StartedAt != nil && (startedAt == nil || !startedAt.Equal(*job.StartedAt))) {
		return errRecalcStopped
	}
	if job.LedgerID == nil || *job.LedgerID == "" {
		return errRecalcSuperseded
	}
	var pricingVersion int64
	if err := tx.QueryRow(ctx, `select pricing_version from price_ledgers where id=$1`, *job.LedgerID).Scan(&pricingVersion); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return errRecalcSuperseded
		}
		return err
	}
	if pricingVersion != job.LedgerPricingVersion {
		return errRecalcSuperseded
	}
	for _, seg := range index {
		if _, err := tx.Exec(ctx, `update pricing_recalc_segments set scanned=$2,updated=$3,skipped=$4,unknown=$5,status=$6,finished_at=case when $6='completed' then now() else finished_at end where id=$1`,
			seg.ID, seg.Scanned, seg.Updated, seg.Skipped, seg.Unknown, seg.Status); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func (s *Store) recalcCancelled(ctx context.Context, jobID string) (bool, error) {
	var status string
	err := s.Pool.QueryRow(ctx, `select status from pricing_recalc_jobs where id=$1`, jobID).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	return status != "running", nil
}

func priceText(v *float64) *string {
	if v == nil {
		return nil
	}
	s := strconv.FormatFloat(*v, 'f', 6, 64)
	return &s
}

func timelineCostPrices(seg TimelineSegment) cost.Prices {
	return cost.Prices{
		Input: priceText(seg.Input), Cached: priceText(seg.Cached), CacheWrite: priceText(seg.CacheWrite),
		AudioIn: priceText(seg.AudioIn), AudioOut: priceText(seg.AudioOut), Reasoning: priceText(seg.Reasoning), Output: priceText(seg.Output),
		ImageIn: priceText(seg.ImageIn), CachedImageIn: priceText(seg.CachedImageIn), ImageOut: priceText(seg.ImageOut),
	}
}

func timelineCostTiers(seg TimelineSegment) []cost.Tier {
	out := make([]cost.Tier, len(seg.Tiers))
	for i, t := range seg.Tiers {
		out[i] = cost.Tier{
			ThresholdTokens: t.ThresholdTokens,
			Input:           priceText(t.Input), Cached: priceText(t.Cached), CacheWrite: priceText(t.CacheWrite),
			AudioIn: priceText(t.AudioIn), AudioOut: priceText(t.AudioOut), Reasoning: priceText(t.Reasoning), Output: priceText(t.Output),
			ImageIn: priceText(t.ImageIn), CachedImageIn: priceText(t.CachedImageIn), ImageOut: priceText(t.ImageOut),
		}
	}
	return out
}
