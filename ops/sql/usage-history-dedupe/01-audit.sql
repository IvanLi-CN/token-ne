-- 01-audit.sql — imported history shape census. Read-only.
-- `usage_events` holds two row shapes for an imported source: an hourly bucket
-- the source already aggregated (request_id 'rollup:<epoch>'), and the per-call
-- rows that bucket was built from. A reader that sums both counts the hour
-- twice, which is what every usage surface does today for the hours below.

\set ON_ERROR_STOP on
set timezone = 'UTC';

with hourly as (
  select source,
         date_trunc('hour', occurred_at) as bucket_start,
         count(*) filter (where request_id like 'rollup:%') as bucket_rows,
         count(*) filter (where request_id not like 'rollup:%') as fact_rows,
         sum(request_count) filter (where request_id like 'rollup:%') as bucket_requests,
         sum(request_count) filter (where request_id not like 'rollup:%') as fact_requests,
         sum(total_tokens) filter (where request_id like 'rollup:%') as bucket_tokens,
         sum(total_tokens) filter (where request_id not like 'rollup:%') as fact_tokens
  from usage_events
  where source <> 'gateway'
  group by 1, 2
)
select source,
       count(*) as hours,
       count(*) filter (where bucket_rows > 0 and fact_rows > 0) as duplicate_hours,
       count(*) filter (where bucket_rows > 0 and fact_rows = 0) as bucket_only_hours,
       count(*) filter (where bucket_rows = 0 and fact_rows > 0) as fact_only_hours,
       coalesce(sum(bucket_tokens), 0) as bucket_tokens,
       coalesce(sum(fact_tokens), 0) as fact_tokens,
       coalesce(sum(bucket_tokens) filter (where bucket_rows > 0 and fact_rows > 0), 0) as duplicated_tokens
from hourly
group by 1
order by 1;

-- What the readers see today versus what one row per hour leaves. The gap is
-- the duplicated half.
with hourly as (
  select source,
         date_trunc('hour', occurred_at) as bucket_start,
         count(*) filter (where request_id like 'rollup:%') as bucket_rows,
         count(*) filter (where request_id not like 'rollup:%') as fact_rows,
         sum(request_count) filter (where request_id like 'rollup:%') as bucket_requests,
         sum(request_count) filter (where request_id not like 'rollup:%') as fact_requests,
         sum(total_tokens) filter (where request_id like 'rollup:%') as bucket_tokens,
         sum(total_tokens) filter (where request_id not like 'rollup:%') as fact_tokens
  from usage_events
  where source <> 'gateway'
  group by 1, 2
)
select source,
       coalesce(sum(bucket_tokens), 0) + coalesce(sum(fact_tokens), 0) as tokens_today,
       coalesce(sum(fact_tokens), 0) + coalesce(sum(bucket_tokens) filter (where fact_rows = 0), 0) as tokens_after,
       coalesce(sum(bucket_requests), 0) + coalesce(sum(fact_requests), 0) as requests_today,
       coalesce(sum(fact_requests), 0) + coalesce(sum(bucket_requests) filter (where fact_rows = 0), 0) as requests_after
from hourly
group by 1
order by 1;

-- Hours where the bucket claims materially more than the per-call rows. The
-- dedupe discards these buckets too: the per-call rows carry the model and the
-- outcome, and a bucket that is exactly twice its own per-call rows is the
-- source double-writing the hour, not extra traffic. Review before deleting if
-- the count is not stable across runs.
with hourly as (
  select source,
         date_trunc('hour', occurred_at) as bucket_start,
         count(*) filter (where request_id like 'rollup:%') as bucket_rows,
         count(*) filter (where request_id not like 'rollup:%') as fact_rows,
         sum(request_count) filter (where request_id like 'rollup:%') as bucket_requests,
         sum(request_count) filter (where request_id not like 'rollup:%') as fact_requests
  from usage_events
  where source <> 'gateway'
  group by 1, 2
)
select source, bucket_start, bucket_requests, fact_requests,
       round(bucket_requests::numeric / nullif(fact_requests, 0), 3) as ratio
from hourly
where bucket_rows > 0 and fact_rows > 0
  and coalesce(bucket_requests, 0) > coalesce(fact_requests, 0)
order by ratio desc, bucket_start
limit 50;
