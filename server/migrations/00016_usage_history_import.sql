-- +goose Up
-- 一条用量事实的生产者。网关写 'gateway'，导入写来源名。
alter table usage_events
  add column source text not null default 'gateway',
  add column provider text,
  add column external_id text,
  add column import_batch_id uuid;

-- 来源内唯一，用于导入幂等；网关行 external_id 为空，不参与。
create unique index usage_events_source_external
  on usage_events (source, external_id)
  where external_id is not null;

create index usage_events_source_time
  on usage_events (source, occurred_at desc);

-- 导入行没有 core、endpoint、stream；这些是网关事实的属性。
alter table usage_events
  alter column core_version drop not null,
  alter column core_instance drop not null,
  alter column endpoint drop not null,
  alter column stream drop not null;

create table usage_import_batches (
  id uuid primary key,
  source text not null,
  origin text not null,
  format text not null,
  status text not null check (status in ('running', 'completed', 'failed')),
  read_count bigint not null default 0,
  inserted_count bigint not null default 0,
  duplicate_count bigint not null default 0,
  rejected_count bigint not null default 0,
  first_occurred_at timestamptz,
  last_occurred_at timestamptz,
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);

-- +goose Down
drop table if exists usage_import_batches;
alter table usage_events
  alter column core_version set not null,
  alter column core_instance set not null,
  alter column endpoint set not null,
  alter column stream set not null;
drop index if exists usage_events_source_time;
drop index if exists usage_events_source_external;
alter table usage_events
  drop column if exists import_batch_id,
  drop column if exists external_id,
  drop column if exists provider,
  drop column if exists source;
