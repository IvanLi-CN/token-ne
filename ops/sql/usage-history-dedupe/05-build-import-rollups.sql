-- 05-build-import-rollups.sql — aggregate every imported hour into the hourly
-- rollups the read surfaces serve below the retention cutoff.
--
-- Run after 03-delete.sql: the buckets are built from the deduplicated rows, so
-- each hour has one shape and the sums are the true totals. The whole imported
-- history is rebuilt every run; that is thousands of rows, and it keeps a
-- re-import from leaving a stale bucket behind.
--
-- This mirrors the writer in server/internal/store/usage_rollup.go: same
-- dimensions, same column expressions, same latency bucket function.
set timezone = 'UTC';

begin;

delete from usage_rollup_hourly where source <> 'gateway';

insert into usage_rollup_hourly (
  bucket_start, source, requested_model, resolved_model, upstream_id, downstream_key_id, reasoning_effort,
  requests, success_requests, failure_requests, attempts, cost_known_requests, total_tokens,
  input_tokens, text_input_tokens, cached_input_tokens, cached_input_tokens_paired, input_tokens_paired,
  cache_write_tokens, audio_input_tokens, image_input_tokens, cached_image_input_tokens,
  output_tokens, text_output_tokens, reasoning_tokens, audio_output_tokens, image_output_tokens, cost_usd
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
  sum(cost_usd)
from usage_events
where source <> 'gateway'
group by 1,2,3,4,5,6,7;

delete from usage_rollup_latency_hourly where source <> 'gateway';

with base as (
  select date_trunc('hour', occurred_at at time zone 'UTC') at time zone 'UTC' as bucket_start,
         source,
         width_bucket(duration_ms, ARRAY[1,2,4,8,16,32,64,128,256,512,1024,2048,4096,8192,16384,32768,65536,131072,262144,524288,1048576]) as duration_bucket,
         width_bucket(ttft_ms, ARRAY[1,2,4,8,16,32,64,128,256,512,1024,2048,4096,8192,16384,32768,65536,131072,262144,524288,1048576]) as ttft_bucket,
         duration_ms, ttft_ms
  from usage_events
  where source <> 'gateway'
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
group by 1,2;

-- The read surfaces serve an imported hour from the rollup once it falls below
-- the cutoff, so a build that lost rows would blank that hour. Fail the
-- transaction rather than commit a partial build.
do $$
declare
  raw_requests bigint;
  bucket_requests bigint;
  raw_tokens bigint;
  bucket_tokens bigint;
begin
  select coalesce(sum(request_count),0), coalesce(sum(total_tokens),0)
    into raw_requests, raw_tokens
    from usage_events where source <> 'gateway';
  select coalesce(sum(requests),0), coalesce(sum(total_tokens),0)
    into bucket_requests, bucket_tokens
    from usage_rollup_hourly where source <> 'gateway';
  if raw_requests <> bucket_requests or raw_tokens <> bucket_tokens then
    raise exception 'imported rollup does not match its raw rows: requests % vs %, tokens % vs %',
      raw_requests, bucket_requests, raw_tokens, bucket_tokens;
  end if;
end $$;

commit;
