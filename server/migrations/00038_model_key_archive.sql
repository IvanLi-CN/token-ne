-- +goose Up
-- Archive keeps the model/key row and every child fact. Live reads filter
-- archived_at is null; the models primary key and the downstream_api_keys
-- key_sha256 unique constraint stay global, so an archived row keeps reserving
-- its identity until an explicit purge.
alter table models
  add column archived_at timestamptz,
  add column archived_by text,
  add column archive_reason text;

alter table downstream_api_keys
  add column archived_at timestamptz,
  add column archived_by text,
  add column archive_reason text;

create index models_archived_idx
  on models (archived_at desc, model_id)
  where archived_at is not null;

create index downstream_api_keys_archived_idx
  on downstream_api_keys (archived_at desc, id)
  where archived_at is not null;

-- +goose Down
drop index if exists downstream_api_keys_archived_idx;
drop index if exists models_archived_idx;

alter table downstream_api_keys
  drop column if exists archive_reason,
  drop column if exists archived_by,
  drop column if exists archived_at;

alter table models
  drop column if exists archive_reason,
  drop column if exists archived_by,
  drop column if exists archived_at;
