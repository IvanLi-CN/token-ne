-- +goose Up
-- Latency is not additive, so percentiles cannot be derived from the hourly
-- totals table. Keep a fixed log-scale histogram per gateway hour instead.
-- Buckets: 0 = <1ms, 1 = [1,2), 2 = [2,4), ... 21 = [524288,1048576),
-- 22 = >=1048576ms. Arrays always have 23 entries.
create table usage_rollup_latency_hourly (
  bucket_start timestamptz not null,
  source text not null default 'gateway',
  duration_hist bigint[] not null,
  ttft_hist bigint[] not null,
  ttft_sum_ms bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (bucket_start, source),
  check (array_length(duration_hist, 1) = 23),
  check (array_length(ttft_hist, 1) = 23)
);

create index usage_rollup_latency_hourly_bucket on usage_rollup_latency_hourly (bucket_start);

-- +goose Down
drop table if exists usage_rollup_latency_hourly;
