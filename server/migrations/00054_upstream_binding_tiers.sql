-- +goose Up
-- The routing tier moves from the upstream to the (upstream, system model)
-- binding. NULL inherits the upstream's default tier; a non-null value is an
-- explicit override. The old binding enable boolean folds into the tier so a
-- binding has exactly one routing control.
alter table upstream_models
  add column tier text
    check (tier is null or tier in ('primary', 'standard', 'last_resort', 'blocked', 'disabled'));

update upstream_models
set tier = case when enabled then null else 'disabled' end;

alter table upstream_models
  drop column enabled;

create index upstream_models_tier_idx
  on upstream_models (upstream_id, tier)
  where archived_at is null;

-- +goose Down
alter table upstream_models
  add column enabled boolean not null default false;

update upstream_models
set enabled = tier is null or tier in ('primary', 'standard', 'last_resort');

drop index if exists upstream_models_tier_idx;

alter table upstream_models
  drop column tier;
