-- +goose Up
-- Bindings archive instead of deleting: a removed binding keeps its
-- (upstream_id, upstream_model_id) primary key and its (upstream_id, model_id)
-- unique reservation until the editor revives it or the upstream is purged.
-- Live reads filter archived_at is null; the editor tombstones removals and
-- revives a re-added model instead of inserting a duplicate.
alter table upstream_models
  add column archived_at timestamptz,
  add column archived_by text,
  add column archive_reason text;

-- Administrators archive instead of deleting so audit attribution and OIDC
-- identities survive. The username stays reserved until an explicit purge.
alter table admin_users
  add column archived_at timestamptz,
  add column archived_by text,
  add column archive_reason text;

create index upstream_models_archived_idx
  on upstream_models (archived_at desc, upstream_id, upstream_model_id)
  where archived_at is not null;

create index admin_users_archived_idx
  on admin_users (archived_at desc, id)
  where archived_at is not null;

-- +goose Down
drop index if exists admin_users_archived_idx;
drop index if exists upstream_models_archived_idx;

alter table admin_users
  drop column if exists archive_reason,
  drop column if exists archived_by,
  drop column if exists archived_at;

alter table upstream_models
  drop column if exists archive_reason,
  drop column if exists archived_by,
  drop column if exists archived_at;
