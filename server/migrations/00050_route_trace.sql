-- +goose Up
-- Route trace facts stay separate from usage_events: the accounting row remains
-- one terminal event per request, while attempts, decision snapshots and
-- pre-forward rejections are routing observability facts.
create table request_routes (
  terminal_event_id uuid primary key references usage_events(event_id) on delete cascade,
  request_id text not null,
  occurred_at timestamptz not null,
  resolution jsonb,
  affinity jsonb,
  candidates jsonb,
  excluded jsonb,
  truncated boolean not null default false
);

create index request_routes_time_brin on request_routes using brin (occurred_at);

create table request_attempts (
  id uuid primary key default gen_random_uuid(),
  terminal_event_id uuid not null references usage_events(event_id) on delete cascade,
  request_id text not null,
  request_occurred_at timestamptz not null,
  attempt_index int not null check (attempt_index between 1 and 10),
  occurred_at timestamptz not null,
  upstream_id uuid not null,
  upstream_model text,
  egress_mode text check (egress_mode in ('direct', 'proxy')),
  egress_proxy_id uuid,
  status int,
  error_class text,
  error_code text,
  retry boolean not null default false,
  is_terminal boolean not null default false,
  ttfb_ms int,
  duration_ms int,
  unique (terminal_event_id, attempt_index)
);

create index request_attempts_upstream_page
  on request_attempts (upstream_id, request_occurred_at desc, terminal_event_id);
create index request_attempts_time_brin on request_attempts using brin (occurred_at);

create table route_rejections (
  id uuid primary key default gen_random_uuid(),
  occurred_at timestamptz not null,
  core_instance text not null,
  request_id text not null,
  downstream_key_id uuid,
  requested_model text,
  endpoint text,
  reason text not null,
  detail text,
  http_status int not null,
  count int not null default 1,
  sampled boolean not null default false
);

create index route_rejections_time on route_rejections (occurred_at desc);
create index route_rejections_reason_time on route_rejections (reason, occurred_at desc);
create unique index route_rejections_identity
  on route_rejections (core_instance, request_id, occurred_at, reason);

-- +goose Down
drop table if exists route_rejections;
drop table if exists request_attempts;
drop table if exists request_routes;
