-- +goose Up
-- Reasoning effort the client requested. Nullable so old cores, imported
-- history and requests that omit it stay valid; display metadata only.
alter table usage_events
  add column reasoning_effort text;

-- +goose Down
alter table usage_events
  drop column reasoning_effort;
