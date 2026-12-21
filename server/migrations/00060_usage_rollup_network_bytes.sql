-- +goose Up
-- Activity charts in long windows read request/response byte totals from the
-- hourly rollup, so the existing gateway rollup keeps the two counters too.
alter table usage_rollup_hourly
  add column request_bytes bigint not null default 0,
  add column response_bytes bigint not null default 0;

-- +goose Down
alter table usage_rollup_hourly
  drop column response_bytes,
  drop column request_bytes;
