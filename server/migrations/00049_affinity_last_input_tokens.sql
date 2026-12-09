-- +goose Up
alter table conversation_affinity_bindings
  add column last_input_tokens bigint
    check (last_input_tokens is null or last_input_tokens >= 0);

-- +goose Down
alter table conversation_affinity_bindings
  drop column if exists last_input_tokens;
