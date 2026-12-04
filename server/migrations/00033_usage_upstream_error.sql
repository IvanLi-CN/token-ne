-- +goose Up
-- Structured upstream error detail. Nullable so old cores and imported history
-- remain valid; the gateway never stores request or response bodies.
alter table usage_events
  add column upstream_error_code text,
  add column upstream_error_type text,
  add column upstream_error_message text;

-- +goose Down
alter table usage_events
  drop column upstream_error_message,
  drop column upstream_error_type,
  drop column upstream_error_code;
