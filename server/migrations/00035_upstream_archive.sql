-- +goose Up
-- Archive keeps the upstream row, its credentials, its child tables and its
-- unique keys. Live reads filter archived_at is null; the existing name and
-- upstreams_hub_key_id_idx unique constraints stay global, so an archived row
-- keeps reserving its name and HUB key until an explicit purge.
alter table upstreams
  add column archived_at timestamptz,
  add column archived_by text,
  add column archive_reason text;

create index upstreams_archived_idx
  on upstreams (archived_at desc, id)
  where archived_at is not null;

-- +goose Down
drop index if exists upstreams_archived_idx;

alter table upstreams
  drop column if exists archive_reason,
  drop column if exists archived_by,
  drop column if exists archived_at;
