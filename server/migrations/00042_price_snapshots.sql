-- +goose Up
-- Remote price snapshots are an independent, bounded store: they retain at
-- most three distinct versions and are used only for manual model-price
-- approval. The embedded built-in price list is not rebuilt from them.
create table price_snapshots (
  id uuid primary key,
  source_id text not null,
  content_hash text not null,
  fetched_at timestamptz not null,
  checked_at timestamptz not null,
  payload jsonb not null,
  run_id uuid references price_sync_runs(id) on delete set null,
  dismissed_at timestamptz,
  created_at timestamptz not null default now()
);

create index price_snapshots_latest on price_snapshots (source_id, fetched_at desc, created_at desc);
-- Content hashes may repeat after an intermediate version (A -> B -> A);
-- only the latest-hash comparison decides whether a fetch is a new version.
create index price_snapshots_content on price_snapshots (source_id, content_hash);

-- The task starts disabled: only the prices.auto_refresh feature activates it.
-- Cron is daily at 03:00 in the configured business timezone.
insert into scheduled_tasks(key, kind, subject_id, interval_seconds, cron_expression, enabled, next_run_at)
values ('prices.snapshot.refresh', 'prices.snapshot.refresh', null, 86400, '0 3 * * *', false, null)
on conflict (key) do nothing;

-- +goose Down
delete from scheduled_tasks where key = 'prices.snapshot.refresh';
drop table if exists price_snapshots;
