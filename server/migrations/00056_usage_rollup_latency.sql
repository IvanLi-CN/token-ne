-- +goose Up
-- Latency is not additive, so percentiles cannot be derived from the hourly
-- totals table. Keep a fixed log-scale histogram per gateway hour instead.
-- Buckets: 0 = <1ms, 1 = [1,2), 2 = [2,4), ... 20 = [524288,1048576),
-- 21 = >=1048576ms. Index 22 is reserved and always zero, so arrays always
-- have 23 entries.
-- Length is checked with cardinality, not array_length: array_length returns
-- NULL for an empty array, and a CHECK passes on NULL.
create table usage_rollup_latency_hourly (
  bucket_start timestamptz not null,
  source text not null default 'gateway',
  duration_hist bigint[] not null,
  ttft_hist bigint[] not null,
  ttft_sum_ms bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (bucket_start, source),
  check (cardinality(duration_hist) = 23),
  check (cardinality(ttft_hist) = 23)
);

create index usage_rollup_latency_hourly_bucket on usage_rollup_latency_hourly (bucket_start);

-- +goose Down
drop table if exists usage_rollup_latency_hourly;
