-- +goose Up
-- One row no longer always means one request. The per-call source produces one
-- row per invocation, but the rollup source produces one row per (hour, source)
-- bucket that stands for thousands of requests. Counting rows as requests
-- therefore understates every imported aggregate by the bucket size, and the
-- success rate divides per-call successes by bucket count.
alter table usage_events
  add column request_count bigint not null default 1,
  add column success_count bigint not null default 0,
  add column failure_count bigint not null default 0;

-- Existing rows are one request each, so mirror the outcome column once.
update usage_events
   set success_count = case when outcome = 'success' then 1 else 0 end,
       failure_count = case when outcome = 'success' then 0 else 1 end;

alter table usage_events
  add constraint usage_events_request_count_positive check (request_count >= 0),
  add constraint usage_events_counts_within_requests check (success_count + failure_count <= request_count);

-- +goose Down
alter table usage_events
  drop constraint if exists usage_events_counts_within_requests,
  drop constraint if exists usage_events_request_count_positive,
  drop column if exists failure_count,
  drop column if exists success_count,
  drop column if exists request_count;
