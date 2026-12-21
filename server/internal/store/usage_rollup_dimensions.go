package store

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

type dimensionRollupSpec struct {
	table      string
	keys       []string
	selectKeys []string
	where      string
	hasModels  bool
}

var conversationRollupSpec = dimensionRollupSpec{
	table:      "usage_conversation_rollup_hourly",
	keys:       []string{"downstream_key_id", "prompt_cache_key", "upstream_id"},
	selectKeys: []string{"downstream_key_id", "prompt_cache_key", "upstream_id"},
	where:      "and downstream_key_id is not null and prompt_cache_key is not null",
	hasModels:  true,
}

var upstreamRollupSpec = dimensionRollupSpec{
	table:      "usage_upstream_rollup_hourly",
	keys:       []string{"upstream_id"},
	selectKeys: []string{"upstream_id"},
	where:      "and upstream_id is not null",
}

var modelRollupSpec = dimensionRollupSpec{
	table:      "usage_model_rollup_hourly",
	keys:       []string{"upstream_id", "model"},
	selectKeys: []string{"upstream_id", "coalesce(resolved_model, requested_model) as model"},
	where:      "and upstream_id is not null and coalesce(resolved_model, requested_model) is not null",
}

func rollupConversationUsage(ctx context.Context, tx pgx.Tx, from, to time.Time, cut []time.Time, includeCut bool) error {
	return rollupDimensionUsage(ctx, tx, from, to, cut, conversationRollupSpec, includeCut)
}

func rollupUpstreamUsage(ctx context.Context, tx pgx.Tx, from, to time.Time, cut []time.Time, includeCut bool) error {
	return rollupDimensionUsage(ctx, tx, from, to, cut, upstreamRollupSpec, includeCut)
}

func rollupModelUsage(ctx context.Context, tx pgx.Tx, from, to time.Time, cut []time.Time, includeCut bool) error {
	return rollupDimensionUsage(ctx, tx, from, to, cut, modelRollupSpec, includeCut)
}

// rollupDimensionUsage rebuilds one dimensional hourly table for [from, to).
// The caller has already deleted the non-cut hours and holds the writer lock.
// Normal passes exclude cut hours so a prune-cut hour is never replaced by its
// surviving fragment. The upgrade backfill pass includes a cut hour only while
// its dimensional table has no rows for that hour at all: the new tables start
// empty, and the surviving raw fragment is the only evidence available.
func rollupDimensionUsage(ctx context.Context, tx pgx.Tx, from, to time.Time, cut []time.Time, spec dimensionRollupSpec, includeCut bool) error {
	groupKeys := append([]string{"bucket_start"}, spec.keys...)
	keyList := strings.Join(groupKeys, ", ")
	qualified := func(left, right string) string {
		parts := make([]string, 0, len(spec.keys))
		for _, key := range spec.keys {
			parts = append(parts, fmt.Sprintf("%s.%s is not distinct from %s.%s", left, key, right, key))
		}
		return strings.Join(parts, " and ")
	}
	selectKeys := strings.Join(spec.selectKeys, ", ")
	modelSelect := ""
	modelColumn := ""
	modelValue := ""
	baseModelSelect := ""
	if spec.hasModels {
		modelSelect = ", coalesce(array_agg(distinct model) filter (where model is not null), '{}'::text[]) as models"
		modelColumn = ", models"
		modelValue = ", a.models"
		baseModelSelect = ",\n  coalesce(resolved_model, requested_model) as model"
	}
	cutFilter := "and not (date_trunc('hour', occurred_at at time zone 'UTC') at time zone 'UTC' = any($3::timestamptz[]))"
	if includeCut {
		cutFilter = fmt.Sprintf("and date_trunc('hour', occurred_at at time zone 'UTC') at time zone 'UTC' = any($3::timestamptz[]) and not exists (select 1 from %s existing where existing.bucket_start = date_trunc('hour', occurred_at at time zone 'UTC') at time zone 'UTC')", spec.table)
	}

	base := fmt.Sprintf(`
base as (
 select date_trunc('hour', occurred_at at time zone 'UTC') at time zone 'UTC' as bucket_start,
  %s%s,
  request_count, success_count, failure_count, cost_usd, outcome, total_tokens, input_tokens,
  text_input_tokens, cached_input_tokens, cache_write_tokens, audio_input_tokens,
  image_input_tokens, cached_image_input_tokens, output_tokens, text_output_tokens,
  reasoning_tokens, audio_output_tokens, image_output_tokens, occurred_at,
  duration_ms, ttft_ms, attempt_ttfb_ms
 from usage_events
 where source = 'gateway' and occurred_at >= $1 and occurred_at < $2
  %s
  %s
)`, selectKeys, baseModelSelect, cutFilter, spec.where)

	agg := fmt.Sprintf(`
agg as (
 select %s,
  coalesce(sum(request_count),0) as requests,
  coalesce(sum(success_count),0) as success_requests,
  coalesce(sum(failure_count),0) as failure_requests,
  coalesce(sum(request_count) filter (where cost_usd is not null),0) as cost_known_requests,
  coalesce(sum(total_tokens),0) as total_tokens,
  coalesce(sum(input_tokens),0) as input_tokens,
  coalesce(sum(text_input_tokens),0) as text_input_tokens,
  coalesce(sum(cached_input_tokens),0) as cached_input_tokens,
  coalesce(sum(cached_input_tokens) filter (where input_tokens is not null),0) as cached_input_tokens_paired,
  coalesce(sum(input_tokens) filter (where cached_input_tokens is not null),0) as input_tokens_paired,
  coalesce(sum(cache_write_tokens),0) as cache_write_tokens,
  coalesce(sum(audio_input_tokens),0) as audio_input_tokens,
  coalesce(sum(image_input_tokens),0) as image_input_tokens,
  coalesce(sum(cached_image_input_tokens),0) as cached_image_input_tokens,
  coalesce(sum(output_tokens),0) as output_tokens,
  coalesce(sum(text_output_tokens),0) as text_output_tokens,
  coalesce(sum(reasoning_tokens),0) as reasoning_tokens,
  coalesce(sum(audio_output_tokens),0) as audio_output_tokens,
  coalesce(sum(image_output_tokens),0) as image_output_tokens,
  sum(cost_usd) as cost_usd,
  sum(cost_usd) filter (where outcome <> 'success') as failure_cost_usd,
  coalesce(sum(duration_ms),0) as duration_sum_ms,
  coalesce(sum(ttft_ms),0) as ttft_sum_ms,
  coalesce(sum(attempt_ttfb_ms),0) as ttfb_sum_ms,
  min(occurred_at) as first_occurred_at,
  max(occurred_at) as last_occurred_at%s
 from base group by %s
)`, keyList, modelSelect, keyList)

	hist := fmt.Sprintf(`
duration_counts as (
 select %s, width_bucket(duration_ms, %s) as b, count(*)::bigint as n
 from base where duration_ms is not null group by %s, b
),
ttft_counts as (
 select %s, width_bucket(ttft_ms, %s) as b, count(*)::bigint as n
 from base where ttft_ms is not null group by %s, b
),
ttfb_counts as (
 select %s, width_bucket(attempt_ttfb_ms, %s) as b, count(*)::bigint as n
 from base where attempt_ttfb_ms is not null group by %s, b
),
hist as (
 select g.%s,
  array_agg(coalesce(d.n,0) order by bk.b)::bigint[] as duration_hist,
  array_agg(coalesce(t.n,0) order by bk.b)::bigint[] as ttft_hist,
  array_agg(coalesce(f.n,0) order by bk.b)::bigint[] as ttfb_hist
 from groups g
 cross join generate_series(0,22) as bk(b)
 left join duration_counts d on d.bucket_start = g.bucket_start and %s and d.b = bk.b
 left join ttft_counts t on t.bucket_start = g.bucket_start and %s and t.b = bk.b
 left join ttfb_counts f on f.bucket_start = g.bucket_start and %s and f.b = bk.b
 group by g.%s
)`, keyList, latencyThresholdsSQL, keyList,
		keyList, latencyThresholdsSQL, keyList,
		keyList, latencyThresholdsSQL, keyList,
		strings.Join(groupKeys, ", g."), qualified("d", "g"), qualified("t", "g"), qualified("f", "g"),
		strings.Join(groupKeys, ", g."))

	query := fmt.Sprintf(`
with %s,
groups as (select %s from base group by %s),
%s,
%s
insert into %s (
 bucket_start, %s%s,
 requests, success_requests, failure_requests, cost_known_requests, total_tokens, input_tokens,
 text_input_tokens, cached_input_tokens, cached_input_tokens_paired, input_tokens_paired,
 cache_write_tokens, audio_input_tokens, image_input_tokens, cached_image_input_tokens,
 output_tokens, text_output_tokens, reasoning_tokens, audio_output_tokens, image_output_tokens,
 cost_usd, failure_cost_usd, first_occurred_at, last_occurred_at, duration_hist, ttft_hist, ttfb_hist,
 duration_sum_ms, ttft_sum_ms, ttfb_sum_ms
)
select a.%s%s,
 a.requests, a.success_requests, a.failure_requests, a.cost_known_requests, a.total_tokens,
 a.input_tokens, a.text_input_tokens, a.cached_input_tokens, a.cached_input_tokens_paired,
 a.input_tokens_paired, a.cache_write_tokens, a.audio_input_tokens, a.image_input_tokens,
 a.cached_image_input_tokens, a.output_tokens, a.text_output_tokens, a.reasoning_tokens,
 a.audio_output_tokens, a.image_output_tokens, a.cost_usd, a.failure_cost_usd, a.first_occurred_at, a.last_occurred_at,
 h.duration_hist, h.ttft_hist, h.ttfb_hist, a.duration_sum_ms, a.ttft_sum_ms, a.ttfb_sum_ms
from agg a
join hist h on h.bucket_start = a.bucket_start and %s`,
		base, keyList, keyList, agg, hist, spec.table,
		strings.Join(spec.keys, ", "), modelColumn,
		strings.Join(groupKeys, ", a."), modelValue, qualified("h", "a"))
	_, err := tx.Exec(ctx, query, from, to, cut)
	return err
}
