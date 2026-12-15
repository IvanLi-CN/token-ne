-- 03-delete.sql — drop the duplicated hourly bucket where per-call rows for
-- the same source and hour survive. One row per hour disappears; the hour keeps
-- its per-call rows, which carry the model, the outcome and the token split.
--
-- Hours with no per-call rows are untouched: there the bucket is the only
-- record. gateway rows are untouched: that source is rolled up and pruned by
-- the service.
--
-- Keep 02-export.sql's output and run 04-verify.sql before this commits in any
-- other window; the transaction below prints the doomed count so the operator
-- can see it before the delete lands.
set timezone = 'UTC';

begin;

create temp table doomed on commit drop as
select b.event_id, b.source, b.occurred_at
from usage_events b
where b.source <> 'gateway'
  and b.request_id like 'rollup:%'
  and exists (
    select 1
    from usage_events f
    where f.source = b.source
      and f.request_id not like 'rollup:%'
      and f.occurred_at >= date_trunc('hour', b.occurred_at)
      and f.occurred_at < date_trunc('hour', b.occurred_at) + interval '1 hour'
  );

select count(*) as doomed_rows from doomed;

delete from usage_events u
using doomed d
where u.event_id = d.event_id;

commit;
