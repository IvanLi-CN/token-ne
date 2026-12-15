-- 02-export.sql — save the rows 03-delete.sql will remove. Run first.
-- The delete is small and reversible: this export is the whole backup.
-- `copy ... to stdout` keeps the file on the operator's side, not inside the
-- database container. Redirect it, then keep it until the verification passes.
set timezone = 'UTC';

copy (
  select *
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
    )
  order by b.source, b.occurred_at
) to stdout with (format csv, header, encoding 'UTF8');
