-- +goose Up
-- Durable rollup progress lets a failed backfill resume at the failed hour
-- instead of falling back to the recent-hours window. Dirty hours are marked by
-- ingestion so late events older than the normal refresh window are re-rolled.
create table usage_rollup_progress (
  id boolean primary key default true check (id),
  resume_from timestamptz,
  covered_through timestamptz,
  updated_at timestamptz not null default now()
);

insert into usage_rollup_progress (id) values (true) on conflict (id) do nothing;

create table usage_rollup_dirty_hours (
  bucket_start timestamptz primary key,
  marked_at timestamptz not null default now()
);

-- +goose Down
drop table if exists usage_rollup_dirty_hours;
drop table if exists usage_rollup_progress;
