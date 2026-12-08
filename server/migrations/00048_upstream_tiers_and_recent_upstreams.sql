-- +goose Up
-- The tier is the canonical routing control. `enabled` stays as the
-- management/catalog flag: blocked keeps syncing, disabled stops. The core
-- snapshot derives its own routability flag from the tier.
alter table upstreams
  add column tier text not null default 'standard'
    check (tier in ('primary', 'standard', 'last_resort', 'blocked', 'disabled'));

update upstreams
set tier = case when enabled then 'standard' else 'disabled' end;

create index upstreams_tier_idx
  on upstreams (tier)
  where archived_at is null;

-- Bounded most-recently-successful upstream list for one conversation-model
-- binding. It is a routing hint only; the exact binding remains authoritative.
alter table conversation_affinity_bindings
  add column recent_upstreams jsonb not null default '[]'::jsonb
    check (jsonb_typeof(recent_upstreams) = 'array');

-- +goose Down
alter table conversation_affinity_bindings
  drop column if exists recent_upstreams;

drop index if exists upstreams_tier_idx;

alter table upstreams
  drop column if exists tier;
