package store

import (
	"context"
	"errors"
	"time"
)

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
	tag, err := s.Pool.Exec(ctx, `
insert into usage_rollup_hourly (
 bucket_start, source, requested_model, resolved_model, upstream_id, downstream_key_id, reasoning_effort,
 requests, success_requests, failure_requests, cost_known_requests, total_tokens,
 input_tokens, text_input_tokens, cached_input_tokens, cached_input_tokens_paired, input_tokens_paired,
 cache_write_tokens, audio_input_tokens, image_input_tokens, cached_image_input_tokens,
 output_tokens, text_output_tokens, reasoning_tokens, audio_output_tokens, image_output_tokens, cost_usd
)
select date_trunc('hour', occurred_at at time zone 'UTC') at time zone 'UTC',
 source, requested_model, resolved_model, upstream_id, downstream_key_id, reasoning_effort,
 coalesce(sum(request_count),0),
 coalesce(sum(success_count),0),
 coalesce(sum(failure_count),0),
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
 sum(cost_usd)
from usage_events
where source = 'gateway' and occurred_at >= $1 and occurred_at < $2
group by 1,2,3,4,5,6,7
on conflict (bucket_start, source, requested_model, resolved_model, upstream_id, downstream_key_id, reasoning_effort)
do update set
 requests = excluded.requests,
 success_requests = excluded.success_requests,
 failure_requests = excluded.failure_requests,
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
 updated_at = now()`, from, to)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}

// RollupFloor reports the earliest rolled-up hour. Retention uses it before
// pruning so a fresh deployment first backfills the retained window instead of
// deleting raw events that were never aggregated.
func (s *Store) RollupFloor(ctx context.Context) (time.Time, bool, error) {
	var floor *time.Time
	if err := s.Pool.QueryRow(ctx, `select min(bucket_start) from usage_rollup_hourly`).Scan(&floor); err != nil {
		return time.Time{}, false, err
	}
	if floor == nil {
		return time.Time{}, false, nil
	}
	return floor.UTC(), true, nil
}
