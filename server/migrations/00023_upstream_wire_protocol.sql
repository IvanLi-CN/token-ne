-- +goose Up
-- A non-null wire_protocol declares the wire format the upstream speaks.
-- NULL inherits the downstream endpoint protocol, so every existing row keeps
-- the current pass-through behaviour. The column is additive and nullable, so
-- rolling back the control plane simply ignores it.
alter table upstreams
  add column wire_protocol text check (wire_protocol is null or wire_protocol in ('openai_chat_completions', 'openai_responses'));

-- The conversion records the converter chosen for the terminal attempt, or
-- null when the upstream wire protocol matched the downstream endpoint.
alter table usage_events
  add column conversion text check (conversion is null or conversion in ('openai_responses_to_chat', 'openai_chat_to_responses'));

-- +goose Down
alter table usage_events drop column if exists conversion;
alter table upstreams drop column if exists wire_protocol;
