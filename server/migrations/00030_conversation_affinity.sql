-- Conversation affinity stores only metadata: the downstream key and prompt
-- cache key identify a conversation, while binding rows remember the upstream
-- that owns it. Message content is never stored.
-- +goose Up
create table conversation_affinity_epochs (
  downstream_key_id uuid not null references downstream_api_keys(id) on delete cascade,
  prompt_cache_key text not null check (char_length(prompt_cache_key) between 1 and 256),
  epoch bigint not null default 0 check (epoch >= 0),
  updated_at timestamptz not null default now(),
  primary key (downstream_key_id, prompt_cache_key)
);

-- A fallback is the conversation's upstream owner before any exact binding
-- exists. Exact bindings snapshot this owner on creation so a later rebind
-- invalidates stale cores.
create table conversation_affinity_fallbacks (
  downstream_key_id uuid not null,
  prompt_cache_key text not null check (char_length(prompt_cache_key) between 1 and 256),
  upstream_id uuid not null references upstreams(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (downstream_key_id, prompt_cache_key),
  foreign key (downstream_key_id, prompt_cache_key)
    references conversation_affinity_epochs(downstream_key_id, prompt_cache_key) on delete cascade
);

create table conversation_affinity_bindings (
  downstream_key_id uuid not null,
  prompt_cache_key text not null check (char_length(prompt_cache_key) between 1 and 256),
  resolved_model_id text not null references models(model_id) on delete cascade,
  requested_model text not null,
  upstream_id uuid not null references upstreams(id) on delete restrict,
  source text not null check (source in ('automatic', 'manual_seed')),
  generation bigint not null default 1 check (generation > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  primary key (downstream_key_id, prompt_cache_key, resolved_model_id),
  foreign key (downstream_key_id, prompt_cache_key)
    references conversation_affinity_epochs(downstream_key_id, prompt_cache_key) on delete cascade
);

create table conversation_affinity_observations (
  instance_id uuid not null,
  observation_id uuid not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (instance_id, observation_id)
);

create index conversation_affinity_bindings_upstream
  on conversation_affinity_bindings (upstream_id);
create index conversation_affinity_bindings_last_used
  on conversation_affinity_bindings (last_used_at desc);
create index conversation_affinity_epochs_updated
  on conversation_affinity_epochs (updated_at);
create index conversation_affinity_observations_created
  on conversation_affinity_observations (created_at);

-- Usage keeps the binding context of the terminal attempt. affinity_upstream_id
-- is the target of the first attempt; a later upstream switch is explained by
-- affinity_source, not by rewriting the id.
alter table usage_events
  add column affinity_epoch bigint,
  add column affinity_generation bigint,
  add column affinity_source text
    check (affinity_source in ('fresh','exact','manual','fault_failover','temporary_failover','disabled')),
  add column affinity_upstream_id uuid;

-- +goose Down
alter table usage_events
  drop column if exists affinity_upstream_id,
  drop column if exists affinity_source,
  drop column if exists affinity_generation,
  drop column if exists affinity_epoch;
drop table if exists conversation_affinity_observations;
drop table if exists conversation_affinity_bindings;
drop table if exists conversation_affinity_fallbacks;
drop table if exists conversation_affinity_epochs;
