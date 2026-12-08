package store

import (
	"context"
	"errors"
	"fmt"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"time"
)

func (s *Store) EnqueuePricingRecalc(ctx context.Context, a Audit, origin string, modelIDs []string, all bool, from, to *time.Time, force bool) (string, error) {
	id := uuid.NewString()
	a.TargetID = &id
	err := s.mutate(ctx, a, func(tx pgx.Tx) error {
		_, err := enqueuePricingRecalc(ctx, tx, id, a.Actor, origin, modelIDs, all, from, to, force)
		return err
	})
	return id, err
}

//nolint:gocognit // batch creation resolves global and upstream targets in one atomic enqueue.
func enqueuePricingRecalc(ctx context.Context, tx pgx.Tx, batchID, actor, origin string, modelIDs []string, all bool, from, to *time.Time, force bool) (string, error) {
	if origin != "auto" && origin != "manual" && origin != "correction" {
		origin = "manual"
	}
	if from != nil && to != nil && !from.Before(*to) {
		return "", fmt.Errorf("%w: from_at must be before to_at", ErrTimelineInvalid)
	}
	ids := []string{}
	if all {
		rows, err := tx.Query(ctx, "select model_id from models where archived_at is null order by model_id")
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
		rows, err := tx.Query(ctx, "select model_id from models where model_id=any($1::text[]) and archived_at is null order by model_id", ids)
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
			// The automatic fan-out list is derived from the ledger's bindings,
			// not from the caller's selection: a model archived or purged in
			// between must not roll back an unrelated price publish.
			if origin != "auto" {
				return "", ErrNotFound
			}
			if len(found) == 0 {
				return "", nil
			}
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
		// A ranged job (attribution correction, history rewrite) must cover
		// every binding interval the range touches; a job pinned to the open
		// binding would silently skip events priced by an older ledger.
		intervals, err := recalcIntervals(ctx, tx, modelID, jobFrom, to)
		if err != nil {
			return "", err
		}
		if len(intervals) == 0 {
			// The requested window can end before this model's first binding
			// interval (attribution correction onto a newer model). That is an
			// empty range, not a missing model.
			continue
		}
		for _, iv := range intervals {
			if _, err := tx.Exec(ctx, `insert into pricing_recalc_jobs(id,batch_id,model_id,from_at,to_at,force,ledger_id,ledger_pricing_version,binding_effective_at,binding_next_effective_at,status)
values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'queued')`,
				uuid.NewString(), batchID, modelID, jobFrom, to, jobForce, iv.ledgerID, iv.version, iv.effective, iv.next); err != nil {
				return "", normalize(err)
			}
		}
	}
	if len(ids) > 0 {
		var jobs int
		if err := tx.QueryRow(ctx, `select count(*) from pricing_recalc_jobs where batch_id=$1`, batchID).Scan(&jobs); err != nil {
			return "", normalize(err)
		}
		if jobs == 0 {
			// Every requested model had an empty range; close the batch instead
			// of leaving it queued forever.
			if _, err := tx.Exec(ctx, `update pricing_recalc_batches set status='completed',updated_at=now() where id=$1`, batchID); err != nil {
				return "", normalize(err)
			}
		}
	}
	return batchID, nil
}

// recalcInterval is one binding interval captured by a recalculation job.
type recalcInterval struct {
	ledgerID  string
	version   int64
	effective time.Time
	next      *time.Time
}

// recalcIntervals returns the binding intervals a job must cover. Without a
// range the job follows the model's current open binding; with one it spans
// every interval the range overlaps, so a rebind does not hide older events.
func recalcIntervals(ctx context.Context, tx pgx.Tx, modelID string, from, to *time.Time) ([]recalcInterval, error) {
	var rows pgx.Rows
	var err error
	if from == nil {
		rows, err = tx.Query(ctx, `select b.ledger_id::text,l.pricing_version,b.effective_at,
  (select min(n.effective_at) from model_price_ledger_bindings n where n.model_id=b.model_id and n.effective_at > b.effective_at)
from model_price_ledger_bindings b
join price_ledgers l on l.id=b.ledger_id
where b.model_id=$1 and b.released_at is null`, modelID)
	} else {
		rows, err = tx.Query(ctx, `select b.ledger_id::text,l.pricing_version,b.effective_at,
  coalesce(b.released_at,(select min(n.effective_at) from model_price_ledger_bindings n where n.model_id=b.model_id and n.effective_at > b.effective_at))
from model_price_ledger_bindings b
join price_ledgers l on l.id=b.ledger_id
where b.model_id=$1
  and coalesce(b.released_at,'infinity'::timestamptz) > coalesce($2::timestamptz,'-infinity'::timestamptz)
  and ($3::timestamptz is null or b.effective_at < $3::timestamptz)
order by b.effective_at`, modelID, from, to)
	}
	if err != nil {
		return nil, normalize(err)
	}
	defer rows.Close()
	out := []recalcInterval{}
	for rows.Next() {
		var iv recalcInterval
		if err := rows.Scan(&iv.ledgerID, &iv.version, &iv.effective, &iv.next); err != nil {
			return nil, normalize(err)
		}
		out = append(out, iv)
	}
	if err := rows.Err(); err != nil {
		return nil, normalize(err)
	}
	return out, nil
}

// enqueueAutoRecalc is the in-transaction hook used after a timeline write.
func enqueueAutoRecalc(ctx context.Context, tx pgx.Tx, actor, modelID string, force bool) error {
	return enqueueAutoRecalcFrom(ctx, tx, actor, modelID, nil, force)
}

// enqueueAutoRecalcFrom enqueues the automatic recalculation of one publish. A
// ledger prices every model bound to it, so the batch carries one job per bound
// model rather than only the model whose editor triggered the change.
func enqueueAutoRecalcFrom(ctx context.Context, tx pgx.Tx, actor, modelID string, from *time.Time, force bool) error {
	models, err := boundModelsOfLedger(ctx, tx, modelID)
	if err != nil {
		return err
	}
	if len(models) == 0 {
		models = []string{modelID}
	}
	_, err = enqueuePricingRecalc(ctx, tx, uuid.NewString(), actor, "auto", models, false, from, nil, force)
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
		// A retry re-captures the whole binding identity, not only the version:
		// after a rebind the old ledger and interval would otherwise be priced
		// with the new ledger's revisions.
		tag, err := tx.Exec(ctx, `update pricing_recalc_jobs j
set status='queued',cursor_at=null,cursor_event_id=null,
  error=null,started_at=null,finished_at=null,scanned=0,updated=0,skipped=0,unknown=0,
  -- A ranged job keeps the binding interval it was enqueued for; only an
  -- open-ended job follows the model's current binding on retry.
  ledger_id=case when j.from_at is null then b.ledger_id else j.ledger_id end,
  ledger_pricing_version=case when j.from_at is null then l.pricing_version else j.ledger_pricing_version end,
  binding_effective_at=case when j.from_at is null then b.effective_at else j.binding_effective_at end,
  binding_next_effective_at=case when j.from_at is null then
    (select min(n.effective_at) from model_price_ledger_bindings n
      where n.model_id=j.model_id and n.effective_at > b.effective_at)
    else j.binding_next_effective_at end,
  updated_at=now()
from model_price_ledger_bindings b
join price_ledgers l on l.id=b.ledger_id
where j.batch_id=$1 and j.status in ('failed','cancelled','superseded')
  and b.model_id=j.model_id and b.released_at is null`, batchID)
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
