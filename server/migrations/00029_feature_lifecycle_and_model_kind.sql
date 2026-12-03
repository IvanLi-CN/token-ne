-- +goose Up
-- Feature metadata stays in code. The persisted half now carries the typed
-- value instead of a boolean so select/number controls can round-trip.
alter table feature_states add column value jsonb;
update feature_states set value = to_jsonb(enabled);
alter table feature_states alter column value set not null;
alter table feature_states drop column enabled;

-- Stable model classification for endpoint adaptation and /v1/models filtering.
-- Existing rows are chat models; image models are marked explicitly.
alter table models add column kind text not null default 'chat'
  check (kind in ('chat', 'image'));

-- +goose Down
alter table models drop column kind;

alter table feature_states add column enabled boolean not null default false;
update feature_states
set enabled = case
  when value = 'true'::jsonb then true
  else false
end;
alter table feature_states drop column value;
