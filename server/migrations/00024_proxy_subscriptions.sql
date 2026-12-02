-- +goose Up
-- Proxy subscriptions are control-plane credentials: the URL can mint proxy
-- nodes and is encrypted with MASTER_KEY. A subscription owns the refresh
-- schedule; the generic scheduled task row mirrors that interval.
create table proxy_subscriptions (
  id uuid primary key,
  name text not null unique,
  url_ciphertext bytea not null,
  url_nonce bytea not null check (octet_length(url_nonce) = 12),
  url_fingerprint bytea not null unique check (octet_length(url_fingerprint) = 32),
  interval_seconds int not null default 3600 check (interval_seconds between 300 and 604800),
  enabled boolean not null default true,
  last_refresh_at timestamptz,
  last_success_at timestamptz,
  last_error text,
  consecutive_failures int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Subscription nodes and manual nodes share the durable egress profile table.
-- node_key is nullable for legacy rows until the application backfills it;
-- new rows always set it.
alter table egress_proxies
  add column source text not null default 'manual' check (source in ('manual', 'subscription')),
  add column subscription_id uuid references proxy_subscriptions(id) on delete restrict,
  add column node_key text,
  add column source_name text,
  add column source_state text not null default 'active' check (source_state in ('active', 'missing')),
  add column last_seen_at timestamptz;

alter table egress_proxies alter column inbound_port drop not null;

alter table egress_proxies add constraint egress_proxies_source_owner check (
  (source = 'manual' and subscription_id is null) or
  (source = 'subscription' and subscription_id is not null)
);

alter table egress_proxies add constraint egress_proxies_manual_active check (
  source = 'subscription' or source_state = 'active'
);

alter table egress_proxies add constraint egress_proxies_missing_disabled check (
  source_state = 'active' or not enabled
);

create unique index egress_proxies_subscription_node
  on egress_proxies (subscription_id, node_key)
  where source = 'subscription' and node_key is not null;

create index egress_proxies_subscription on egress_proxies (subscription_id);

create unique index egress_proxies_manual_node
  on egress_proxies (node_key)
  where source = 'manual' and node_key is not null;

-- The scheduler is generic but the first release registers only the proxy
-- subscription refresh task. A disabled task keeps its last state but has no
-- next run time.
create table scheduled_tasks (
  key text primary key,
  kind text not null,
  subject_id uuid,
  interval_seconds int not null check (interval_seconds between 30 and 604800),
  enabled boolean not null default true,
  next_run_at timestamptz,
  lease_until timestamptz,
  last_started_at timestamptz,
  last_finished_at timestamptz,
  last_status text,
  last_error text,
  consecutive_failures int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (kind, subject_id),
  check (not enabled or next_run_at is not null)
);

create table scheduled_task_runs (
  id uuid primary key,
  task_key text not null references scheduled_tasks(key) on delete cascade,
  trigger text not null check (trigger in ('scheduled', 'manual')),
  status text not null check (status in ('running', 'succeeded', 'failed', 'cancelled')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  summary jsonb not null default '{}'::jsonb,
  error text
);

create index scheduled_tasks_due on scheduled_tasks (next_run_at) where enabled;
create index scheduled_task_runs_time on scheduled_task_runs (task_key, started_at desc);
create index scheduled_task_runs_retention on scheduled_task_runs (started_at);

-- +goose Down
drop index if exists scheduled_task_runs_time;
drop index if exists scheduled_task_runs_retention;
drop index if exists scheduled_tasks_due;
drop table if exists scheduled_task_runs;
drop table if exists scheduled_tasks;
drop index if exists egress_proxies_manual_node;
drop index if exists egress_proxies_subscription_node;
drop index if exists egress_proxies_subscription;
alter table egress_proxies drop constraint if exists egress_proxies_missing_disabled;
alter table egress_proxies drop constraint if exists egress_proxies_manual_active;
alter table egress_proxies drop constraint if exists egress_proxies_source_owner;
-- +goose StatementBegin
do $$
begin
  if exists (select 1 from egress_proxies where inbound_port is null) then
    raise exception 'cannot roll back 00024 while portless egress proxies exist; enable, bind, or delete them first';
  end if;
end $$;
-- +goose StatementEnd
alter table egress_proxies alter column inbound_port set not null;
alter table egress_proxies
  drop column if exists last_seen_at,
  drop column if exists source_state,
  drop column if exists source_name,
  drop column if exists node_key,
  drop column if exists subscription_id,
  drop column if exists source;
drop table if exists proxy_subscriptions;
