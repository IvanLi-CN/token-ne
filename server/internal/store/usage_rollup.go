package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// latencyThresholdsSQL defines the fixed log-scale histogram buckets. With 21
// thresholds width_bucket returns 0..21; bucket 0 is <1ms, bucket 20 is
// [524288,1048576) and bucket 21 is >=1048576ms. The reader keeps a 23rd slot
// so the array length stays fixed even if the last threshold is raised.
const latencyThresholdsSQL = `ARRAY[1,2,4,8,16,32,64,128,256,512,1024,2048,4096,8192,16384,32768,65536,131072,262144,524288,1048576]`

// rollupWriterLockKey serializes every transaction that replaces an hour bucket
// or removes raw rows an hour still needs. It is a fixed constant rather than a
// hash so the value never depends on server version or cluster state.
const rollupWriterLockKey int64 = 4652674419873210

// lockRollupWriters takes the transaction-scoped advisory lock shared by the
// rollup writer and the usage prune passes. Replacing an hour is idempotent on
// its own, but two overlapping passes each delete the bucket inside their own
// snapshot and then reinsert: a dimension the newer pass removed survives from
// the older one, the events it describes are counted twice, and no mark is left
// to repair them. A prune is the mirror hazard, cutting an hour in half while a
// pass aggregates it.
func lockRollupWriters(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `select pg_advisory_xact_lock($1)`, rollupWriterLockKey)
	return err
}

// RollupUsage aggregates complete gateway hours into usage_rollup_hourly.
// The upsert replaces the whole bucket, so late events and source corrections
// are reflected without double counting. Imported history is excluded: it is
// permanent in usage_events and is never pruned.
func (s *Store) RollupUsage(ctx context.Context, from, to time.Time) (int64, error) {
	from = from.UTC().Truncate(time.Hour)
	to = to.UTC().Truncate(time.Hour)
	if !from.Before(to) {
		return 0, errors.New("rollup range must cover at least one hour")
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := lockRollupWriters(ctx, tx); err != nil {
		return 0, err
	}
	// Record the marks this pass may clear before any aggregate statement runs.
	// Matching them by value on the way out is what makes the clear safe: a mark
	// re-raised by a transaction that commits during this pass carries a new
	// marked_at and therefore survives. Comparing transaction ids or clocks
	// instead needs an epoch-aware xid comparison (row xmin is 32-bit and wraps)
	// or two clocks that may disagree, and both fail in reachable states.
	marks, err := tx.Query(ctx, `select bucket_start, marked_at from usage_rollup_dirty_hours
where bucket_start >= $1 and bucket_start < $2`, from, to)
	if err != nil {
		return 0, err
	}
	var markedHours, markedAt []time.Time
	for marks.Next() {
		var hour, at time.Time
		if err := marks.Scan(&hour, &at); err != nil {
			marks.Close()
			return 0, err
		}
		markedHours = append(markedHours, hour)
		markedAt = append(markedAt, at)
	}
	marks.Close()
	if err := marks.Err(); err != nil {
		return 0, err
	}
	// The hour is deleted before it is rebuilt so no stale dimension bucket
	// survives. Hours a prune cut in half are excluded: their bucket is the
	// complete record and rebuilding them would replace it with the fragment.
	cut, err := cutHours(ctx, tx, from, to)
	if err != nil {
		return 0, err
	}
	if cut == nil {
		cut = []time.Time{}
	}
	if err := deleteHourBuckets(ctx, tx, from, to, cut); err != nil {
		return 0, err
	}
	tag, err := tx.Exec(ctx, `
insert into usage_rollup_hourly (
 bucket_start, source, requested_model, resolved_model, upstream_id, downstream_key_id, reasoning_effort,
 requests, success_requests, failure_requests, attempts, cost_known_requests, total_tokens,
 input_tokens, text_input_tokens, cached_input_tokens, cached_input_tokens_paired, input_tokens_paired,
 cache_write_tokens, audio_input_tokens, image_input_tokens, cached_image_input_tokens,
 output_tokens, text_output_tokens, reasoning_tokens, audio_output_tokens, image_output_tokens, cost_usd,
 request_bytes, response_bytes
)
select date_trunc('hour', occurred_at at time zone 'UTC') at time zone 'UTC',
 source, requested_model, resolved_model, upstream_id, downstream_key_id, reasoning_effort,
 coalesce(sum(request_count),0),
 coalesce(sum(success_count),0),
 coalesce(sum(failure_count),0),
 coalesce(sum(attempt_count),0),
 coalesce(sum(request_count) filter (where cost_usd is not null),0),
 coalesce(sum(total_tokens),0),
 coalesce(sum(input_tokens),0),
 coalesce(sum(text_input_tokens),0),
 coalesce(sum(cached_input_tokens),0),
 coalesce(sum(cached_input_tokens) filter (where input_tokens is not null),0),
 coalesce(sum(input_tokens) filter (where cached_input_tokens is not null),0),
 coalesce(sum(cache_write_tokens),0),
 coalesce(sum(audio_input_tokens),0),
 coalesce(sum(image_input_tokens),0),
 coalesce(sum(cached_image_input_tokens),0),
 coalesce(sum(output_tokens),0),
 coalesce(sum(text_output_tokens),0),
 coalesce(sum(reasoning_tokens),0),
 coalesce(sum(audio_output_tokens),0),
 coalesce(sum(image_output_tokens),0),
 sum(cost_usd),
 coalesce(sum(coalesce(request_bytes_downstream, request_bytes)),0),
 coalesce(sum(coalesce(response_bytes_downstream, response_bytes)),0)
from usage_events
where source = 'gateway' and occurred_at >= $1 and occurred_at < $2
  and not (date_trunc('hour', occurred_at at time zone 'UTC') at time zone 'UTC' = any($3::timestamptz[]))
group by 1,2,3,4,5,6,7
on conflict (bucket_start, source, requested_model, resolved_model, upstream_id, downstream_key_id, reasoning_effort)
do update set
 requests = excluded.requests,
 success_requests = excluded.success_requests,
 failure_requests = excluded.failure_requests,
 attempts = excluded.attempts,
 cost_known_requests = excluded.cost_known_requests,
 total_tokens = excluded.total_tokens,
 input_tokens = excluded.input_tokens,
 text_input_tokens = excluded.text_input_tokens,
 cached_input_tokens = excluded.cached_input_tokens,
 cached_input_tokens_paired = excluded.cached_input_tokens_paired,
 input_tokens_paired = excluded.input_tokens_paired,
 cache_write_tokens = excluded.cache_write_tokens,
 audio_input_tokens = excluded.audio_input_tokens,
 image_input_tokens = excluded.image_input_tokens,
 cached_image_input_tokens = excluded.cached_image_input_tokens,
 output_tokens = excluded.output_tokens,
 text_output_tokens = excluded.text_output_tokens,
 reasoning_tokens = excluded.reasoning_tokens,
 audio_output_tokens = excluded.audio_output_tokens,
 image_output_tokens = excluded.image_output_tokens,
 cost_usd = excluded.cost_usd,
 request_bytes = excluded.request_bytes,
 response_bytes = excluded.response_bytes,
 updated_at = now()`, from, to, cut)
	if err != nil {
		return 0, err
	}
	latencySQL := `
with base as (
 select date_trunc('hour', occurred_at at time zone 'UTC') at time zone 'UTC' as bucket_start,
  source,
  width_bucket(duration_ms, ` + latencyThresholdsSQL + `) as duration_bucket,
  width_bucket(ttft_ms, ` + latencyThresholdsSQL + `) as ttft_bucket,
  duration_ms, ttft_ms
 from usage_events
 where source = 'gateway' and occurred_at >= $1 and occurred_at < $2
  and not (date_trunc('hour', occurred_at at time zone 'UTC') at time zone 'UTC' = any($3::timestamptz[]))
), hours as (
 select distinct bucket_start, source from base
), duration_counts as (
 select bucket_start, source, duration_bucket as bucket, count(*)::bigint as n
 from base where duration_ms is not null group by 1,2,3
), ttft_counts as (
 select bucket_start, source, ttft_bucket as bucket, count(*)::bigint as n
 from base where ttft_ms is not null group by 1,2,3
), ttft_sums as (
 select bucket_start, source, coalesce(sum(ttft_ms),0)::bigint as total
 from base where ttft_ms is not null group by 1,2
), buckets as (
 select generate_series(0,22) as bucket
)
insert into usage_rollup_latency_hourly(bucket_start, source, duration_hist, ttft_hist, ttft_sum_ms)
select h.bucket_start, h.source,
 array_agg(coalesce(d.n,0) order by b.bucket)::bigint[],
 array_agg(coalesce(t.n,0) order by b.bucket)::bigint[],
 coalesce(max(s.total),0)
from hours h
cross join buckets b
left join duration_counts d on d.bucket_start=h.bucket_start and d.source=h.source and d.bucket=b.bucket
left join ttft_counts t on t.bucket_start=h.bucket_start and t.source=h.source and t.bucket=b.bucket
left join ttft_sums s on s.bucket_start=h.bucket_start and s.source=h.source
group by 1,2
on conflict (bucket_start, source) do update set
 duration_hist = excluded.duration_hist,
 ttft_hist = excluded.ttft_hist,
 ttft_sum_ms = excluded.ttft_sum_ms,
 updated_at = now()`
	if _, err := tx.Exec(ctx, latencySQL, from, to, cut); err != nil {
		return 0, err
	}
	if err := rollupConversationUsage(ctx, tx, from, to, cut, false); err != nil {
		return 0, err
	}
	if err := rollupUpstreamUsage(ctx, tx, from, to, cut, false); err != nil {
		return 0, err
	}
	if err := rollupModelUsage(ctx, tx, from, to, cut, false); err != nil {
		return 0, err
	}
	if len(cut) > 0 {
		if err := rollupConversationUsage(ctx, tx, from, to, cut, true); err != nil {
			return 0, err
		}
		if err := rollupUpstreamUsage(ctx, tx, from, to, cut, true); err != nil {
			return 0, err
		}
		if err := rollupModelUsage(ctx, tx, from, to, cut, true); err != nil {
			return 0, err
		}
		if err := backfillCutNetworkBytes(ctx, tx, from, to, cut); err != nil {
			return 0, err
		}
	}
	if err := clearRollupMarks(ctx, tx, markedHours, markedAt); err != nil {
		return 0, err
	}

	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}

// backfillCutNetworkBytes fills the network columns introduced by migration
// 00061 for a cut hour whose existing bucket predates those columns. The guard
// keeps later passes from replacing already-populated byte totals with the
// surviving raw fragment.
func backfillCutNetworkBytes(ctx context.Context, tx pgx.Tx, from, to time.Time, cut []time.Time) error {
	_, err := tx.Exec(ctx, `
with raw as (
 select date_trunc('hour', occurred_at at time zone 'UTC') at time zone 'UTC' as bucket_start,
  source, requested_model, resolved_model, upstream_id, downstream_key_id, reasoning_effort,
  coalesce(sum(coalesce(request_bytes_downstream, request_bytes)),0) as request_bytes,
  coalesce(sum(coalesce(response_bytes_downstream, response_bytes)),0) as response_bytes
 from usage_events
 where source = 'gateway' and occurred_at >= $1 and occurred_at < $2
  and date_trunc('hour', occurred_at at time zone 'UTC') at time zone 'UTC' = any($3::timestamptz[])
 group by 1,2,3,4,5,6,7
)
update usage_rollup_hourly r
set request_bytes = raw.request_bytes, response_bytes = raw.response_bytes, updated_at = now()
from raw
where r.bucket_start = raw.bucket_start
 and r.source = raw.source
 and r.requested_model is not distinct from raw.requested_model
 and r.resolved_model is not distinct from raw.resolved_model
 and r.upstream_id is not distinct from raw.upstream_id
 and r.downstream_key_id is not distinct from raw.downstream_key_id
 and r.reasoning_effort is not distinct from raw.reasoning_effort
 and r.request_bytes = 0 and r.response_bytes = 0`, from, to, cut)
	return err
}

// clearRollupMarks drops the marks this pass consumed. Matching on both
// bucket_start and marked_at is what keeps a mark re-raised by a transaction
// that committed after the read: the re-raise carries a newer marked_at and
// therefore survives to be re-aggregated. Matching on bucket_start alone would
// delete it and freeze the hour at the totals this pass computed.
func clearRollupMarks(ctx context.Context, tx pgx.Tx, hours, markedAt []time.Time) error {
	if len(hours) == 0 {
		return nil
	}
	_, err := tx.Exec(ctx, `delete from usage_rollup_dirty_hours d
using unnest($1::timestamptz[], $2::timestamptz[]) as v(bucket_start, marked_at)
where d.bucket_start = v.bucket_start and d.marked_at = v.marked_at`, hours, markedAt)
	return err
}

// deleteHourBuckets drops every gateway bucket of [from, to) so the following
// inserts rebuild each hour from its current raw rows. Without it a dimension
// combination that vanished from the hour (a corrected resolved_model, a
// deleted attempt) has no row in the aggregate and survives as a phantom
// bucket that every later read still sums.
//
// The delete stays inside gateway because this pass only rebuilds gateway
// hours. An imported hour is aggregated once from raw rows that are permanent
// and never re-aggregated here, so dropping it would leave the hour missing
// from the read surfaces as soon as it crossed the retention cutoff.
func deleteHourBuckets(ctx context.Context, tx pgx.Tx, from, to time.Time, skip []time.Time) error {
	for _, table := range []string{"usage_rollup_hourly", "usage_rollup_latency_hourly"} {
		if _, err := tx.Exec(ctx, `delete from `+table+` where bucket_start >= $1 and bucket_start < $2 and source = 'gateway' and not (bucket_start = any($3::timestamptz[]))`, from, to, skip); err != nil {
			return err
		}
	}
	for _, table := range []string{"usage_conversation_rollup_hourly", "usage_upstream_rollup_hourly", "usage_model_rollup_hourly"} {
		if _, err := tx.Exec(ctx, `delete from `+table+` where bucket_start >= $1 and bucket_start < $2 and not (bucket_start = any($3::timestamptz[]))`, from, to, skip); err != nil {
			return err
		}
	}
	return nil
}

// cutHours lists the hours in [from, to) whose bucket records more requests than
// raw rows still survive. A prune removes a prefix in time, so such an hour was
// cut in the middle: the bucket is the complete record and the surviving rows
// are only the fragment the prune did not reach. Rebuilding it would replace the
// complete record with the fragment, permanently under-counting that hour.
//
// The comparison is the only reliable evidence. Inferring the frontier from the
// oldest surviving row is not enough: ingestion accepts an arbitrarily old
// occurred_at, so one replayed row below the real frontier moves that inference
// down and exposes every hour between it and the frontier to a rebuild.
//
// Both sides count requests, not rows: a gateway row may stand for more than one
// request (request_count), so comparing the bucket's sum against count(*) would
// classify an intact hour as cut and freeze it forever.
func cutHours(ctx context.Context, tx pgx.Tx, from, to time.Time) ([]time.Time, error) {
	rows, err := tx.Query(ctx, `
select b.bucket_start
from (select bucket_start, sum(requests) as requests
      from usage_rollup_hourly
      where source = 'gateway' and bucket_start >= $1 and bucket_start < $2
      group by 1) b
left join (select date_trunc('hour', occurred_at at time zone 'UTC') at time zone 'UTC' as hour,
                  coalesce(sum(request_count),0) as raw
           from usage_events
           where source = 'gateway' and occurred_at >= $1 and occurred_at < $2
           group by 1) r on r.hour = b.bucket_start
where coalesce(r.raw, 0) < b.requests`, from, to)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[time.Time])
}

// RollupProgress is the durable cursor used before pruning. ResumeFrom is set
// before a chunk starts and survives a crash; CoveredThrough only advances
// after every chunk and dirty hour has succeeded.
type RollupProgress struct {
	ResumeFrom     *time.Time
	CoveredThrough *time.Time
}

func (s *Store) RollupProgress(ctx context.Context) (RollupProgress, error) {
	var p RollupProgress
	err := s.Pool.QueryRow(ctx, `select resume_from, covered_through from usage_rollup_progress where id = true`).Scan(&p.ResumeFrom, &p.CoveredThrough)
	return p, err
}

func (s *Store) SetRollupResume(ctx context.Context, at time.Time) error {
	_, err := s.Pool.Exec(ctx, `insert into usage_rollup_progress (id, resume_from) values (true, $1)
on conflict (id) do update set resume_from = excluded.resume_from, updated_at = now()`, at.UTC())
	return err
}

func (s *Store) ClearRollupResume(ctx context.Context, coveredThrough time.Time) error {
	_, err := s.Pool.Exec(ctx, `insert into usage_rollup_progress (id, resume_from, covered_through) values (true, null, $1)
on conflict (id) do update set
 resume_from = null,
 covered_through = greatest(coalesce(usage_rollup_progress.covered_through, excluded.covered_through), excluded.covered_through),
 updated_at = now()`, coveredThrough.UTC())
	return err
}

// DeleteDirtyHoursBefore drops marks for hours the rebuild range can no longer
// reach. A replayed historical event marks an hour below the retention floor,
// and no pass would ever list or clear it, so the row would leak forever.
func (s *Store) DeleteDirtyHoursBefore(ctx context.Context, floor time.Time) error {
	_, err := s.Pool.Exec(ctx, `delete from usage_rollup_dirty_hours where bucket_start < $1`, floor.UTC())
	return err
}

// DirtyRollupHours lists complete hours whose raw facts changed after the
// normal refresh window. RollupUsage clears each hour in the same transaction.
func (s *Store) DirtyRollupHours(ctx context.Context, from, to time.Time) ([]time.Time, error) {
	rows, err := s.Pool.Query(ctx, `select bucket_start from usage_rollup_dirty_hours
-- Pin the complete-hour bound to UTC: date_trunc on a timestamptz uses the
-- session timezone, and a non-whole-hour offset would admit an unfinished hour.
where bucket_start >= $1 and bucket_start < $2
  and bucket_start < date_trunc('hour', now() at time zone 'UTC') at time zone 'UTC'
order by bucket_start`, from.UTC(), to.UTC())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []time.Time
	for rows.Next() {
		var at time.Time
		if err := rows.Scan(&at); err != nil {
			return nil, err
		}
		out = append(out, at.UTC())
	}
	return out, rows.Err()
}
