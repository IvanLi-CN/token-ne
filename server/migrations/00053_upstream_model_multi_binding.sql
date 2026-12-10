-- +goose Up
-- A binding is keyed by the system model it serves, not by the upstream model
-- name. One upstream model may therefore serve several system models, while a
-- system model still appears at most once per upstream.
alter table upstream_models
  drop constraint upstream_models_pkey,
  drop constraint upstream_models_model_id_unique,
  add primary key (upstream_id, model_id);

-- The old primary key's lookup path (catalog joins and name checks) no longer
-- has a unique index to ride on.
create index upstream_models_upstream_model_id_idx
  on upstream_models (upstream_id, upstream_model_id);

-- A catalog item may now be linked to several bindings, so the one-binding
-- uniqueness disappears; the join still needs an index.
drop index if exists upstream_models_one_global_binding;

create index upstream_models_catalog_model_id_idx
  on upstream_models (upstream_id, catalog_model_id)
  where catalog_model_id is not null;

-- +goose Down
-- +goose StatementBegin
do $$
begin
  if exists (
    select 1 from upstream_models
    group by upstream_id, upstream_model_id
    having count(*) > 1
  ) then
    raise exception 'cannot restore the upstream model binding primary key: duplicate (upstream_id, upstream_model_id) bindings exist';
  end if;
  if exists (
    select 1 from upstream_models
    where catalog_model_id is not null
    group by upstream_id, catalog_model_id
    having count(*) > 1
  ) then
    raise exception 'cannot restore the catalog binding uniqueness: duplicate (upstream_id, catalog_model_id) bindings exist';
  end if;
end $$;
-- +goose StatementEnd

drop index if exists upstream_models_catalog_model_id_idx;

create unique index upstream_models_one_global_binding
  on upstream_models (upstream_id, catalog_model_id)
  where catalog_model_id is not null;

drop index if exists upstream_models_upstream_model_id_idx;

alter table upstream_models
  drop constraint upstream_models_pkey,
  add constraint upstream_models_model_id_unique unique (upstream_id, model_id),
  add primary key (upstream_id, upstream_model_id);
