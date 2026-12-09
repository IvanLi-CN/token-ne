-- +goose Up
alter table conversation_affinity_bindings
  add column last_input_tokens bigint
    check (last_input_tokens is null or last_input_tokens >= 0);

alter table usage_events
  drop constraint if exists usage_events_affinity_source_check,
  add constraint usage_events_affinity_source_check
    check (affinity_source is null or affinity_source in ('fresh','exact','manual','fault_failover','temporary_failover','tier_preference','disabled'));

-- +goose Down
alter table conversation_affinity_bindings
  drop column if exists last_input_tokens;
