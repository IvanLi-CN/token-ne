-- +goose Up
-- Durable conversations: gateway usage facts accumulate on the row in the same
-- transaction as usage_events, while optional OMP plugin reports enrich the
-- same (downstream_key_id, session_key) entity. Reports are staged by OMP
-- session id until a usage row with the matching session key exists.
create table conversations (
  id uuid primary key,
  downstream_key_id uuid not null references downstream_api_keys(id) on delete cascade,
  session_key text not null,
  source text not null default 'gateway' check (source in ('gateway', 'omp')),
  client_name text,
  client_version text,
  title text,
  title_source text check (title_source in ('user', 'auto')),
  cwd text,
  project_label text,
  omp_session_id uuid,
  parent_session text,
  fork_trigger text,
  agent_kind text check (agent_kind in ('main', 'sub')),
  agent_name text,
  model text,
  provider text,
  thinking_level text,
  models text[] not null default '{}'::text[],
  status text not null default 'unknown' check (status in ('active', 'idle', 'ended', 'unknown')),
  started_at timestamptz,
  last_activity_at timestamptz,
  ended_at timestamptz,
  first_request_at timestamptz,
  last_request_at timestamptz,
  plugin_reported_at timestamptz,
  requests bigint not null default 0,
  success_requests bigint not null default 0,
  failure_requests bigint not null default 0,
  cost_known_requests bigint not null default 0,
  cost_unknown_requests bigint not null default 0,
  total_tokens bigint not null default 0,
  input_tokens bigint not null default 0,
  cached_input_tokens bigint not null default 0,
  cache_write_tokens bigint not null default 0,
  output_tokens bigint not null default 0,
  reasoning_tokens bigint not null default 0,
  cost_usd numeric(14,6),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (downstream_key_id, session_key)
);

create index conversations_recent on conversations (last_activity_at desc, id desc);
create index conversations_prune on conversations ((coalesce(last_activity_at, created_at)));
create index conversations_created on conversations (created_at desc, id desc);
create index conversations_tokens on conversations (total_tokens desc, id desc);
create index conversations_cost on conversations ((coalesce(cost_usd, -1)) desc, id desc);
create index conversations_status on conversations (status, last_activity_at desc);
create index conversations_status_activity on conversations (status, (coalesce(last_activity_at, updated_at)));
create index conversations_status_ended_candidate on conversations ((coalesce(last_activity_at, updated_at)))
 where status <> 'ended' and plugin_reported_at is not null;
create index conversations_model on conversations (model);
create index conversations_models_gin on conversations using gin (models);
create index conversations_session_key on conversations (session_key);
create index conversations_omp_session on conversations (omp_session_id) where omp_session_id is not null;

create table conversation_reports (
  omp_session_id uuid primary key,
  client_name text,
  client_version text,
  title text,
  title_source text check (title_source in ('user', 'auto')),
  cwd text,
  project_label text,
  parent_session text,
  fork_trigger text,
  agent_kind text check (agent_kind in ('main', 'sub')),
  agent_name text,
  model text,
  provider text,
  thinking_level text,
  status text not null default 'active' check (status in ('active', 'idle', 'ended')),
  started_at timestamptz,
  last_activity_at timestamptz,
  ended_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  reported_at timestamptz not null default now()
);

create index conversation_reports_reported on conversation_reports (reported_at);

-- +goose Down
drop table if exists conversation_reports;
drop table if exists conversations;
