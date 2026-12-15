-- 06-verify-read-switch.sql — invariants for serving every source from one
-- cutoff. Read-only; run after 05-build-import-rollups.sql.
--
-- A read serves raw rows at or after the cutoff and rollup rows below it. An
-- imported hour with no bucket below the cutoff disappears from every total, so
-- a missing bucket is a failure here, not an empty hour.
set timezone = 'UTC';

-- 1. Every imported hour has a totals bucket.
with hourly as (
  select source, date_trunc('hour', occurred_at) as bucket_start
  from usage_events where source <> 'gateway'
  group by 1, 2
)
select 'imported_hours_without_bucket' as check_name, count(*) as failures
from hourly h
where not exists (
  select 1 from usage_rollup_hourly r
  where r.bucket_start = h.bucket_start and r.source = h.source
);

-- 2. Each imported hour's bucket matches its raw rows.
with raw as (
  select source, date_trunc('hour', occurred_at) as bucket_start,
         coalesce(sum(request_count),0) as requests,
         coalesce(sum(total_tokens),0) as tokens
  from usage_events where source <> 'gateway' group by 1, 2
), bucket as (
  select source, bucket_start, coalesce(sum(requests),0) as requests, coalesce(sum(total_tokens),0) as tokens
  from usage_rollup_hourly where source <> 'gateway' group by 1, 2
)
select 'imported_hour_mismatch' as check_name, count(*) as failures
from raw r
full join bucket b on b.source = r.source and b.bucket_start = r.bucket_start
where coalesce(r.requests,-1) <> coalesce(b.requests,-1)
   or coalesce(r.tokens,-1) <> coalesce(b.tokens,-1);

-- 3. No imported hour still holds both shapes.
with hourly as (
  select source, date_trunc('hour', occurred_at) as bucket_start,
         count(*) filter (where request_id like 'rollup:%') as bucket_rows,
         count(*) filter (where request_id not like 'rollup:%') as fact_rows
  from usage_events where source <> 'gateway' group by 1, 2
)
select 'imported_hours_with_both_shapes' as check_name, count(*) as failures
from hourly where bucket_rows > 0 and fact_rows > 0;

-- 4. Per imported source: the totals the read surfaces now report, next to the
--    same totals computed straight from raw rows. They must agree. Gateway is
--    excluded because its raw rows below the cutoff are pruned, so its raw
--    total is not the full truth.
with boundary as (
  select date_trunc('hour', now() - interval '30 days')
       + case when date_trunc('hour', now() - interval '30 days') = now() - interval '30 days'
              then interval '0' else interval '1 hour' end as at
), read_totals as (
  select source, sum(requests) as requests, sum(tokens) as tokens from (
    select e.source, coalesce(sum(e.request_count),0) as requests, coalesce(sum(e.total_tokens),0) as tokens
    from usage_events e, boundary b where e.source <> 'gateway' and e.occurred_at >= b.at group by 1
    union all
    select r.source, coalesce(sum(r.requests),0), coalesce(sum(r.total_tokens),0)
    from usage_rollup_hourly r, boundary b where r.source <> 'gateway' and r.bucket_start < b.at group by 1
  ) s group by 1
), raw_totals as (
  select source, coalesce(sum(request_count),0) as requests, coalesce(sum(total_tokens),0) as tokens
  from usage_events where source <> 'gateway' group by 1
)
select 'source_totals' as check_name, r.source,
       r.requests as read_requests, w.requests as raw_requests,
       r.tokens as read_tokens, w.tokens as raw_tokens,
       case when r.requests = w.requests and r.tokens = w.tokens then 'ok' else 'MISMATCH' end as verdict
from read_totals r join raw_totals w using (source)
order by 1, 2;
