-- +goose Up
-- Long-lived hourly aggregates of gateway usage. Raw gateway events are pruned
-- after the retention window; these rows keep counts, tokens and cost without
-- retaining per-request data. Imported history stays in usage_events and is
-- deliberately excluded to avoid double counting.
create table usage_rollup_hourly (
  bucket_start timestamptz not null,
  source text not null default 'gateway',
  requested_model text,
  resolved_model text,
  upstream_id uuid,
  downstream_key_id uuid,
  reasoning_effort text,
  requests bigint not null default 0,
  success_requests bigint not null default 0,
  failure_requests bigint not null default 0,
  attempts bigint not null default 0,
  cost_known_requests bigint not null default 0,
  total_tokens bigint not null default 0,
  input_tokens bigint not null default 0,
  text_input_tokens bigint not null default 0,
  cached_input_tokens bigint not null default 0,
  cached_input_tokens_paired bigint not null default 0,
  input_tokens_paired bigint not null default 0,
  cache_write_tokens bigint not null default 0,
  audio_input_tokens bigint not null default 0,
  image_input_tokens bigint not null default 0,
  cached_image_input_tokens bigint not null default 0,
  output_tokens bigint not null default 0,
  text_output_tokens bigint not null default 0,
  reasoning_tokens bigint not null default 0,
  audio_output_tokens bigint not null default 0,
  image_output_tokens bigint not null default 0,
  cost_usd numeric(14,6),
  updated_at timestamptz not null default now()
);

create unique index usage_rollup_hourly_key on usage_rollup_hourly
  (bucket_start, source, requested_model, resolved_model, upstream_id, downstream_key_id, reasoning_effort)
  nulls not distinct;

create index usage_rollup_hourly_bucket on usage_rollup_hourly (bucket_start);

-- +goose Down
drop table if exists usage_rollup_hourly;
