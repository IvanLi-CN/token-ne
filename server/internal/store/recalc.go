package store

import (
	"context"
	"errors"
	"fmt"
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
	ID            string          `json:"id"`
	BatchID       string          `json:"batch_id"`
	ModelID       string          `json:"model_id"`
	FromAt        *time.Time      `json:"from_at,omitempty"`
	ToAt          *time.Time      `json:"to_at,omitempty"`
	Force         bool            `json:"force"`
	TargetVersion int64           `json:"target_version"`
	Status        string          `json:"status"`
	Scanned       int64           `json:"scanned"`
	Updated       int64           `json:"updated"`
	Skipped       int64           `json:"skipped"`
	Unknown       int64           `json:"unknown"`
	Error         *string         `json:"error,omitempty"`
	CursorAt      *time.Time      `json:"-"`
	CursorEventID *string         `json:"-"`
	StartedAt     *time.Time      `json:"started_at,omitempty"`
	FinishedAt    *time.Time      `json:"finished_at,omitempty"`
	CreatedAt     time.Time       `json:"created_at"`
	UpdatedAt     time.Time       `json:"updated_at"`
	Segments      []RecalcSegment `json:"segments,omitempty"`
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

const recalcJobColumns = `id::text,batch_id::text,model_id,from_at,to_at,force,target_version,status,
scanned,updated,skipped,unknown,error,cursor_at,cursor_event_id::text,started_at,finished_at,created_at,updated_at`

func scanRecalcJob(row pgx.Row) (RecalcJob, error) {
	var j RecalcJob
	err := row.Scan(&j.ID, &j.BatchID, &j.ModelID, &j.FromAt, &j.ToAt, &j.Force, &j.TargetVersion, &j.Status,
		&j.Scanned, &j.Updated, &j.Skipped, &j.Unknown, &j.Error, &j.CursorAt, &j.CursorEventID,
		&j.StartedAt, &j.FinishedAt, &j.CreatedAt, &j.UpdatedAt)
	return j, normalize(err)
}

// EnqueuePricingRecalc creates one batch and one job per selected model. For an
// automatic change only the affected model is queued, and an older queued
// automatic job for that model is cancelled so the worker converges on the
// latest timeline.
func (s *Store) EnqueuePricingRecalc(ctx context.Context, a Audit, origin string, modelIDs []string, all bool, from, to *time.Time, force bool) (string, error) {
	id := uuid.NewString()
	a.TargetID = &id
	err := s.mutate(ctx, a, func(tx pgx.Tx) error {
		_, err := enqueuePricingRecalc(ctx, tx, id, a.Actor, origin, modelIDs, all, from, to, force)
		return err
	})
	return id, err
}

func enqueuePricingRecalc(ctx context.Context, tx pgx.Tx, batchID, actor, origin string, modelIDs []string, all bool, from, to *time.Time, force bool) (string, error) {
	if origin != "auto" && origin != "manual" {
		origin = "manual"
	}
	if from != nil && to != nil && !from.Before(*to) {
		return "", fmt.Errorf("%w: from_at must be before to_at", ErrTimelineInvalid)
	}
	ids := []string{}
	if all {
		rows, err := tx.Query(ctx, "select model_id from models order by model_id")
		if err != nil {
			return "", err
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				return "", err
			}
			ids = append(ids, id)
		}
		if err := rows.Err(); err != nil {
			return "", err
		}
	} else {
		seen := map[string]bool{}
		for _, id := range modelIDs {
			if id != "" && !seen[id] {
				seen[id] = true
				ids = append(ids, id)
			}
		}
		if len(ids) == 0 {
			return "", fmt.Errorf("%w: models is required when all_models is false", ErrTimelineInvalid)
		}
		rows, err := tx.Query(ctx, "select model_id from models where model_id=any($1::text[]) order by model_id", ids)
		if err != nil {
			return "", err
		}
		defer rows.Close()
		found := []string{}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				return "", err
			}
			found = append(found, id)
		}
		if err := rows.Err(); err != nil {
			return "", err
		}
		if len(found) != len(ids) {
			return "", ErrNotFound
		}
		ids = found
	}
	if len(ids) == 0 {
		return "", fmt.Errorf("%w: no models selected", ErrTimelineInvalid)
	}
	var actorArg any
	if actor != "" {
		actorArg = actor
	}
	if _, err := tx.Exec(ctx, `insert into pricing_recalc_batches(id,origin,actor,requested_models,all_models,from_at,to_at,force,status)
values($1,$2,$3,$4::text[],$5,$6,$7,$8,'queued')`, batchID, origin, actorArg, ids, all, from, to, force); err != nil {
		return "", normalize(err)
	}
	if origin == "auto" {
		if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock(hashtext('pricing-recalc-claim'))`); err != nil {
			return "", normalize(err)
		}
	}
	for _, modelID := range ids {
		jobForce, jobFrom := force, from
		if origin == "auto" {
			rows, err := tx.Query(ctx, `update pricing_recalc_jobs j
set status='cancelled',finished_at=now(),updated_at=now()
from pricing_recalc_batches b
where j.batch_id=b.id and b.origin='auto' and j.model_id=$1 and j.status='queued'
returning j.id,j.force,j.from_at`, modelID)
			if err != nil {
				return "", normalize(err)
			}
			cancelled := []string{}
			for rows.Next() {
				var id string
				var carriedForce bool
				var carriedFrom *time.Time
				if err := rows.Scan(&id, &carriedForce, &carriedFrom); err != nil {
					rows.Close()
					return "", normalize(err)
				}
				if carriedForce {
					jobForce = true
				}
				if carriedFrom != nil && (jobFrom == nil || carriedFrom.Before(*jobFrom)) {
					jobFrom = carriedFrom
				}
				cancelled = append(cancelled, id)
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return "", normalize(err)
			}
			for _, id := range cancelled {
				target := id
				if err := writeAudit(ctx, tx, Audit{
					Actor: actor, Action: "pricing.recalc.job.cancelled", TargetType: "pricing_recalc_job",
					TargetID: &target, Payload: []byte(`{"reason":"coalesced"}`),
				}); err != nil {
					return "", normalize(err)
				}
				if err := refreshRecalcBatchStatusOn(ctx, tx, id); err != nil {
					return "", err
				}
			}
			var runningForce bool
			var runningFrom *time.Time
			if err := tx.QueryRow(ctx, `select coalesce(bool_or(j.force),false),min(j.from_at)
from pricing_recalc_jobs j join pricing_recalc_batches b on b.id=j.batch_id
where b.origin='auto' and j.model_id=$1 and j.status='running'`, modelID).Scan(&runningForce, &runningFrom); err != nil {
				return "", normalize(err)
			}
			if runningForce {
				jobForce = true
			}
			if runningFrom != nil && (jobFrom == nil || runningFrom.Before(*jobFrom)) {
				jobFrom = runningFrom
			}
			if jobForce != force || (jobFrom != nil && (from == nil || jobFrom.Before(*from))) {
				if _, err := tx.Exec(ctx, `update pricing_recalc_batches set force=$2,from_at=$3,updated_at=now() where id=$1`, batchID, jobForce, jobFrom); err != nil {
					return "", normalize(err)
				}
			}
		}
		var version int64
		if err := tx.QueryRow(ctx, "select pricing_version from models where model_id=$1", modelID).Scan(&version); err != nil {
			return "", normalize(err)
		}
		if _, err := tx.Exec(ctx, `insert into pricing_recalc_jobs(id,batch_id,model_id,from_at,to_at,force,target_version,status)
values($1,$2,$3,$4,$5,$6,$7,'queued')`, uuid.NewString(), batchID, modelID, jobFrom, to, jobForce, version); err != nil {
			return "", normalize(err)
		}
	}
	return batchID, nil
}

// enqueueAutoRecalc is the in-transaction hook used after a timeline write.
func enqueueAutoRecalc(ctx context.Context, tx pgx.Tx, actor, modelID string, force bool) error {
	return enqueueAutoRecalcFrom(ctx, tx, actor, modelID, nil, force)
}

func enqueueAutoRecalcFrom(ctx context.Context, tx pgx.Tx, actor, modelID string, from *time.Time, force bool) error {
	_, err := enqueuePricingRecalc(ctx, tx, uuid.NewString(), actor, "auto", []string{modelID}, false, from, nil, force)
	return err
}

func scanRecalcBatch(row pgx.Row) (RecalcBatch, error) {
	var b RecalcBatch
	err := row.Scan(&b.ID, &b.Origin, &b.Actor, &b.RequestedModels, &b.AllModels, &b.FromAt, &b.ToAt, &b.Force, &b.Status, &b.CreatedAt, &b.UpdatedAt)
	return b, normalize(err)
}

const recalcBatchColumns = `id::text,origin,actor,requested_models,all_models,from_at,to_at,force,status,created_at,updated_at`

// RecalcBatch reads one batch, its jobs, and each job's segment results.
func (s *Store) RecalcBatch(ctx context.Context, batchID string) (RecalcBatch, error) {
	return readRecalcBatch(ctx, s.Pool, batchID)
}

func readRecalcBatch(ctx context.Context, q timelineQueryer, batchID string) (RecalcBatch, error) {
	b, err := scanRecalcBatch(q.QueryRow(ctx, "select "+recalcBatchColumns+" from pricing_recalc_batches where id=$1", batchID))
	if err != nil {
		return b, err
	}
	rows, err := q.Query(ctx, "select "+recalcJobColumns+" from pricing_recalc_jobs where batch_id=$1 order by created_at,model_id", batchID)
	if err != nil {
		return b, err
	}
	defer rows.Close()
	for rows.Next() {
		j, err := scanRecalcJob(rows)
		if err != nil {
			return b, err
		}
		b.Jobs = append(b.Jobs, j)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return b, err
	}
	rows.Close()
	for i := range b.Jobs {
		segs, err := recalcSegments(ctx, q, b.Jobs[i].ID)
		if err != nil {
			return b, err
		}
		b.Jobs[i].Segments = segs
	}
	return b, nil
}

func recalcSegments(ctx context.Context, q timelineQueryer, jobID string) ([]RecalcSegment, error) {
	rows, err := q.Query(ctx, `select id::text,job_id::text,seq,valid_from,valid_to,price_revision_id::text,status,
scanned,updated,skipped,unknown,error,started_at,finished_at
from pricing_recalc_segments where job_id=$1 order by seq`, jobID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []RecalcSegment{}
	for rows.Next() {
		var seg RecalcSegment
		if err := rows.Scan(&seg.ID, &seg.JobID, &seg.Seq, &seg.ValidFrom, &seg.ValidTo, &seg.PriceRevisionID, &seg.Status,
			&seg.Scanned, &seg.Updated, &seg.Skipped, &seg.Unknown, &seg.Error, &seg.StartedAt, &seg.FinishedAt); err != nil {
			return nil, err
		}
		out = append(out, seg)
	}
	return out, rows.Err()
}

// RecalcBatches lists recent batches with their jobs and segment counters.
func (s *Store) RecalcBatches(ctx context.Context) ([]RecalcBatch, error) {
	rows, err := s.Pool.Query(ctx, "select id::text from pricing_recalc_batches order by created_at desc limit 50")
	if err != nil {
		return nil, err
	}
	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		return []RecalcBatch{}, nil
	}
	out := make([]RecalcBatch, 0, len(ids))
	byID := make(map[string]*RecalcBatch, len(ids))
	brows, err := s.Pool.Query(ctx, "select "+recalcBatchColumns+" from pricing_recalc_batches where id=any($1::uuid[]) order by created_at desc", ids)
	if err != nil {
		return nil, err
	}
	for brows.Next() {
		b, err := scanRecalcBatch(brows)
		if err != nil {
			brows.Close()
			return nil, err
		}
		out = append(out, b)
		byID[b.ID] = &out[len(out)-1]
	}
	brows.Close()
	if err := brows.Err(); err != nil {
		return nil, err
	}
	jobIDs := []string{}
	jrows, err := s.Pool.Query(ctx, "select "+recalcJobColumns+" from pricing_recalc_jobs where batch_id=any($1::uuid[]) order by created_at,model_id", ids)
	if err != nil {
		return nil, err
	}
	for jrows.Next() {
		j, err := scanRecalcJob(jrows)
		if err != nil {
			jrows.Close()
			return nil, err
		}
		if b := byID[j.BatchID]; b != nil {
			b.Jobs = append(b.Jobs, j)
			jobIDs = append(jobIDs, j.ID)
		}
	}
	jrows.Close()
	if err := jrows.Err(); err != nil {
		return nil, err
	}
	if len(jobIDs) == 0 {
		return out, nil
	}
	jobsByID := make(map[string]*RecalcJob, len(jobIDs))
	for bi := range out {
		for ji := range out[bi].Jobs {
			jobsByID[out[bi].Jobs[ji].ID] = &out[bi].Jobs[ji]
		}
	}
	srows, err := s.Pool.Query(ctx, `select id::text,job_id::text,seq,valid_from,valid_to,price_revision_id::text,status,
scanned,updated,skipped,unknown,error,started_at,finished_at
from pricing_recalc_segments where job_id=any($1::uuid[]) order by job_id,seq`, jobIDs)
	if err != nil {
		return nil, err
	}
	for srows.Next() {
		var seg RecalcSegment
		if err := srows.Scan(&seg.ID, &seg.JobID, &seg.Seq, &seg.ValidFrom, &seg.ValidTo, &seg.PriceRevisionID, &seg.Status,
			&seg.Scanned, &seg.Updated, &seg.Skipped, &seg.Unknown, &seg.Error, &seg.StartedAt, &seg.FinishedAt); err != nil {
			srows.Close()
			return nil, err
		}
		if j := jobsByID[seg.JobID]; j != nil {
			j.Segments = append(j.Segments, seg)
		}
	}
	srows.Close()
	if err := srows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// CancelRecalcBatch stops queued and running jobs. A job already inside a
// batch update stops at the next batch boundary.
func (s *Store) CancelRecalcBatch(ctx context.Context, batchID string, a Audit) (RecalcBatch, error) {
	var out RecalcBatch
	err := s.mutate(ctx, a, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock(hashtext('pricing-recalc-claim'))`); err != nil {
			return normalize(err)
		}
		var batchExists int
		if err := tx.QueryRow(ctx, `select 1 from pricing_recalc_batches where id=$1 for update`, batchID).Scan(&batchExists); errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		} else if err != nil {
			return normalize(err)
		}
		tag, err := tx.Exec(ctx, `update pricing_recalc_jobs set status='cancelled',finished_at=now(),updated_at=now()
where batch_id=$1 and status in ('queued','running')`, batchID)
		if err != nil {
			return normalize(err)
		}
		if tag.RowsAffected() == 0 {
			return ErrRecalcTerminal
		}
		if _, err := tx.Exec(ctx, `update pricing_recalc_segments set status='failed',finished_at=coalesce(finished_at,now())
where job_id in (select id from pricing_recalc_jobs where batch_id=$1) and status in ('pending','running')`, batchID); err != nil {
			return normalize(err)
		}
		if _, err := tx.Exec(ctx, `update pricing_recalc_batches set status='cancelled',updated_at=now() where id=$1`, batchID); err != nil {
			return normalize(err)
		}
		out, err = readRecalcBatch(ctx, tx, batchID)
		return err
	})
	return out, err
}

// RetryRecalcBatch requeues failed, cancelled, and superseded jobs. A fresh
// worker run recreates their segment rows.
func (s *Store) RetryRecalcBatch(ctx context.Context, batchID string, a Audit) (RecalcBatch, error) {
	var out RecalcBatch
	err := s.mutate(ctx, a, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock(hashtext('pricing-recalc-claim'))`); err != nil {
			return normalize(err)
		}
		var batchExists int
		if err := tx.QueryRow(ctx, `select 1 from pricing_recalc_batches where id=$1 for update`, batchID).Scan(&batchExists); errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		} else if err != nil {
			return normalize(err)
		}
		if _, err := tx.Exec(ctx, `delete from pricing_recalc_segments where job_id in (
select id from pricing_recalc_jobs where batch_id=$1 and status in ('failed','cancelled','superseded'))`, batchID); err != nil {
			return normalize(err)
		}
		tag, err := tx.Exec(ctx, `update pricing_recalc_jobs set status='queued',cursor_at=null,cursor_event_id=null,
error=null,started_at=null,finished_at=null,scanned=0,updated=0,skipped=0,unknown=0,
target_version=coalesce((select m.pricing_version from models m where m.model_id=pricing_recalc_jobs.model_id),target_version),updated_at=now()
where batch_id=$1 and status in ('failed','cancelled','superseded')`, batchID)
		if err != nil {
			return normalize(err)
		}
		if tag.RowsAffected() == 0 {
			var active bool
			if err := tx.QueryRow(ctx, `select exists(select 1 from pricing_recalc_jobs where batch_id=$1 and status in ('queued','running'))`, batchID).Scan(&active); err != nil {
				return normalize(err)
			}
			if active {
				out, err = readRecalcBatch(ctx, tx, batchID)
				return err
			}
			return ErrRecalcTerminal
		}
		if _, err := tx.Exec(ctx, `update pricing_recalc_batches b set status=case
  when exists(select 1 from pricing_recalc_jobs j where j.batch_id=b.id and j.status='running') then 'running'
  else 'queued' end,updated_at=now() where id=$1`, batchID); err != nil {
			return normalize(err)
		}
		out, err = readRecalcBatch(ctx, tx, batchID)
		return err
	})
	return out, err
}

// ClaimNextRecalcJob marks one queued job running. Stale running jobs are
// returned to the queue so a killed process does not block progress.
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
	states, err := s.ModelTimelineStates(ctx, job.ModelID)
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
	var version int64
	err := s.Pool.QueryRow(ctx, "select pricing_version from models where model_id=$1", job.ModelID).Scan(&version)
	if errors.Is(err, ErrNotFound) || errors.Is(err, pgx.ErrNoRows) {
		return s.finishRecalcJob(ctx, job, "superseded")
	}
	if err != nil {
		return err
	}
	if version != job.TargetVersion {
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
			var pricingVersion int64
			if err := tx.QueryRow(ctx, `select pricing_version from models where model_id=$1 for update`, job.ModelID).Scan(&pricingVersion); err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return errRecalcSuperseded
				}
				return err
			}
			if pricingVersion != job.TargetVersion {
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
order by occurred_at,event_id limit 500`, job.ModelID, job.FromAt, job.ToAt, cursorAt, cursorID)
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
	ID       string
	Cost     *string
	Revision *string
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
		updates = append(updates, recalcUpdate{ID: e.ID, Cost: wantCost, Revision: wantRevision})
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
	if err := tx.QueryRow(ctx, `select m.pricing_version
from models m join pricing_recalc_jobs j on j.model_id=m.model_id where j.id=$1`, jobID).Scan(&pricingVersion); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return errRecalcSuperseded
		}
		return normalize(err)
	}
	if pricingVersion != job.TargetVersion {
		return errRecalcSuperseded
	}
	for _, u := range updates {
		if _, err := tx.Exec(ctx, `update usage_events set cost_usd=$2::numeric,price_revision_id=$3::uuid where event_id=$1 and source='gateway'`, u.ID, u.Cost, u.Revision); err != nil {
			return normalize(err)
		}
		job.Updated++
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
	var pricingVersion int64
	if err := tx.QueryRow(ctx, `select pricing_version from models where model_id=$1`, job.ModelID).Scan(&pricingVersion); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return errRecalcSuperseded
		}
		return err
	}
	if pricingVersion != job.TargetVersion {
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
