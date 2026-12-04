-- +goose Up
-- A timeline is the authoritative price history for one model scope. The
-- global timeline has no upstream; each upstream override has its own timeline.
-- Segments are immutable within a version: publishing a change creates a new
-- version and copies the untouched segments forward. Timelines retain
-- historical price facts after a model or upstream is deleted and intentionally
-- do not cascade with the live entities.
create table price_timelines (
  id uuid primary key,
  model_id text not null,
  upstream_id uuid,
  scope text not null check (
    (scope = 'global' and upstream_id is null) or
    (scope = 'upstream' and upstream_id is not null)
  ),
  current_version bigint not null default 1 check (current_version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index price_timelines_one_global
  on price_timelines (model_id) where upstream_id is null;

create unique index price_timelines_one_upstream
  on price_timelines (model_id, upstream_id) where upstream_id is not null;

create table price_timeline_versions (
  timeline_id uuid not null references price_timelines(id) on delete cascade,
  version bigint not null check (version > 0),
  created_at timestamptz not null default now(),
  created_by text,
  reason text,
  primary key (timeline_id, version)
);

create table price_timeline_segments (
  id uuid primary key,
  timeline_id uuid not null,
  version bigint not null,
  valid_from timestamptz not null,
  valid_to timestamptz,
  price_revision_id uuid not null references price_revisions(id) on delete cascade,
  created_at timestamptz not null default now(),
  foreign key (timeline_id, version) references price_timeline_versions(timeline_id, version) on delete cascade,
  check (valid_to is null or valid_to > valid_from)
);

-- The current segment is used by compatibility readers and by the Web list.
-- The unique constraint makes a corrupt duplicate visible during the write.
create unique index price_timeline_segments_start
  on price_timeline_segments (timeline_id, version, valid_from);

create table pricing_recalc_batches (
  id uuid primary key,
  origin text not null check (origin in ('auto', 'manual')),
  actor text,
  requested_models text[] not null default '{}',
  all_models boolean not null default false,
  from_at timestamptz,
  to_at timestamptz,
  force boolean not null default false,
  status text not null default 'queued' check (
    status in ('queued', 'running', 'completed', 'failed', 'cancelled')
  ),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table pricing_recalc_jobs (
  id uuid primary key,
  batch_id uuid not null references pricing_recalc_batches(id) on delete cascade,
  model_id text not null,
  from_at timestamptz,
  to_at timestamptz,
  force boolean not null default false,
  target_version bigint not null,
  status text not null default 'queued' check (
    status in ('queued', 'running', 'completed', 'superseded', 'cancelled', 'failed')
  ),
  scanned bigint not null default 0,
  updated bigint not null default 0,
  skipped bigint not null default 0,
  unknown bigint not null default 0,
  error text,
  cursor_at timestamptz,
  cursor_event_id uuid,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index pricing_recalc_jobs_queue
  on pricing_recalc_jobs (status, created_at) where status = 'queued';

create index pricing_recalc_jobs_batch
  on pricing_recalc_jobs (batch_id, status);

create index pricing_recalc_jobs_model
  on pricing_recalc_jobs (model_id, status);

create table pricing_recalc_segments (
  id uuid primary key,
  job_id uuid not null references pricing_recalc_jobs(id) on delete cascade,
  seq int not null,
  valid_from timestamptz not null,
  valid_to timestamptz,
  price_revision_id uuid references price_revisions(id) on delete cascade,
  status text not null default 'pending' check (
    status in ('pending', 'running', 'completed', 'failed', 'skipped')
  ),
  cursor_at timestamptz,
  cursor_event_id uuid,
  scanned bigint not null default 0,
  updated bigint not null default 0,
  skipped bigint not null default 0,
  unknown bigint not null default 0,
  error text,
  attempts int not null default 0,
  started_at timestamptz,
  finished_at timestamptz,
  unique (job_id, seq)
);

alter table models add column pricing_version bigint not null default 1 check (pricing_version > 0);

-- Backfill a version 1 timeline for every existing model and every historical
-- override. The original revisions are ordered by their immutable created_at;
-- adjacent identical prices are left as separate segments here and merged by
-- readers. A live override keeps its last segment open; an override removed
-- before this migration keeps its history through the last revision and is
-- closed immediately afterwards so future traffic falls back to global.
-- Global timelines stay open even when their model was deleted, matching
-- runtime model deletion and preserving prices for delayed or replayed usage.
insert into price_timelines(id, model_id, upstream_id, scope, current_version)
select gen_random_uuid(), p.model_id, null, 'global', 1
from (
  select model_id from models
  union
  select distinct model_id from price_revisions where upstream_id is null
) p;

insert into price_timelines(id, model_id, upstream_id, scope, current_version)
select gen_random_uuid(), p.model_id, p.upstream_id, 'upstream', 1
from (
  select distinct model_id, upstream_id
  from price_revisions
  where upstream_id is not null
) p;

insert into price_timeline_versions(timeline_id, version, created_at, reason)
select id, 1, now(), 'migration backfill'
from price_timelines;

with ordered as (
  select t.id as timeline_id,
         r.id as revision_id,
         r.created_at,
         lead(r.created_at) over (partition by t.id order by r.created_at, r.id) as next_created,
         max(r.created_at) over (partition by t.id) as last_created,
         case
           when t.upstream_id is null then true
           else exists (
             select 1 from model_prices mp
             where mp.model_id = t.model_id and mp.upstream_id = t.upstream_id
           )
         end as live
  from price_timelines t
  join price_revisions r
    on r.model_id = t.model_id
   and r.upstream_id is not distinct from t.upstream_id
), bounded as (
  select timeline_id, revision_id, created_at,
         case
           when next_created is not null then next_created
           when live then null
           else last_created + interval '1 microsecond'
         end as valid_to
  from ordered
)
insert into price_timeline_segments(id, timeline_id, version, valid_from, valid_to, price_revision_id)
select gen_random_uuid(), timeline_id, 1, created_at, valid_to, revision_id
from bounded
where valid_to is null or valid_to > created_at;

-- Lock is profile metadata. Older writers appended revisions on lock changes,
-- so normalize legacy per-revision flags to the latest known profile lock.
with latest as (
  select distinct on (model_id, upstream_id) model_id, upstream_id, locked
  from price_revisions
  order by model_id, upstream_id, created_at desc, id desc
)
update price_revisions r
set locked = latest.locked
from latest
join price_timelines t
  on t.model_id = latest.model_id
 and t.upstream_id is not distinct from latest.upstream_id
where r.model_id = latest.model_id
  and r.upstream_id is not distinct from latest.upstream_id;

-- +goose Down
drop table if exists pricing_recalc_segments;
drop table if exists pricing_recalc_jobs;
drop table if exists pricing_recalc_batches;
drop table if exists price_timeline_segments;
drop table if exists price_timeline_versions;
drop table if exists price_timelines;
alter table models drop column if exists pricing_version;
