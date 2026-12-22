-- +goose Up
-- Session-, upstream- and model-dimensional gateway hourly rollups. They keep
-- long-window live statistics available after raw usage_events are pruned, and
-- carry fixed 23-bucket histograms plus sums for duration, TTFT and upstream
-- TTFB.
create table usage_conversation_rollup_hourly (
  bucket_start timestamptz not null,
  downstream_key_id uuid not null,
  prompt_cache_key text not null,
  upstream_id uuid,
  models text[] not null default '{}',
  requests bigint not null default 0,
  success_requests bigint not null default 0,
  failure_requests bigint not null default 0,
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
  failure_cost_usd numeric(14,6),
  first_occurred_at timestamptz,
  last_occurred_at timestamptz,
  duration_hist bigint[] not null,
  ttft_hist bigint[] not null,
  ttfb_hist bigint[] not null,
  duration_sum_ms bigint not null default 0,
  ttft_sum_ms bigint not null default 0,
  ttfb_sum_ms bigint not null default 0,
  updated_at timestamptz not null default now(),
  check (cardinality(duration_hist) = 23),
  check (cardinality(ttft_hist) = 23),
  check (cardinality(ttfb_hist) = 23)
);

create unique index usage_conversation_rollup_hourly_key on usage_conversation_rollup_hourly
  (bucket_start, downstream_key_id, prompt_cache_key, upstream_id)
  nulls not distinct;
create index usage_conversation_rollup_hourly_conv_time on usage_conversation_rollup_hourly
  (downstream_key_id, prompt_cache_key, bucket_start);
create index usage_conversation_rollup_hourly_upstream_time on usage_conversation_rollup_hourly
  (upstream_id, bucket_start);

create table usage_upstream_rollup_hourly (
  bucket_start timestamptz not null,
  upstream_id uuid not null,
  requests bigint not null default 0,
  success_requests bigint not null default 0,
  failure_requests bigint not null default 0,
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
  failure_cost_usd numeric(14,6),
  first_occurred_at timestamptz,
  last_occurred_at timestamptz,
  duration_hist bigint[] not null,
  ttft_hist bigint[] not null,
  ttfb_hist bigint[] not null,
  duration_sum_ms bigint not null default 0,
  ttft_sum_ms bigint not null default 0,
  ttfb_sum_ms bigint not null default 0,
  updated_at timestamptz not null default now(),
  check (cardinality(duration_hist) = 23),
  check (cardinality(ttft_hist) = 23),
  check (cardinality(ttfb_hist) = 23)
);

create unique index usage_upstream_rollup_hourly_key on usage_upstream_rollup_hourly
  (bucket_start, upstream_id);
create index usage_upstream_rollup_hourly_upstream_time on usage_upstream_rollup_hourly
  (upstream_id, bucket_start);

create table usage_model_rollup_hourly (
  bucket_start timestamptz not null,
  upstream_id uuid not null,
  model text not null,
  requests bigint not null default 0,
  success_requests bigint not null default 0,
  failure_requests bigint not null default 0,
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
  failure_cost_usd numeric(14,6),
  first_occurred_at timestamptz,
  last_occurred_at timestamptz,
  duration_hist bigint[] not null,
  ttft_hist bigint[] not null,
  ttfb_hist bigint[] not null,
  duration_sum_ms bigint not null default 0,
  ttft_sum_ms bigint not null default 0,
  ttfb_sum_ms bigint not null default 0,
  updated_at timestamptz not null default now(),
  check (cardinality(duration_hist) = 23),
  check (cardinality(ttft_hist) = 23),
  check (cardinality(ttfb_hist) = 23)
);

create unique index usage_model_rollup_hourly_key on usage_model_rollup_hourly
  (bucket_start, upstream_id, model);
create index usage_model_rollup_hourly_upstream_time on usage_model_rollup_hourly
  (upstream_id, bucket_start);

-- New dimension tables start empty. Reset the durable backfill watermark so the
-- next retention/rollup pass rebuilds the retained raw window into them instead
-- of advancing from the old progress row and leaving historical hours missing.
-- New dimension tables start empty. Point the durable backfill watermark at the
-- earliest gateway hour still present in raw usage_events, so the next
-- retention/rollup pass rebuilds every retained hour instead of starting at
-- the current cutoff and leaving older retained hours missing.
update usage_rollup_progress
set resume_from = (
      select date_trunc('hour', min(occurred_at) at time zone 'UTC') at time zone 'UTC'
      from usage_events
      where source = 'gateway'
    ),
    covered_through = null,
    updated_at = now()
where id = true;

-- +goose Down
drop table if exists usage_model_rollup_hourly;
drop table if exists usage_upstream_rollup_hourly;
drop table if exists usage_conversation_rollup_hourly;
