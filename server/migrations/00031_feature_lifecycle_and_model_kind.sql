-- +goose Up
-- Feature metadata stays in code. The persisted half now carries the typed
-- value instead of a boolean so select/number controls can round-trip.
alter table feature_states add column value jsonb;
update feature_states set value = to_jsonb(enabled);
alter table feature_states alter column value set not null;
alter table feature_states drop column enabled;

-- Stable model classification for endpoint adaptation and /v1/models filtering.
-- Existing rows are chat models; image models are marked explicitly when their
-- billing revision carries an image token dimension. Ambiguous rows stay chat
-- and must be marked by an administrator before images.generate is enabled.
alter table models add column kind text not null default 'chat'
  check (kind in ('chat', 'image'));

update models m
set kind = 'image'
from price_revisions r
where r.id = m.billing_revision_id
  and m.kind = 'chat'
  and (r.image_input_usd_per_mtok is not null
    or r.cached_image_input_usd_per_mtok is not null
    or r.image_output_usd_per_mtok is not null);

-- +goose Down
alter table models drop column kind;

alter table feature_states add column enabled boolean not null default false;
update feature_states
set enabled = case
  when value = 'true'::jsonb then true
  else false
end;
alter table feature_states drop column value;
