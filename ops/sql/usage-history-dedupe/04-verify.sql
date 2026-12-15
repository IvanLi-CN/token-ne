-- 04-verify.sql — invariants after 03-delete.sql. Read-only.
set timezone = 'UTC';

-- 1. No imported hour keeps both shapes.
with hourly as (
  select source,
         date_trunc('hour', occurred_at) as bucket_start,
         count(*) filter (where request_id like 'rollup:%') as bucket_rows,
         count(*) filter (where request_id not like 'rollup:%') as fact_rows
  from usage_events
  where source <> 'gateway'
  group by 1, 2
)
select 'hours_with_both_shapes' as check_name, count(*) as failures
from hourly
where bucket_rows > 0 and fact_rows > 0;

-- 2. Every imported hour keeps at least one shape.
with hourly as (
  select source, date_trunc('hour', occurred_at) as bucket_start,
         count(*) filter (where request_id like 'rollup:%') as bucket_rows,
         count(*) filter (where request_id not like 'rollup:%') as fact_rows
  from usage_events
  where source <> 'gateway'
  group by 1, 2
)
select 'empty_hours' as check_name, count(*) as failures
from hourly
where bucket_rows = 0 and fact_rows = 0;

-- 3. Per-source totals after the delete. Compare with 01-audit.sql's
--    requests_after / tokens_after.
select source,
       count(*) as rows,
       coalesce(sum(request_count), 0) as requests,
       coalesce(sum(total_tokens), 0) as tokens
from usage_events
where source <> 'gateway'
group by 1
order by 1;

-- 4. The token split invariant the importer maintains.
select 'token_split_bad' as check_name,
       count(*) as failures
from usage_events
where source <> 'gateway'
  and ((input_tokens is not null and coalesce(text_input_tokens, 0) + coalesce(cached_input_tokens, 0) <> input_tokens)
    or (output_tokens is not null and coalesce(text_output_tokens, 0) + coalesce(reasoning_tokens, 0) <> output_tokens));
