-- +goose Up
-- Shared price ledgers replace the per-model price profile. A ledger owns one
-- global timeline and zero or more upstream override timelines; system models
-- bind to a ledger many-to-one and their binding history is the only authority
-- for event-time ledger resolution. Immutable price history keeps its append
-- only guarantees: ledger-keyed rows are never deleted, and a ledger is
-- archived rather than removed.
create extension if not exists btree_gist;

create table price_ledgers (
  id uuid primary key,
  name text not null,
  locked boolean not null default false,
  pricing_version bigint not null default 1 check (pricing_version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz,
  archived_by text,
  archive_reason text
);

-- A name is unique only among unarchived ledgers so a recreated model can take
-- back its name once the previous ledger was archived.
create unique index price_ledgers_name_active
  on price_ledgers (name) where archived_at is null;

-- The migration map is the only place that pairs a legacy model id with the
-- ledger that inherits its price history. Runtime resolution never uses names.
create temp table _price_ledger_map (
  model_id text primary key,
  ledger_id uuid not null
) on commit drop;

-- Snapshot and DDL must observe one consistent set of rows: a legacy writer
-- committing between the map build and the later ALTER would leave NULL keys.
lock table models, price_revisions, price_timelines in access exclusive mode;

-- One ledger per live model, named after the model, seeded with its global lock
-- and pricing version.
with created as (
  insert into price_ledgers (id, name, locked, pricing_version)
  select gen_random_uuid(), m.model_id, coalesce(r.locked, false), m.pricing_version
  from models m
  left join price_revisions r on r.id = m.billing_revision_id
  returning id, name
)
insert into _price_ledger_map (model_id, ledger_id)
select name, id from created;

-- Model ids that survive only in retained price history keep their own archived
-- ledger so their historical events still resolve instead of staying unknown.
with legacy as (
  select distinct model_id from price_revisions
  union
  select distinct model_id from price_timelines
), missing as (
  select model_id from legacy where model_id not in (select model_id from models)
), created as (
  insert into price_ledgers (id, name, archived_at, archived_by, archive_reason)
  select gen_random_uuid(), model_id, now(), 'migration', 'retained price history without a model row'
  from missing
  returning id, name
)
insert into _price_ledger_map (model_id, ledger_id)
select name, id from created;

alter table price_revisions add column ledger_id uuid;
alter table price_timelines add column ledger_id uuid;

update price_revisions r
set ledger_id = m.ledger_id
from _price_ledger_map m
where m.model_id = r.model_id;

update price_timelines t
set ledger_id = m.ledger_id
from _price_ledger_map m
where m.model_id = t.model_id;

alter table price_revisions alter column ledger_id set not null;
alter table price_timelines alter column ledger_id set not null;

-- The compatibility cache keeps its model and upstream keys but no longer
-- chains into the model-keyed revision identity.
-- +goose StatementBegin
do $$
declare c text;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'model_prices'::regclass and contype = 'f'
      and confrelid = 'price_revisions'::regclass
  loop
    execute format('alter table model_prices drop constraint %I', c);
  end loop;
end $$;
-- +goose StatementEnd

-- The models compatibility FK is one of the objects that depend on the
-- model-keyed revision identity, so it must go first.
alter table models drop constraint if exists models_billing_revision_scope;

alter table price_revisions
  drop constraint if exists price_revisions_id_model_id_scope_key,
  drop constraint if exists price_revisions_id_model_id_scope_upstream_id_key,
  drop column model_id;

alter table price_revisions
  add constraint price_revisions_id_ledger_scope_key unique (id, ledger_id, scope),
  add constraint price_revisions_id_ledger_scope_upstream_key unique (id, ledger_id, scope, upstream_id),
  add constraint price_revisions_ledger_fkey foreign key (ledger_id) references price_ledgers(id) on delete restrict;

drop index if exists price_timelines_one_global;
drop index if exists price_timelines_one_upstream;

alter table price_timelines drop column model_id;

alter table price_timelines
  add constraint price_timelines_ledger_fkey foreign key (ledger_id) references price_ledgers(id) on delete restrict;

-- model_prices stays as a compatibility cache; its revision pointer must still
-- reference the immutable revision table.
alter table model_prices
  add constraint model_prices_price_revision_fkey
  foreign key (price_revision_id) references price_revisions(id) on delete restrict;

create unique index price_timelines_one_global
  on price_timelines (ledger_id) where upstream_id is null;

create unique index price_timelines_one_upstream
  on price_timelines (ledger_id, upstream_id) where upstream_id is not null;

alter table models add column price_ledger_id uuid;
alter table models add column price_ledger_bound_at timestamptz;

update models m
set price_ledger_id = p.ledger_id, price_ledger_bound_at = coalesce(m.created_at, now())
from _price_ledger_map p
where p.model_id = m.model_id;

alter table models
  alter column price_ledger_id set not null,
  alter column price_ledger_bound_at set not null,
  add constraint models_price_ledger_fkey foreign key (price_ledger_id) references price_ledgers(id) on delete restrict;

-- A gap is "no segment covers now", so the compatibility pointer must be able
-- to be null; the old fill trigger forged a manual revision instead and read a
-- column that no longer exists.
drop trigger if exists models_fill_billing_revision on models;
drop function if exists fill_models_billing_revision();
alter table models alter column billing_revision_id drop not null;

alter table models
  add constraint models_billing_revision_scope
  foreign key (billing_revision_id, price_ledger_id, billing_revision_scope)
  references price_revisions(id, ledger_id, scope)
  deferrable initially deferred not valid;

alter table models validate constraint models_billing_revision_scope;

-- The per-model counter is replaced by the ledger counter.
alter table models drop column if exists pricing_version;

create table model_price_ledger_bindings (
  id uuid primary key,
  model_id text not null,
  ledger_id uuid not null references price_ledgers(id) on delete restrict,
  effective_at timestamptz not null,
  released_at timestamptz,
  created_at timestamptz not null default now(),
  check (released_at is null or released_at >= effective_at)
);

create unique index model_price_ledger_bindings_model_effective
  on model_price_ledger_bindings (model_id, effective_at);

create unique index model_price_ledger_bindings_model_open
  on model_price_ledger_bindings (model_id) where released_at is null;

alter table model_price_ledger_bindings
  add constraint model_price_ledger_bindings_no_overlap
  exclude using gist (model_id with =, tstzrange(effective_at, coalesce(released_at, 'infinity')) with &&)
  deferrable initially deferred;

-- Migration bindings reach back before any recorded event, so delayed and
-- replayed usage still resolves to the ledger that owns its history.
insert into model_price_ledger_bindings (id, model_id, ledger_id, effective_at, released_at)
select gen_random_uuid(), m.model_id, m.ledger_id, '0001-01-01 00:00:00+00'::timestamptz, null
from _price_ledger_map m;

create table price_ledger_source_mappings (
  id uuid primary key,
  ledger_id uuid not null references price_ledgers(id) on delete restrict,
  upstream_id uuid,
  source_id text not null,
  source_model_id text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique nulls not distinct (ledger_id, upstream_id)
);

create index price_ledger_source_mappings_source
  on price_ledger_source_mappings (source_id, source_model_id);

create table price_quote_targets (
  id uuid primary key,
  quote_run_id uuid not null references price_sync_runs(id) on delete cascade,
  ledger_id uuid not null,
  upstream_id uuid,
  quote_id text not null,
  baseline_revision_id uuid,
  baseline_timeline_version bigint,
  baseline_source_id text,
  baseline_source_model_id text,
  created_at timestamptz not null default now(),
  unique nulls not distinct (quote_run_id, ledger_id, upstream_id)
);

create index price_quote_targets_ledger on price_quote_targets (ledger_id);

-- Historical runs are backfilled so delete protection and audit keep working
-- without reading the JSONB snapshot.
insert into price_quote_targets (
  id, quote_run_id, ledger_id, upstream_id, quote_id,
  baseline_revision_id, baseline_timeline_version, baseline_source_id, baseline_source_model_id
)
select gen_random_uuid(), r.id, m.ledger_id,
       nullif(q ->> 'upstream_id', '')::uuid,
       q ->> 'id',
       nullif(q ->> 'base_price_revision_id', '')::uuid,
       nullif(q ->> 'base_timeline_version', '')::bigint,
       r.source_id,
       q ->> 'source_model_id'
from price_sync_runs r
cross join lateral jsonb_array_elements(r.quotes) q
join _price_ledger_map m on m.model_id = q ->> 'model_id'
where q ? 'id'
on conflict (quote_run_id, ledger_id, upstream_id) do nothing;

alter table pricing_recalc_jobs
  add column ledger_id uuid,
  add column binding_effective_at timestamptz,
  add column binding_next_effective_at timestamptz,
  add column ledger_pricing_version bigint;

update pricing_recalc_jobs j
set ledger_id = m.ledger_id,
    binding_effective_at = '0001-01-01 00:00:00+00'::timestamptz,
    ledger_pricing_version = j.target_version
from _price_ledger_map m
where m.model_id = j.model_id;

alter table pricing_recalc_jobs drop column target_version;

create index pricing_recalc_jobs_ledger
  on pricing_recalc_jobs (ledger_id, status);

alter table usage_events
  add column price_resolution_state text not null default 'resolved';

-- NOT VALID keeps the ALTER from scanning the whole append-only table while it
-- holds ACCESS EXCLUSIVE; existing rows all carry the default.
alter table usage_events
  add constraint usage_events_price_resolution_state_check
  check (price_resolution_state in ('resolved', 'ledger_unresolved', 'unpriced_gap')) not valid;

create index usage_events_unresolved_price
  on usage_events (resolved_model, occurred_at)
  where price_resolution_state = 'ledger_unresolved';

-- +goose Down
drop index if exists usage_events_unresolved_price;
alter table usage_events drop column if exists price_resolution_state;

alter table pricing_recalc_jobs
  add column target_version bigint not null default 1;

update pricing_recalc_jobs j
set target_version = coalesce(j.ledger_pricing_version, l.pricing_version, 1)
from price_ledgers l
where l.id = j.ledger_id;

drop index if exists pricing_recalc_jobs_ledger;

alter table pricing_recalc_jobs
  drop column if exists ledger_id,
  drop column if exists binding_effective_at,
  drop column if exists binding_next_effective_at,
  drop column if exists ledger_pricing_version;

drop table if exists price_quote_targets;
drop table if exists price_ledger_source_mappings;
drop table if exists model_price_ledger_bindings;

alter table models
  drop constraint if exists models_price_ledger_fkey,
  drop constraint if exists models_billing_revision_scope;

alter table models add column pricing_version bigint not null default 1 check (pricing_version > 0);

-- Restore the model-level counter the pre-ledger recalc worker compares with a
-- job's captured target_version; leaving it at 1 would supersede every queued
-- job after a rollback.
update models m
set pricing_version = l.pricing_version
from price_ledgers l
where l.id = m.price_ledger_id;

alter table models drop column if exists price_ledger_id, drop column if exists price_ledger_bound_at;

-- Down is exact only while each ledger still maps to one model and keeps its
-- name: revisions and timelines are restored through the ledger name, so a
-- renamed or shared ledger makes the legacy FKs below fail to validate.
-- The legacy fill trigger is restored after the model-keyed revision identity
-- is back in place, because its body writes price_revisions.model_id.
alter table price_revisions add column model_id text;
alter table price_timelines add column model_id text;

update price_revisions r
set model_id = l.name,
    locked = case when r.upstream_id is null then l.locked else r.locked end
from price_ledgers l
where l.id = r.ledger_id;

update price_timelines t
set model_id = l.name
from price_ledgers l
where l.id = t.ledger_id;

alter table price_revisions alter column model_id set not null;
alter table price_timelines alter column model_id set not null;

alter table price_revisions
  drop constraint if exists price_revisions_ledger_fkey,
  drop constraint if exists price_revisions_id_ledger_scope_key,
  drop constraint if exists price_revisions_id_ledger_scope_upstream_key,
  drop column ledger_id;

alter table price_revisions
  add constraint price_revisions_id_model_id_scope_key unique (id, model_id, scope),
  add constraint price_revisions_id_model_id_scope_upstream_id_key unique (id, model_id, scope, upstream_id);

drop index if exists price_timelines_one_global;
drop index if exists price_timelines_one_upstream;

alter table price_timelines
  drop constraint if exists price_timelines_ledger_fkey,
  drop column ledger_id;

create unique index price_timelines_one_global
  on price_timelines (model_id) where upstream_id is null;

create unique index price_timelines_one_upstream
  on price_timelines (model_id, upstream_id) where upstream_id is not null;

alter table model_prices
  drop constraint if exists model_prices_price_revision_fkey;

alter table model_prices
  add constraint model_prices_price_revision_id_model_id_scope_upstream_id_fkey
  foreign key (price_revision_id, model_id, scope, upstream_id)
  references price_revisions(id, model_id, scope, upstream_id);

alter table models
  add constraint models_billing_revision_scope
  foreign key (billing_revision_id, model_id, billing_revision_scope)
  references price_revisions(id, model_id, scope)
  deferrable initially deferred not valid;

alter table models validate constraint models_billing_revision_scope;

-- Ledger models may sit in an explicit unpriced gap with no compatibility
-- revision. The legacy schema requires one, so materialize an all-null
-- revision per gap model before restoring NOT NULL.
with m as (
  select model_id from models where billing_revision_id is null
), ins as (
  insert into price_revisions(id, model_id, scope, source, locked)
  select gen_random_uuid(), model_id, 'global', 'manual', false from m
  returning id, model_id
)
update models set billing_revision_id = ins.id, billing_revision_scope = 'global'
from ins where models.model_id = ins.model_id;

-- The scope foreign key is deferred; flush its pending trigger events before
-- altering the table again.
set constraints all immediate;

alter table models alter column billing_revision_id set not null;

-- +goose StatementBegin
create or replace function fill_models_billing_revision() returns trigger
language plpgsql as $$
begin
  if new.billing_revision_id is null then
    insert into price_revisions (id, model_id, upstream_id, input_usd_per_mtok, cached_input_usd_per_mtok, output_usd_per_mtok, source, source_id, locked, scope)
    values (gen_random_uuid(), new.model_id, null, new.input_usd_per_mtok, new.cached_input_usd_per_mtok, new.output_usd_per_mtok, 'manual', null, false, 'global')
    returning id into new.billing_revision_id;
    new.billing_revision_scope := 'global';
  end if;
  return new;
end;
$$;
-- +goose StatementEnd

create trigger models_fill_billing_revision
  before insert or update on models
  for each row execute function fill_models_billing_revision();

drop table if exists price_ledgers;
