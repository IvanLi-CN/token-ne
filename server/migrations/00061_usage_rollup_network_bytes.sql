-- +goose Up
-- Activity charts in long windows read request/response byte totals from the
-- hourly rollup, so the existing gateway rollup keeps the two counters too.
alter table usage_rollup_hourly
  add column request_bytes bigint not null default 0,
  add column response_bytes bigint not null default 0;

-- Existing hourly buckets default to zero bytes; rebuild them from the retained
-- raw events before the next prune can remove the evidence.
-- Existing hourly buckets default to zero bytes; rebuild them from the earliest
-- retained gateway hour before the next prune can remove the evidence.
update usage_rollup_progress
set resume_from = (
      select date_trunc('hour', min(occurred_at) at time zone 'UTC') at time zone 'UTC'
      from usage_events
      where source = 'gateway'
    ),
    covered_through = null,
    updated_at = now()
where id = true;

-- +goose Down
alter table usage_rollup_hourly
  drop column response_bytes,
  drop column request_bytes;
