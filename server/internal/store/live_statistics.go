package store

import (
	"context"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/jackc/pgx/v5"
)

// ConversationUsage is the selected-window aggregate of one live conversation
// read from the dimensional rollup plus the raw tail. Nil cost/latency fields
// mean unknown, never zero.
type ConversationUsage struct {
	Requests                int64
	SuccessRequests         int64
	FailureRequests         int64
	CostKnownRequests       int64
	TotalTokens             int64
	InputTokens             int64
	CachedInputTokens       int64
	CachedInputTokensPaired int64
	InputTokensPaired       int64
	CacheWriteTokens        int64
	OutputTokens            int64
	ReasoningTokens         int64
	CostUSD                 *float64
	FirstOccurredAt         *time.Time
	LastOccurredAt          *time.Time
	Models                  []string
}

// AffinityUsage is the selected-window usage block on a conversation detail
// response. It is independent of whether the conversation is still in the
// working set.
type AffinityUsage struct {
	Window                  string     `json:"window"`
	Requests                int64      `json:"requests"`
	SuccessRequests         int64      `json:"success_requests"`
	FailureRequests         int64      `json:"failure_requests"`
	TotalTokens             int64      `json:"total_tokens"`
	InputTokens             int64      `json:"input_tokens"`
	CachedInputTokens       int64      `json:"cached_input_tokens"`
	CachedInputTokensPaired int64      `json:"cached_input_tokens_paired"`
	InputTokensPaired       int64      `json:"input_tokens_paired"`
	CacheWriteTokens        int64      `json:"cache_write_tokens"`
	OutputTokens            int64      `json:"output_tokens"`
	ReasoningTokens         int64      `json:"reasoning_tokens"`
	CostUSD                 *float64   `json:"cost_usd"`
	CostKnownRequests       int64      `json:"cost_known_requests"`
	FirstAt                 *time.Time `json:"first_at"`
	LastAt                  *time.Time `json:"last_at"`
	Models                  []string   `json:"models"`
}

// AffinityUsage reads one conversation's selected-window statistics from the
// shared conversation rollup plus raw tail.
func (s *Store) AffinityUsage(ctx context.Context, downstreamID, prompt, window string, from, to, now time.Time) (AffinityUsage, error) {
	key, err := affinityPair(downstreamID, prompt)
	if err != nil {
		return AffinityUsage{}, err
	}
	stats, err := s.LiveConversationUsage(ctx, []AffinityKey{key}, from, to, now)
	if err != nil {
		return AffinityUsage{}, err
	}
	u := stats[key]
	models := u.Models
	if models == nil {
		models = []string{}
	}
	return AffinityUsage{
		Window: window, Requests: u.Requests, SuccessRequests: u.SuccessRequests,
		FailureRequests: u.FailureRequests, TotalTokens: u.TotalTokens, InputTokens: u.InputTokens,
		CachedInputTokens: u.CachedInputTokens, CachedInputTokensPaired: u.CachedInputTokensPaired,
		InputTokensPaired: u.InputTokensPaired, CacheWriteTokens: u.CacheWriteTokens,
		OutputTokens: u.OutputTokens, ReasoningTokens: u.ReasoningTokens, CostUSD: u.CostUSD,
		CostKnownRequests: u.CostKnownRequests, FirstAt: u.FirstOccurredAt, LastAt: u.LastOccurredAt,
		Models: models,
	}, nil
}

func affinityKeyArrays(keys []AffinityKey) ([]string, []string, []string) {
	downstream := make([]string, 0, len(keys))
	prompts := make([]string, 0, len(keys))
	nullPrompts := make([]string, 0, len(keys))
	for _, key := range keys {
		prompt := key.PromptCacheKey
		normalized := usage.NormalizePromptCacheKey(&prompt)
		if normalized == nil {
			continue
		}
		prompt = *normalized
		if key.DownstreamKeyID == "" {
			nullPrompts = append(nullPrompts, prompt)
			continue
		}
		downstream = append(downstream, key.DownstreamKeyID)
		prompts = append(prompts, prompt)
	}
	return downstream, prompts, nullPrompts
}

// ResolveLiveWindow maps a live statistics window name to its rolling bounds.
// all uses the Unix epoch as a sentinel lower bound and reports all=true.
func ResolveLiveWindow(name string, now time.Time) (from, to time.Time, all bool, ok bool) {
	to = now.UTC()
	switch name {
	case "5m":
		return to.Add(-5 * time.Minute), to, false, true
	case "1h":
		return to.Add(-time.Hour), to, false, true
	case "24h":
		return to.Add(-24 * time.Hour), to, false, true
	case "48h":
		return to.Add(-48 * time.Hour), to, false, true
	case "1w":
		return to.Add(-7 * 24 * time.Hour), to, false, true
	case "all":
		return time.Unix(0, 0).UTC(), to, true, true
	default:
		return time.Time{}, time.Time{}, false, false
	}
}

// rawBoundaryEnd returns the raw-read lower bound used by the OR-form cutoff
// predicate. Rollup reads are floored to the hour containing from, so the raw
// branch must only contribute rows at or after cutoff; passing from makes the
// OR reduce to >= cutoff when from is before cutoff, and always true when the
// window starts at or after cutoff.
func rawBoundaryEnd(from, _ time.Time) time.Time {
	return from.UTC()
}

// LiveConversationUsage reads the selected window for a bounded set of
// conversation keys. Complete hours before the rollup cutoff come from
// usage_conversation_rollup_hourly; the current/dirty tail comes from raw
// gateway rows. The same key set is read once, never per card.
func (s *Store) LiveConversationUsage(ctx context.Context, keys []AffinityKey, from, to, now time.Time) (map[AffinityKey]ConversationUsage, error) {
	out := make(map[AffinityKey]ConversationUsage, len(keys))
	if len(keys) == 0 {
		return out, nil
	}
	downstream, prompts, nullPrompts := affinityKeyArrays(keys)
	cutoff := s.rollupCutoff(now)
	boundaryEnd := rawBoundaryEnd(from, cutoff)
	rows, err := s.Pool.Query(ctx, `
with keys as (
 select * from unnest($1::uuid[], $2::text[]) as k(downstream_key_id, prompt_cache_key)
 union all
 select null::uuid, p.prompt_cache_key from unnest($7::text[]) as p(prompt_cache_key)
),
rollup as (
 select r.downstream_key_id,
  btrim(left(regexp_replace(r.prompt_cache_key, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 256)) as prompt_cache_key,
  sum(r.requests)::bigint as requests,
  sum(r.success_requests)::bigint as success_requests,
  sum(r.failure_requests)::bigint as failure_requests,
  sum(r.cost_known_requests)::bigint as cost_known_requests,
  sum(r.total_tokens)::bigint as total_tokens,
  sum(r.input_tokens)::bigint as input_tokens,
  sum(r.cached_input_tokens)::bigint as cached_input_tokens,
  sum(r.cached_input_tokens_paired)::bigint as cached_input_tokens_paired,
  sum(r.input_tokens_paired)::bigint as input_tokens_paired,
  sum(r.cache_write_tokens)::bigint as cache_write_tokens,
  sum(r.output_tokens)::bigint as output_tokens,
  sum(r.reasoning_tokens)::bigint as reasoning_tokens,
  sum(r.cost_usd)::float8 as cost_usd,
  min(r.first_occurred_at) as first_occurred_at,
  max(r.last_occurred_at) as last_occurred_at
 from usage_conversation_rollup_hourly r
 join keys k on k.downstream_key_id = r.downstream_key_id
  and k.prompt_cache_key = btrim(left(regexp_replace(r.prompt_cache_key, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 256))
 where r.bucket_start >= date_trunc('hour', $3::timestamptz at time zone 'UTC') at time zone 'UTC'
  and r.bucket_start < $4 and r.bucket_start < $5
 group by 1,2
),
rollup_models as (
 select r.downstream_key_id,
  btrim(left(regexp_replace(r.prompt_cache_key, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 256)) as prompt_cache_key,
  coalesce(array_agg(distinct m.model) filter (where m.model is not null), '{}'::text[]) as models
 from usage_conversation_rollup_hourly r
 join keys k on k.downstream_key_id = r.downstream_key_id
  and k.prompt_cache_key = btrim(left(regexp_replace(r.prompt_cache_key, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 256))
 left join lateral unnest(r.models) as m(model) on true
 where r.bucket_start >= date_trunc('hour', $3::timestamptz at time zone 'UTC') at time zone 'UTC'
  and r.bucket_start < $4 and r.bucket_start < $5
 group by 1,2
),
raw as (
 select e.downstream_key_id,
  btrim(left(regexp_replace(e.prompt_cache_key, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 256)) as prompt_cache_key,
  coalesce(sum(e.request_count),0)::bigint as requests,
  coalesce(sum(e.success_count),0)::bigint as success_requests,
  coalesce(sum(e.failure_count),0)::bigint as failure_requests,
  coalesce(sum(e.request_count) filter (where e.cost_usd is not null),0)::bigint as cost_known_requests,
  coalesce(sum(e.total_tokens),0)::bigint as total_tokens,
  coalesce(sum(e.input_tokens),0)::bigint as input_tokens,
  coalesce(sum(e.cached_input_tokens),0)::bigint as cached_input_tokens,
  coalesce(sum(e.cached_input_tokens) filter (where e.input_tokens is not null),0)::bigint as cached_input_tokens_paired,
  coalesce(sum(e.input_tokens) filter (where e.cached_input_tokens is not null),0)::bigint as input_tokens_paired,
  coalesce(sum(e.cache_write_tokens),0)::bigint as cache_write_tokens,
  coalesce(sum(e.output_tokens),0)::bigint as output_tokens,
  coalesce(sum(e.reasoning_tokens),0)::bigint as reasoning_tokens,
  sum(e.cost_usd)::float8 as cost_usd,
  min(e.occurred_at) as first_occurred_at,
  max(e.occurred_at) as last_occurred_at,
  coalesce(array_agg(distinct coalesce(e.resolved_model, e.requested_model)) filter (where coalesce(e.resolved_model, e.requested_model) is not null), '{}'::text[]) as models
 from usage_events e
 join keys k on k.downstream_key_id is not distinct from e.downstream_key_id
  and k.prompt_cache_key = btrim(left(regexp_replace(e.prompt_cache_key, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 256))
 where e.source = 'gateway' and e.occurred_at >= $3 and e.occurred_at < $4
  and (e.occurred_at >= $5 or e.occurred_at < least($6, $5))
 group by 1,2
)
select coalesce((coalesce(r.downstream_key_id, w.downstream_key_id))::text, ''),
 coalesce(r.prompt_cache_key, w.prompt_cache_key),
 coalesce(r.requests,0) + coalesce(w.requests,0),
 coalesce(r.success_requests,0) + coalesce(w.success_requests,0),
 coalesce(r.failure_requests,0) + coalesce(w.failure_requests,0),
 coalesce(r.cost_known_requests,0) + coalesce(w.cost_known_requests,0),
 coalesce(r.total_tokens,0) + coalesce(w.total_tokens,0),
 coalesce(r.input_tokens,0) + coalesce(w.input_tokens,0),
 coalesce(r.cached_input_tokens,0) + coalesce(w.cached_input_tokens,0),
 coalesce(r.cached_input_tokens_paired,0) + coalesce(w.cached_input_tokens_paired,0),
 coalesce(r.input_tokens_paired,0) + coalesce(w.input_tokens_paired,0),
 coalesce(r.cache_write_tokens,0) + coalesce(w.cache_write_tokens,0),
 coalesce(r.output_tokens,0) + coalesce(w.output_tokens,0),
 coalesce(r.reasoning_tokens,0) + coalesce(w.reasoning_tokens,0),
 case when r.cost_usd is null and w.cost_usd is null then null else coalesce(r.cost_usd,0) + coalesce(w.cost_usd,0) end,
 least(r.first_occurred_at, w.first_occurred_at),
 greatest(r.last_occurred_at, w.last_occurred_at),
 array(select distinct x from unnest(coalesce(rm.models,'{}'::text[]) || coalesce(w.models,'{}'::text[])) as x order by x)
from rollup r
full outer join raw w on r.downstream_key_id is not distinct from w.downstream_key_id and r.prompt_cache_key = w.prompt_cache_key
left join rollup_models rm on rm.downstream_key_id = r.downstream_key_id and rm.prompt_cache_key = r.prompt_cache_key`,
		downstream, prompts, from, to, cutoff, boundaryEnd, nullPrompts)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var v ConversationUsage
		var downstreamID, prompt string
		if err := rows.Scan(&downstreamID, &prompt, &v.Requests, &v.SuccessRequests, &v.FailureRequests,
			&v.CostKnownRequests, &v.TotalTokens, &v.InputTokens, &v.CachedInputTokens,
			&v.CachedInputTokensPaired, &v.InputTokensPaired, &v.CacheWriteTokens, &v.OutputTokens,
			&v.ReasoningTokens, &v.CostUSD, &v.FirstOccurredAt, &v.LastOccurredAt, &v.Models); err != nil {
			return nil, err
		}
		out[AffinityKey{DownstreamKeyID: downstreamID, PromptCacheKey: prompt}] = v
	}
	return out, rows.Err()
}

// LiveConversationRecent returns up to perKey newest terminal rows per
// conversation from raw usage_events. The caller clamps from to the raw
// retention boundary; rows older than raw retention are unavailable by design.
func (s *Store) LiveConversationRecent(ctx context.Context, keys []AffinityKey, from, to, now time.Time, perKey int) (map[AffinityKey][]RequestSummary, error) {
	out := make(map[AffinityKey][]RequestSummary, len(keys))
	if len(keys) == 0 || perKey < 1 {
		return out, nil
	}
	if cutoff := RawCutoff(now, s.UsageRetentionDays); from.Before(cutoff) {
		from = cutoff
	}
	downstream, prompts, nullPrompts := affinityKeyArrays(keys)
	rows, err := s.Pool.Query(ctx, `
with keys as (
 select * from unnest($1::uuid[], $2::text[]) as k(downstream_key_id, prompt_cache_key)
 union all
 select null::uuid, p.prompt_cache_key from unnest($6::text[]) as p(prompt_cache_key)
),
ranked as (
 select `+requestColumns+`,
  row_number() over (
   partition by u.downstream_key_id,
    btrim(left(regexp_replace(u.prompt_cache_key, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 256))
   order by u.occurred_at desc, u.event_id desc
  ) as rn
 from usage_events u
 left join upstreams up on up.id = u.upstream_id
 left join downstream_api_keys k on k.id = u.downstream_key_id
 join keys kk on kk.downstream_key_id is not distinct from u.downstream_key_id
  and kk.prompt_cache_key = btrim(left(regexp_replace(u.prompt_cache_key, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 256))
 where u.source = 'gateway' and u.occurred_at >= $3 and u.occurred_at < $4
)
select * from ranked where rn <= $5
order by downstream_key_id, prompt_cache_key, occurred_at desc, event_id desc`,
		downstream, prompts, from, to, perKey, nullPrompts)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var v RequestSummary
		var rn int
		if err := rows.Scan(append(v.fields(), &rn)...); err != nil {
			return nil, err
		}
		v.OccurredAt = v.OccurredAt.UTC()
		if v.PromptCacheKey == nil {
			continue
		}
		prompt := usage.NormalizePromptCacheKey(v.PromptCacheKey)
		if prompt == nil {
			continue
		}
		downstreamID := ""
		if v.DownstreamKeyID != nil {
			downstreamID = *v.DownstreamKeyID
		}
		key := AffinityKey{DownstreamKeyID: downstreamID, PromptCacheKey: *prompt}
		out[key] = append(out[key], v)
	}
	return out, rows.Err()
}

// UpstreamUsageWindow is one upstream's selected-window aggregate. Cost and
// failure cost are nil when no priced call exists in the window.
type UpstreamUsageWindow struct {
	UpstreamID              string
	Requests                int64
	SuccessRequests         int64
	FailureRequests         int64
	CostKnownRequests       int64
	TotalTokens             int64
	InputTokens             int64
	CachedInputTokens       int64
	CachedInputTokensPaired int64
	InputTokensPaired       int64
	OutputTokens            int64
	CostUSD                 *float64
	FailureCostUSD          *float64
	FirstOccurredAt         *time.Time
	LastOccurredAt          *time.Time
}

// LiveUpstreamUsageWindow reads every upstream's selected-window aggregate from
// the upstream rollup plus the raw tail. It is one scan for all cards.
func (s *Store) LiveUpstreamUsageWindow(ctx context.Context, from, to, now time.Time) (map[string]UpstreamUsageWindow, error) {
	cutoff := s.rollupCutoff(now)
	boundaryEnd := rawBoundaryEnd(from, cutoff)
	rows, err := s.Pool.Query(ctx, `
with rollup as (
 select upstream_id,
  sum(requests)::bigint as requests,
  sum(success_requests)::bigint as success_requests,
  sum(failure_requests)::bigint as failure_requests,
  sum(cost_known_requests)::bigint as cost_known_requests,
  sum(total_tokens)::bigint as total_tokens,
  sum(input_tokens)::bigint as input_tokens,
  sum(cached_input_tokens)::bigint as cached_input_tokens,
  sum(cached_input_tokens_paired)::bigint as cached_input_tokens_paired,
  sum(input_tokens_paired)::bigint as input_tokens_paired,
  sum(output_tokens)::bigint as output_tokens,
  sum(cost_usd)::float8 as cost_usd,
  sum(failure_cost_usd)::float8 as failure_cost_usd,
  min(first_occurred_at) as first_occurred_at,
  max(last_occurred_at) as last_occurred_at
 from usage_upstream_rollup_hourly
 where upstream_id is not null
  and bucket_start >= date_trunc('hour', $1::timestamptz at time zone 'UTC') at time zone 'UTC'
  and bucket_start < $2 and bucket_start < $3
 group by upstream_id
),
raw as (
 select e.upstream_id,
  coalesce(sum(e.request_count),0)::bigint as requests,
  coalesce(sum(e.success_count),0)::bigint as success_requests,
  coalesce(sum(e.failure_count),0)::bigint as failure_requests,
  coalesce(sum(e.request_count) filter (where e.cost_usd is not null),0)::bigint as cost_known_requests,
  coalesce(sum(e.total_tokens),0)::bigint as total_tokens,
  coalesce(sum(e.input_tokens),0)::bigint as input_tokens,
  coalesce(sum(e.cached_input_tokens),0)::bigint as cached_input_tokens,
  coalesce(sum(e.cached_input_tokens) filter (where e.input_tokens is not null),0)::bigint as cached_input_tokens_paired,
  coalesce(sum(e.input_tokens) filter (where e.cached_input_tokens is not null),0)::bigint as input_tokens_paired,
  coalesce(sum(e.output_tokens),0)::bigint as output_tokens,
  sum(e.cost_usd)::float8 as cost_usd,
  (sum(e.cost_usd) filter (where e.outcome <> 'success'))::float8 as failure_cost_usd,
  min(e.occurred_at) as first_occurred_at,
  max(e.occurred_at) as last_occurred_at
 from usage_events e
 where e.source = 'gateway' and e.upstream_id is not null
  and e.occurred_at >= $1 and e.occurred_at < $2
  and (e.occurred_at >= $3 or e.occurred_at < least($4, $3))
 group by upstream_id
)
select coalesce(r.upstream_id, w.upstream_id)::text,
 coalesce(r.requests,0) + coalesce(w.requests,0),
 coalesce(r.success_requests,0) + coalesce(w.success_requests,0),
 coalesce(r.failure_requests,0) + coalesce(w.failure_requests,0),
 coalesce(r.cost_known_requests,0) + coalesce(w.cost_known_requests,0),
 coalesce(r.total_tokens,0) + coalesce(w.total_tokens,0),
 coalesce(r.input_tokens,0) + coalesce(w.input_tokens,0),
 coalesce(r.cached_input_tokens,0) + coalesce(w.cached_input_tokens,0),
 coalesce(r.cached_input_tokens_paired,0) + coalesce(w.cached_input_tokens_paired,0),
 coalesce(r.input_tokens_paired,0) + coalesce(w.input_tokens_paired,0),
 coalesce(r.output_tokens,0) + coalesce(w.output_tokens,0),
 case when r.cost_usd is null and w.cost_usd is null then null else coalesce(r.cost_usd,0) + coalesce(w.cost_usd,0) end,
 case when r.failure_cost_usd is null and w.failure_cost_usd is null then null else coalesce(r.failure_cost_usd,0) + coalesce(w.failure_cost_usd,0) end,
 least(r.first_occurred_at, w.first_occurred_at),
 greatest(r.last_occurred_at, w.last_occurred_at)
from rollup r
full outer join raw w on r.upstream_id = w.upstream_id`,
		from, to, cutoff, boundaryEnd)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string]UpstreamUsageWindow)
	for rows.Next() {
		var v UpstreamUsageWindow
		if err := rows.Scan(&v.UpstreamID, &v.Requests, &v.SuccessRequests, &v.FailureRequests,
			&v.CostKnownRequests, &v.TotalTokens, &v.InputTokens, &v.CachedInputTokens,
			&v.CachedInputTokensPaired, &v.InputTokensPaired, &v.OutputTokens, &v.CostUSD,
			&v.FailureCostUSD, &v.FirstOccurredAt, &v.LastOccurredAt); err != nil {
			return nil, err
		}
		out[v.UpstreamID] = v
	}
	return out, rows.Err()
}

// UpstreamLatency5m is the fixed five-minute TTFT/TTFB pair shown on the
// upstream card, independent of the selected statistics window.
type UpstreamLatency5m struct {
	TTFTAvgMS   *float64
	TTFBAvgMS   *float64
	Requests    int64
	TotalTokens int64
	CostUSD     *float64
}

func (s *Store) LiveUpstreamLatency5m(ctx context.Context, now time.Time) (map[string]UpstreamLatency5m, error) {
	rows, err := s.Pool.Query(ctx, `
select upstream_id::text, avg(ttft_ms)::float8, avg(attempt_ttfb_ms)::float8,
 coalesce(sum(request_count),0)::bigint, coalesce(sum(total_tokens),0)::bigint, (sum(cost_usd))::float8
from usage_events
where source = 'gateway' and upstream_id is not null
  and occurred_at >= $1 and occurred_at < $2
group by upstream_id`, now.Add(-5*time.Minute), now)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string]UpstreamLatency5m)
	for rows.Next() {
		var id string
		var v UpstreamLatency5m
		if err := rows.Scan(&id, &v.TTFTAvgMS, &v.TTFBAvgMS, &v.Requests, &v.TotalTokens, &v.CostUSD); err != nil {
			return nil, err
		}
		out[id] = v
	}
	return out, rows.Err()
}

// UpstreamConversationRow is one conversation membership row of an upstream
// detail page, already scoped to the requested upstream and selected window.
type UpstreamConversationRow struct {
	DownstreamKeyID         string
	PromptCacheKey          string
	Models                  []string
	Requests                int64
	SuccessRequests         int64
	FailureRequests         int64
	TotalTokens             int64
	CachedInputTokens       int64
	CachedInputTokensPaired int64
	InputTokensPaired       int64
	CostUSD                 *float64
	CostKnownRequests       int64
	FirstOccurredAt         *time.Time
	LastOccurredAt          *time.Time
}

// LiveUpstreamConversationPage returns one keyset page of conversations that
// landed on the upstream in the selected window. afterDownstream/afterPrompt
// carry the last key of the previous page.
func (s *Store) LiveUpstreamConversationPage(ctx context.Context, upstreamID string, from, to, now time.Time, afterDownstream, afterPrompt string, limit int) ([]UpstreamConversationRow, bool, error) {
	cutoff := s.rollupCutoff(now)
	boundaryEnd := rawBoundaryEnd(from, cutoff)
	rows, err := s.Pool.Query(ctx, `
with rollup as (
 select r.downstream_key_id,
  btrim(left(regexp_replace(r.prompt_cache_key, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 256)) as prompt_cache_key,
  sum(r.requests)::bigint as requests,
  sum(r.success_requests)::bigint as success_requests,
  sum(r.failure_requests)::bigint as failure_requests,
  sum(r.total_tokens)::bigint as total_tokens,
  sum(r.cached_input_tokens)::bigint as cached_input_tokens,
  sum(r.cached_input_tokens_paired)::bigint as cached_input_tokens_paired,
  sum(r.input_tokens_paired)::bigint as input_tokens_paired,
  sum(r.cost_usd)::float8 as cost_usd,
  sum(r.cost_known_requests)::bigint as cost_known_requests,
  min(r.first_occurred_at) as first_occurred_at,
  max(r.last_occurred_at) as last_occurred_at
 from usage_conversation_rollup_hourly r
 where r.upstream_id = $1::uuid
  and r.bucket_start >= date_trunc('hour', $2::timestamptz at time zone 'UTC') at time zone 'UTC'
  and r.bucket_start < $3 and r.bucket_start < $4
 group by 1,2
),
rollup_models as (
 select r.downstream_key_id,
  btrim(left(regexp_replace(r.prompt_cache_key, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 256)) as prompt_cache_key,
  coalesce(array_agg(distinct m.model) filter (where m.model is not null), '{}'::text[]) as models
 from usage_conversation_rollup_hourly r
 left join lateral unnest(r.models) as m(model) on true
 where r.upstream_id = $1::uuid
  and r.bucket_start >= date_trunc('hour', $2::timestamptz at time zone 'UTC') at time zone 'UTC'
  and r.bucket_start < $3 and r.bucket_start < $4
 group by 1,2
),
raw as (
 select e.downstream_key_id,
  btrim(left(regexp_replace(e.prompt_cache_key, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 256)) as prompt_cache_key,
  coalesce(sum(e.request_count),0)::bigint as requests,
  coalesce(sum(e.success_count),0)::bigint as success_requests,
  coalesce(sum(e.failure_count),0)::bigint as failure_requests,
  coalesce(sum(e.total_tokens),0)::bigint as total_tokens,
  coalesce(sum(e.cached_input_tokens),0)::bigint as cached_input_tokens,
  coalesce(sum(e.cached_input_tokens) filter (where e.input_tokens is not null),0)::bigint as cached_input_tokens_paired,
  coalesce(sum(e.input_tokens) filter (where e.cached_input_tokens is not null),0)::bigint as input_tokens_paired,
  sum(e.cost_usd)::float8 as cost_usd,
  coalesce(sum(e.request_count) filter (where e.cost_usd is not null),0)::bigint as cost_known_requests,
  min(e.occurred_at) as first_occurred_at,
  max(e.occurred_at) as last_occurred_at,
  coalesce(array_agg(distinct coalesce(e.resolved_model, e.requested_model)) filter (where coalesce(e.resolved_model, e.requested_model) is not null), '{}'::text[]) as models
 from usage_events e
 where e.source = 'gateway' and e.upstream_id = $1::uuid
  and e.occurred_at >= $2 and e.occurred_at < $3
  and (e.occurred_at >= $4 or e.occurred_at < least($8, $4))
  and e.prompt_cache_key is not null
 group by 1,2
),
combined as (
 select coalesce(coalesce(r.downstream_key_id, w.downstream_key_id)::text, '') as downstream_key_id,
  coalesce(r.prompt_cache_key, w.prompt_cache_key) as prompt_cache_key,
  array(select distinct x from unnest(coalesce(rm.models,'{}'::text[]) || coalesce(w.models,'{}'::text[])) as x order by x) as models,
  coalesce(r.requests,0) + coalesce(w.requests,0) as requests,
  coalesce(r.success_requests,0) + coalesce(w.success_requests,0) as success_requests,
  coalesce(r.failure_requests,0) + coalesce(w.failure_requests,0) as failure_requests,
  coalesce(r.total_tokens,0) + coalesce(w.total_tokens,0) as total_tokens,
  coalesce(r.cached_input_tokens,0) + coalesce(w.cached_input_tokens,0) as cached_input_tokens,
  coalesce(r.cached_input_tokens_paired,0) + coalesce(w.cached_input_tokens_paired,0) as cached_input_tokens_paired,
  coalesce(r.input_tokens_paired,0) + coalesce(w.input_tokens_paired,0) as input_tokens_paired,
  case when r.cost_usd is null and w.cost_usd is null then null else coalesce(r.cost_usd,0) + coalesce(w.cost_usd,0) end as cost_usd,
  coalesce(r.cost_known_requests,0) + coalesce(w.cost_known_requests,0) as cost_known_requests,
  least(r.first_occurred_at, w.first_occurred_at) as first_occurred_at,
  greatest(r.last_occurred_at, w.last_occurred_at) as last_occurred_at
 from rollup r
 full outer join raw w on r.downstream_key_id is not distinct from w.downstream_key_id and r.prompt_cache_key = w.prompt_cache_key
 left join rollup_models rm on rm.downstream_key_id is not distinct from coalesce(r.downstream_key_id, w.downstream_key_id)
  and rm.prompt_cache_key = coalesce(r.prompt_cache_key, w.prompt_cache_key)
)
select downstream_key_id, prompt_cache_key, models, requests, success_requests, failure_requests,
 total_tokens, cached_input_tokens, cached_input_tokens_paired, input_tokens_paired,
 cost_usd, cost_known_requests, first_occurred_at, last_occurred_at
from combined
where ($6::text = '' or (downstream_key_id, prompt_cache_key) > ($5::text, $6::text))
order by downstream_key_id, prompt_cache_key
limit $7`, upstreamID, from, to, cutoff, afterDownstream, afterPrompt, limit+1, boundaryEnd)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	out := make([]UpstreamConversationRow, 0, limit+1)
	for rows.Next() {
		var v UpstreamConversationRow
		if err := rows.Scan(&v.DownstreamKeyID, &v.PromptCacheKey, &v.Models, &v.Requests, &v.SuccessRequests,
			&v.FailureRequests, &v.TotalTokens, &v.CachedInputTokens, &v.CachedInputTokensPaired,
			&v.InputTokensPaired, &v.CostUSD, &v.CostKnownRequests, &v.FirstOccurredAt, &v.LastOccurredAt); err != nil {
			return nil, false, err
		}
		out = append(out, v)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	hasMore := len(out) > limit
	if hasMore {
		out = out[:limit]
	}
	return out, hasMore, nil
}

// UpstreamModelRow is one model membership row of an upstream detail page.
type UpstreamModelRow struct {
	Model                   string
	Requests                int64
	TotalTokens             int64
	CachedInputTokens       int64
	CachedInputTokensPaired int64
	InputTokensPaired       int64
	CostUSD                 *float64
	CostKnownRequests       int64
	FirstOccurredAt         *time.Time
	LastOccurredAt          *time.Time
}

func (s *Store) LiveUpstreamModelPage(ctx context.Context, upstreamID string, from, to, now time.Time, afterModel string, limit int) ([]UpstreamModelRow, bool, error) {
	cutoff := s.rollupCutoff(now)
	boundaryEnd := rawBoundaryEnd(from, cutoff)
	rows, err := s.Pool.Query(ctx, `
with rollup as (
 select model,
  sum(requests)::bigint as requests,
  sum(total_tokens)::bigint as total_tokens,
  sum(cached_input_tokens)::bigint as cached_input_tokens,
  sum(cached_input_tokens_paired)::bigint as cached_input_tokens_paired,
  sum(input_tokens_paired)::bigint as input_tokens_paired,
  sum(cost_usd)::float8 as cost_usd,
  sum(cost_known_requests)::bigint as cost_known_requests,
  min(first_occurred_at) as first_occurred_at,
  max(last_occurred_at) as last_occurred_at
 from usage_model_rollup_hourly
 where upstream_id = $1::uuid
  and bucket_start >= date_trunc('hour', $2::timestamptz at time zone 'UTC') at time zone 'UTC'
  and bucket_start < $3 and bucket_start < $4
 group by model
),
raw as (
 select coalesce(e.resolved_model, e.requested_model) as model,
  coalesce(sum(e.request_count),0)::bigint as requests,
  coalesce(sum(e.total_tokens),0)::bigint as total_tokens,
  coalesce(sum(e.cached_input_tokens),0)::bigint as cached_input_tokens,
  coalesce(sum(e.cached_input_tokens) filter (where e.input_tokens is not null),0)::bigint as cached_input_tokens_paired,
  coalesce(sum(e.input_tokens) filter (where e.cached_input_tokens is not null),0)::bigint as input_tokens_paired,
  sum(e.cost_usd)::float8 as cost_usd,
  coalesce(sum(e.request_count) filter (where e.cost_usd is not null),0)::bigint as cost_known_requests,
  min(e.occurred_at) as first_occurred_at,
  max(e.occurred_at) as last_occurred_at
 from usage_events e
 where e.source = 'gateway' and e.upstream_id = $1::uuid
  and e.occurred_at >= $2 and e.occurred_at < $3
  and (e.occurred_at >= $4 or e.occurred_at < least($7, $4))
  and coalesce(e.resolved_model, e.requested_model) is not null
 group by 1
),
combined as (
 select coalesce(r.model, w.model) as model,
  coalesce(r.requests,0) + coalesce(w.requests,0) as requests,
  coalesce(r.total_tokens,0) + coalesce(w.total_tokens,0) as total_tokens,
  coalesce(r.cached_input_tokens,0) + coalesce(w.cached_input_tokens,0) as cached_input_tokens,
  coalesce(r.cached_input_tokens_paired,0) + coalesce(w.cached_input_tokens_paired,0) as cached_input_tokens_paired,
  coalesce(r.input_tokens_paired,0) + coalesce(w.input_tokens_paired,0) as input_tokens_paired,
  case when r.cost_usd is null and w.cost_usd is null then null else coalesce(r.cost_usd,0) + coalesce(w.cost_usd,0) end as cost_usd,
  coalesce(r.cost_known_requests,0) + coalesce(w.cost_known_requests,0) as cost_known_requests,
  least(r.first_occurred_at, w.first_occurred_at) as first_occurred_at,
  greatest(r.last_occurred_at, w.last_occurred_at) as last_occurred_at
 from rollup r
 full outer join raw w on r.model = w.model
)
select model, requests, total_tokens, cached_input_tokens, cached_input_tokens_paired,
 input_tokens_paired, cost_usd, cost_known_requests, first_occurred_at, last_occurred_at
from combined
where ($5::text = '' or model > $5::text)
order by model
limit $6`, upstreamID, from, to, cutoff, afterModel, limit+1, boundaryEnd)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	out := make([]UpstreamModelRow, 0, limit+1)
	for rows.Next() {
		var v UpstreamModelRow
		if err := rows.Scan(&v.Model, &v.Requests, &v.TotalTokens, &v.CachedInputTokens,
			&v.CachedInputTokensPaired, &v.InputTokensPaired, &v.CostUSD, &v.CostKnownRequests,
			&v.FirstOccurredAt, &v.LastOccurredAt); err != nil {
			return nil, false, err
		}
		out = append(out, v)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	hasMore := len(out) > limit
	if hasMore {
		out = out[:limit]
	}
	return out, hasMore, nil
}

// UpstreamLatencyPair is one upstream-detail row's fixed five-minute window
// and its selected-window latency figures. Window averages and percentiles are
// computed from the merged rollup/raw histograms.
type UpstreamLatencyPair struct {
	M5     LiveUpstreamLatency
	Window LiveUpstreamLatency
}

func (s *Store) LiveUpstreamConversationLatency(ctx context.Context, upstreamID string, keys []AffinityKey, from, to, now time.Time) (map[AffinityKey]UpstreamLatencyPair, error) {
	out := make(map[AffinityKey]UpstreamLatencyPair, len(keys))
	if len(keys) == 0 {
		return out, nil
	}
	downstream, prompts, nullPrompts := affinityKeyArrays(keys)
	rows, err := s.Pool.Query(ctx, `
with keys as (
 select * from unnest($2::uuid[], $3::text[]) as k(d, p)
 union all
 select null::uuid, p.prompt_cache_key from unnest($6::text[]) as p(prompt_cache_key)
)
select coalesce(e.downstream_key_id::text, ''),
 btrim(left(regexp_replace(e.prompt_cache_key, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 256)) as prompt_cache_key,
 avg(e.ttft_ms)::float8, percentile_disc(0.95) within group (order by e.ttft_ms)::float8,
 avg(e.attempt_ttfb_ms)::float8, percentile_disc(0.95) within group (order by e.attempt_ttfb_ms)::float8,
 avg(e.duration_ms)::float8, percentile_disc(0.95) within group (order by e.duration_ms)::float8
from usage_events e
join keys k on k.d is not distinct from e.downstream_key_id
 and k.p = btrim(left(regexp_replace(e.prompt_cache_key, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 256))
where e.source = 'gateway' and e.upstream_id = $1::uuid
 and e.occurred_at >= $4 and e.occurred_at < $5
group by 1,2`, upstreamID, downstream, prompts, now.Add(-5*time.Minute), now, nullPrompts)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var downstreamID, prompt string
		var m5 LiveUpstreamLatency
		if err := rows.Scan(&downstreamID, &prompt, &m5.TTFTAvgMS, &m5.TTFTP95MS, &m5.TTFBAvgMS, &m5.TTFBP95MS, &m5.DurationAvgMS, &m5.DurationP95MS); err != nil {
			rows.Close()
			return nil, err
		}
		key := AffinityKey{DownstreamKeyID: downstreamID, PromptCacheKey: prompt}
		pair := out[key]
		pair.M5 = m5
		out[key] = pair
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	cutoff := s.rollupCutoff(now)
	boundaryEnd := rawBoundaryEnd(from, cutoff)
	histRows, err := s.Pool.Query(ctx, `
with keys as (
 select * from unnest($5::uuid[], $6::text[]) as k(d, p)
 union all
 select null::uuid, p.prompt_cache_key from unnest($8::text[]) as p(prompt_cache_key)
),
rollup as (
 select r.downstream_key_id,
  btrim(left(regexp_replace(r.prompt_cache_key, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 256)) as prompt_cache_key,
  r.duration_hist, r.ttft_hist, r.ttfb_hist,
  r.duration_sum_ms, r.ttft_sum_ms, r.ttfb_sum_ms
 from usage_conversation_rollup_hourly r
 where r.upstream_id = $1::uuid
  and r.bucket_start >= date_trunc('hour', $2::timestamptz at time zone 'UTC') at time zone 'UTC'
  and r.bucket_start < $3 and r.bucket_start < $4
),
raw as (
 select e.downstream_key_id,
  btrim(left(regexp_replace(e.prompt_cache_key, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 256)) as prompt_cache_key,
  e.duration_ms, e.ttft_ms, e.attempt_ttfb_ms
 from usage_events e
 where e.source = 'gateway' and e.upstream_id = $1::uuid
  and e.occurred_at >= $2 and e.occurred_at < $3
  and (e.occurred_at >= $4 or e.occurred_at < least($7, $4))
)
select kind, coalesce(downstream_key_id::text, ''), prompt_cache_key, bucket, sum(n)::bigint from (
 select 0 as kind, r.downstream_key_id, r.prompt_cache_key, (u.ordinality - 1)::int as bucket, u.n::bigint as n
 from rollup r
 cross join lateral unnest(r.duration_hist) with ordinality as u(n, ordinality)
 join keys k on r.downstream_key_id is not distinct from k.d and r.prompt_cache_key = k.p
 union all
 select 1, r.downstream_key_id, r.prompt_cache_key, (u.ordinality - 1)::int, u.n::bigint
 from rollup r
 cross join lateral unnest(r.ttft_hist) with ordinality as u(n, ordinality)
 join keys k on r.downstream_key_id is not distinct from k.d and r.prompt_cache_key = k.p
 union all
 select 2, r.downstream_key_id, r.prompt_cache_key, (u.ordinality - 1)::int, u.n::bigint
 from rollup r
 cross join lateral unnest(r.ttfb_hist) with ordinality as u(n, ordinality)
 join keys k on r.downstream_key_id is not distinct from k.d and r.prompt_cache_key = k.p
 union all
 select 0, e.downstream_key_id, e.prompt_cache_key, width_bucket(e.duration_ms, `+latencyThresholdsSQL+`)::int, count(*)::bigint
 from raw e join keys k on e.downstream_key_id is not distinct from k.d and e.prompt_cache_key = k.p
 where e.duration_ms is not null
 group by 1,2,3,4
 union all
 select 1, e.downstream_key_id, e.prompt_cache_key, width_bucket(e.ttft_ms, `+latencyThresholdsSQL+`)::int, count(*)::bigint
 from raw e join keys k on e.downstream_key_id is not distinct from k.d and e.prompt_cache_key = k.p
 where e.ttft_ms is not null
 group by 1,2,3,4
 union all
 select 2, e.downstream_key_id, e.prompt_cache_key, width_bucket(e.attempt_ttfb_ms, `+latencyThresholdsSQL+`)::int, count(*)::bigint
 from raw e join keys k on e.downstream_key_id is not distinct from k.d and e.prompt_cache_key = k.p
 where e.attempt_ttfb_ms is not null
 group by 1,2,3,4
 union all
 select 3, r.downstream_key_id, r.prompt_cache_key, 0, coalesce(sum(r.duration_sum_ms),0)::bigint
 from rollup r
 join keys k on r.downstream_key_id is not distinct from k.d and r.prompt_cache_key = k.p
 group by 1,2,3
 union all
 select 4, r.downstream_key_id, r.prompt_cache_key, 0, coalesce(sum(r.ttft_sum_ms),0)::bigint
 from rollup r
 join keys k on r.downstream_key_id is not distinct from k.d and r.prompt_cache_key = k.p
 group by 1,2,3
 union all
 select 5, r.downstream_key_id, r.prompt_cache_key, 0, coalesce(sum(r.ttfb_sum_ms),0)::bigint
 from rollup r
 join keys k on r.downstream_key_id is not distinct from k.d and r.prompt_cache_key = k.p
 group by 1,2,3
 union all
 select 3, e.downstream_key_id, e.prompt_cache_key, 0, coalesce(sum(e.duration_ms),0)::bigint
 from raw e join keys k on e.downstream_key_id is not distinct from k.d and e.prompt_cache_key = k.p
 group by 1,2,3
 union all
 select 4, e.downstream_key_id, e.prompt_cache_key, 0, coalesce(sum(e.ttft_ms),0)::bigint
 from raw e join keys k on e.downstream_key_id is not distinct from k.d and e.prompt_cache_key = k.p
 group by 1,2,3
 union all
 select 5, e.downstream_key_id, e.prompt_cache_key, 0, coalesce(sum(e.attempt_ttfb_ms),0)::bigint
 from raw e join keys k on e.downstream_key_id is not distinct from k.d and e.prompt_cache_key = k.p
 group by 1,2,3
) h group by 1,2,3,4`, upstreamID, from, to, cutoff, downstream, prompts, boundaryEnd, nullPrompts)
	if err != nil {
		return nil, err
	}
	if err := applyConversationHistograms(histRows, out); err != nil {
		histRows.Close()
		return nil, err
	}
	histRows.Close()
	return out, nil
}

func applyConversationHistograms(rows pgx.Rows, out map[AffinityKey]UpstreamLatencyPair) error {
	type agg struct {
		duration, ttft, ttfb          []int64
		durationSum, ttftSum, ttfbSum int64
	}
	byKey := make(map[AffinityKey]*agg)
	for rows.Next() {
		var kind, bucket int
		var downstream, prompt string
		var n int64
		if err := rows.Scan(&kind, &downstream, &prompt, &bucket, &n); err != nil {
			return err
		}
		key := AffinityKey{DownstreamKeyID: downstream, PromptCacheKey: prompt}
		a := byKey[key]
		if a == nil {
			a = &agg{duration: make([]int64, latencyBuckets), ttft: make([]int64, latencyBuckets), ttfb: make([]int64, latencyBuckets)}
			byKey[key] = a
		}
		switch kind {
		case 0:
			if bucket >= 0 && bucket < len(a.duration) {
				a.duration[bucket] += n
			}
		case 1:
			if bucket >= 0 && bucket < len(a.ttft) {
				a.ttft[bucket] += n
			}
		case 2:
			if bucket >= 0 && bucket < len(a.ttfb) {
				a.ttfb[bucket] += n
			}
		case 3:
			a.durationSum += n
		case 4:
			a.ttftSum += n
		case 5:
			a.ttfbSum += n
		}
	}
	for key, a := range byKey {
		pair := out[key]
		pair.Window = latencyFromHistograms(a.duration, a.ttft, a.ttfb, a.durationSum, a.ttftSum, a.ttfbSum)
		out[key] = pair
	}
	return rows.Err()
}

func latencyFromHistograms(duration, ttft, ttfb []int64, durationSum, ttftSum, ttfbSum int64) LiveUpstreamLatency {
	return LiveUpstreamLatency{
		TTFTAvgMS:     avgFromSum(ttftSum, histogramTotal(ttft)),
		TTFTP95MS:     intToFloatPtr(histogramPercentile(ttft, 0.95)),
		TTFBAvgMS:     avgFromSum(ttfbSum, histogramTotal(ttfb)),
		TTFBP95MS:     intToFloatPtr(histogramPercentile(ttfb, 0.95)),
		DurationAvgMS: avgFromSum(durationSum, histogramTotal(duration)),
		DurationP95MS: intToFloatPtr(histogramPercentile(duration, 0.95)),
	}
}

func avgFromSum(sum, total int64) *float64 {
	if total == 0 {
		return nil
	}
	value := float64(sum) / float64(total)
	return &value
}

func intToFloatPtr(value *int) *float64 {
	if value == nil {
		return nil
	}
	f := float64(*value)
	return &f
}

func (s *Store) LiveUpstreamModelLatency(ctx context.Context, upstreamID string, models []string, from, to, now time.Time) (map[string]UpstreamLatencyPair, error) {
	out := make(map[string]UpstreamLatencyPair, len(models))
	if len(models) == 0 {
		return out, nil
	}
	rows, err := s.Pool.Query(ctx, `
select coalesce(e.resolved_model, e.requested_model),
 avg(e.ttft_ms)::float8, percentile_disc(0.95) within group (order by e.ttft_ms)::float8,
 avg(e.attempt_ttfb_ms)::float8, percentile_disc(0.95) within group (order by e.attempt_ttfb_ms)::float8,
 avg(e.duration_ms)::float8, percentile_disc(0.95) within group (order by e.duration_ms)::float8
from usage_events e
where e.source = 'gateway' and e.upstream_id = $1::uuid
 and e.occurred_at >= $3 and e.occurred_at < $4
 and coalesce(e.resolved_model, e.requested_model) = any($2::text[])
group by 1`, upstreamID, models, now.Add(-5*time.Minute), now)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var model string
		var m5 LiveUpstreamLatency
		if err := rows.Scan(&model, &m5.TTFTAvgMS, &m5.TTFTP95MS, &m5.TTFBAvgMS, &m5.TTFBP95MS, &m5.DurationAvgMS, &m5.DurationP95MS); err != nil {
			rows.Close()
			return nil, err
		}
		pair := out[model]
		pair.M5 = m5
		out[model] = pair
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	cutoff := s.rollupCutoff(now)
	boundaryEnd := rawBoundaryEnd(from, cutoff)
	histRows, err := s.Pool.Query(ctx, `
select kind, model, bucket, sum(n)::bigint from (
 select 0 as kind, r.model, (u.ordinality - 1)::int as bucket, u.n::bigint as n
 from usage_model_rollup_hourly r
 cross join lateral unnest(r.duration_hist) with ordinality as u(n, ordinality)
 where r.upstream_id = $1::uuid and r.model = any($5::text[])
  and r.bucket_start >= date_trunc('hour', $2::timestamptz at time zone 'UTC') at time zone 'UTC'
  and r.bucket_start < $3 and r.bucket_start < $4
 union all
 select 1, r.model, (u.ordinality - 1)::int, u.n::bigint
 from usage_model_rollup_hourly r
 cross join lateral unnest(r.ttft_hist) with ordinality as u(n, ordinality)
 where r.upstream_id = $1::uuid and r.model = any($5::text[])
  and r.bucket_start >= date_trunc('hour', $2::timestamptz at time zone 'UTC') at time zone 'UTC'
  and r.bucket_start < $3 and r.bucket_start < $4
 union all
 select 2, r.model, (u.ordinality - 1)::int, u.n::bigint
 from usage_model_rollup_hourly r
 cross join lateral unnest(r.ttfb_hist) with ordinality as u(n, ordinality)
 where r.upstream_id = $1::uuid and r.model = any($5::text[])
  and r.bucket_start >= date_trunc('hour', $2::timestamptz at time zone 'UTC') at time zone 'UTC'
  and r.bucket_start < $3 and r.bucket_start < $4
 union all
 select 0, coalesce(e.resolved_model, e.requested_model), width_bucket(e.duration_ms, `+latencyThresholdsSQL+`)::int, count(*)::bigint
 from usage_events e
 where e.source = 'gateway' and e.upstream_id = $1::uuid and coalesce(e.resolved_model, e.requested_model) = any($5::text[])
  and e.occurred_at >= $2 and e.occurred_at < $3
  and (e.occurred_at >= $4 or e.occurred_at < least($6, $4)) and e.duration_ms is not null
 group by 1,2,3
 union all
 select 1, coalesce(e.resolved_model, e.requested_model), width_bucket(e.ttft_ms, `+latencyThresholdsSQL+`)::int, count(*)::bigint
 from usage_events e
 where e.source = 'gateway' and e.upstream_id = $1::uuid and coalesce(e.resolved_model, e.requested_model) = any($5::text[])
  and e.occurred_at >= $2 and e.occurred_at < $3
  and (e.occurred_at >= $4 or e.occurred_at < least($6, $4)) and e.ttft_ms is not null
 group by 1,2,3
 union all
 select 2, coalesce(e.resolved_model, e.requested_model), width_bucket(e.attempt_ttfb_ms, `+latencyThresholdsSQL+`)::int, count(*)::bigint
 from usage_events e
 where e.source = 'gateway' and e.upstream_id = $1::uuid and coalesce(e.resolved_model, e.requested_model) = any($5::text[])
  and e.occurred_at >= $2 and e.occurred_at < $3
  and (e.occurred_at >= $4 or e.occurred_at < least($6, $4)) and e.attempt_ttfb_ms is not null
 group by 1,2,3
 union all
 select 3, r.model, 0, coalesce(sum(r.duration_sum_ms),0)::bigint
 from usage_model_rollup_hourly r
 where r.upstream_id = $1::uuid and r.model = any($5::text[])
  and r.bucket_start >= date_trunc('hour', $2::timestamptz at time zone 'UTC') at time zone 'UTC'
  and r.bucket_start < $3 and r.bucket_start < $4
 group by 1,2,3
 union all
 select 4, r.model, 0, coalesce(sum(r.ttft_sum_ms),0)::bigint
 from usage_model_rollup_hourly r
 where r.upstream_id = $1::uuid and r.model = any($5::text[])
  and r.bucket_start >= date_trunc('hour', $2::timestamptz at time zone 'UTC') at time zone 'UTC'
  and r.bucket_start < $3 and r.bucket_start < $4
 group by 1,2,3
 union all
 select 5, r.model, 0, coalesce(sum(r.ttfb_sum_ms),0)::bigint
 from usage_model_rollup_hourly r
 where r.upstream_id = $1::uuid and r.model = any($5::text[])
  and r.bucket_start >= date_trunc('hour', $2::timestamptz at time zone 'UTC') at time zone 'UTC'
  and r.bucket_start < $3 and r.bucket_start < $4
 group by 1,2,3
 union all
 select 3, coalesce(e.resolved_model, e.requested_model), 0, coalesce(sum(e.duration_ms),0)::bigint
 from usage_events e
 where e.source = 'gateway' and e.upstream_id = $1::uuid and coalesce(e.resolved_model, e.requested_model) = any($5::text[])
  and e.occurred_at >= $2 and e.occurred_at < $3
  and (e.occurred_at >= $4 or e.occurred_at < least($6, $4))
 group by 1,2,3
 union all
 select 4, coalesce(e.resolved_model, e.requested_model), 0, coalesce(sum(e.ttft_ms),0)::bigint
 from usage_events e
 where e.source = 'gateway' and e.upstream_id = $1::uuid and coalesce(e.resolved_model, e.requested_model) = any($5::text[])
  and e.occurred_at >= $2 and e.occurred_at < $3
  and (e.occurred_at >= $4 or e.occurred_at < least($6, $4))
 group by 1,2,3
 union all
 select 5, coalesce(e.resolved_model, e.requested_model), 0, coalesce(sum(e.attempt_ttfb_ms),0)::bigint
 from usage_events e
 where e.source = 'gateway' and e.upstream_id = $1::uuid and coalesce(e.resolved_model, e.requested_model) = any($5::text[])
  and e.occurred_at >= $2 and e.occurred_at < $3
  and (e.occurred_at >= $4 or e.occurred_at < least($6, $4))
 group by 1,2,3
) h group by 1,2,3`, upstreamID, from, to, cutoff, models, boundaryEnd)
	if err != nil {
		return nil, err
	}
	if err := applyModelHistograms(histRows, out); err != nil {
		histRows.Close()
		return nil, err
	}
	histRows.Close()
	return out, nil
}

func applyModelHistograms(rows pgx.Rows, out map[string]UpstreamLatencyPair) error {
	type agg struct {
		duration, ttft, ttfb          []int64
		durationSum, ttftSum, ttfbSum int64
	}
	byKey := make(map[string]*agg)
	for rows.Next() {
		var kind, bucket int
		var model string
		var n int64
		if err := rows.Scan(&kind, &model, &bucket, &n); err != nil {
			return err
		}
		a := byKey[model]
		if a == nil {
			a = &agg{duration: make([]int64, latencyBuckets), ttft: make([]int64, latencyBuckets), ttfb: make([]int64, latencyBuckets)}
			byKey[model] = a
		}
		switch kind {
		case 0:
			if bucket >= 0 && bucket < len(a.duration) {
				a.duration[bucket] += n
			}
		case 1:
			if bucket >= 0 && bucket < len(a.ttft) {
				a.ttft[bucket] += n
			}
		case 2:
			if bucket >= 0 && bucket < len(a.ttfb) {
				a.ttfb[bucket] += n
			}
		case 3:
			a.durationSum += n
		case 4:
			a.ttftSum += n
		case 5:
			a.ttfbSum += n
		}
	}
	for model, a := range byKey {
		pair := out[model]
		pair.Window = latencyFromHistograms(a.duration, a.ttft, a.ttfb, a.durationSum, a.ttftSum, a.ttfbSum)
		out[model] = pair
	}
	return rows.Err()
}
