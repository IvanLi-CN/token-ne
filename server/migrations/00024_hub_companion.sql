-- +goose Up
-- Upstream creation provenance. Existing rows are manual configuration.
alter table upstreams
  add column source jsonb not null default '{"type":"manual"}'::jsonb;

create index upstreams_source_type_idx on upstreams ((source->>'type'));
create unique index upstreams_hub_key_id_idx
  on upstreams ((source->>'hub_key_id'))
  where source->>'type' = 'hub_companion'
    and source->>'hub_key_id' is not null;

-- Management API credentials are separate from downstream API keys.
create table system_api_keys (
  id uuid primary key,
  admin_id uuid not null references admin_users(id) on delete cascade,
  name text not null,
  token_sha256 bytea not null unique,
  scopes text[] not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create index system_api_keys_admin_idx on system_api_keys(admin_id, created_at desc);

-- +goose Down
drop table if exists system_api_keys;
drop index if exists upstreams_hub_key_id_idx;
drop index if exists upstreams_source_type_idx;
alter table upstreams drop column if exists source;
