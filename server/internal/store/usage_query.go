package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/IvanLi-CN/token-ne/server/internal/cost"
)

// UsageRange is the occurred_at window shared by every usage query. Source,
// when set, additionally restricts the window to one source label such as
// "gateway" or an imported source name.
type UsageRange struct {
	From, To time.Time
	Source   *string
	// Timezone names the IANA zone used to cut "1d" buckets. Empty keeps the
	// legacy UTC-aligned buckets. Other intervals stay UTC-aligned: they are
	// rolling windows, not calendar days.
	Timezone string
	// Now is the reference instant the rollup cutoff is measured from. Callers
	// that already resolved "now" pass it so the raw/rollup split cannot drift
	// mid-request; the zero value means the wall clock.
	Now time.Time
}

// now returns the reference instant every rollup cutoff is measured from. An
// explicit Now keeps a read deterministic for its caller and for tests; zero
// falls back to the wall clock so existing callers keep their behavior.
func (r UsageRange) now() time.Time {
	if r.Now.IsZero() {
		return time.Now().UTC()
	}
	return r.Now.UTC()
}

// window renders the window predicate starting at placeholder n, plus the
// source predicate when set. n is never user input.
func (r UsageRange) window(n int) (string, []any) {
	if r.Source != nil {
		return fmt.Sprintf("occurred_at >= $%d and occurred_at < $%d and source = $%d", n, n+1, n+2),
			[]any{r.From, r.To, *r.Source}
	}
	return fmt.Sprintf("occurred_at >= $%d and occurred_at < $%d", n, n+1), []any{r.From, r.To}
}

type UsageTotals struct {
	Requests            int64       `json:"requests"`
	TotalTokens         json.Number `json:"total_tokens"`
	CostUSD             *float64    `json:"cost_usd"`
	CostKnownRequests   int64       `json:"cost_known_requests"`
	CostUnknownRequests int64       `json:"cost_unknown_requests"`
	SuccessRequests     int64       `json:"success_requests"`
	FailureRequests     int64       `json:"failure_requests"`
	InputTokens         int64       `json:"input_tokens"`
	TextInputTokens     int64       `json:"text_input_tokens"`
	CachedInputTokens   int64       `json:"cached_input_tokens"`
	// CachedInputTokensPaired restricts the cached counter to rows that also
	// recorded input_tokens, so a cache rate divides two identical row sets.
	CachedInputTokensPaired int64 `json:"cached_input_tokens_paired"`
	// InputTokensPaired is the matching denominator: it restricts the input
	// total to rows that also recorded cached_input_tokens, so the rate divides
	// two identical row sets instead of one known side by one unknown side.
	InputTokensPaired      int64 `json:"input_tokens_paired"`
	CacheWriteTokens       int64 `json:"cache_write_tokens"`
	AudioInputTokens       int64 `json:"audio_input_tokens"`
	OutputTokens           int64 `json:"output_tokens"`
	TextOutputTokens       int64 `json:"text_output_tokens"`
	ReasoningTokens        int64 `json:"reasoning_tokens"`
	AudioOutputTokens      int64 `json:"audio_output_tokens"`
	ImageInputTokens       int64 `json:"image_input_tokens"`
	CachedImageInputTokens int64 `json:"cached_image_input_tokens"`
	ImageOutputTokens      int64 `json:"image_output_tokens"`
}

type UsageOverview struct {
	UsageTotals
	SuccessRate    float64 `json:"success_rate"`
	P95Latency     *int    `json:"p95_latency_ms"`
	P95TTFT        *int    `json:"p95_ttft_ms"`
	P50Latency     *int    `json:"p50_latency_ms"`
	LatencySamples int64   `json:"latency_samples"`
	P50TTFT        *int    `json:"p50_ttft_ms"`
	TTFTSamples    int64   `json:"ttft_samples"`
	// AvgTTFT and AvgAttempts feed the live KPI averages; both stay nil when
	// the window holds no sample instead of collapsing to zero.
	AvgTTFT     *float64 `json:"avg_ttft_ms"`
	AvgAttempts *float64 `json:"avg_attempts"`
}

type UsagePoint struct {
	Bucket time.Time `json:"bucket"`
	UsageTotals
}

type UsageGroup struct {
	Key string `json:"key"`
	UsageTotals
	CostPerMillionTokens *float64 `json:"cost_per_million_tokens"`
}

type UsageSource struct {
	Source          string    `json:"source"`
	Requests        int64     `json:"requests"`
	FirstOccurredAt time.Time `json:"first_occurred_at"`
	LastOccurredAt  time.Time `json:"last_occurred_at"`
}

type RequestFilter struct {
	UsageRange
	Models         []string
	ResolvedModel  *string
	Upstreams      []string
	DownstreamKeys []string
	Statuses       []int
	// Outcome filters the terminal result (success, upstream_error, ...);
	// Statuses keeps filtering HTTP status for the historical request list.
	Outcomes []string
	Cursor   *Cursor
	Limit    int
}

type RequestSummary struct {
	EventID    string    `json:"event_id"`
	RequestID  string    `json:"request_id"`
	OccurredAt time.Time `json:"occurred_at"`
	// PromptCacheKey is optional metadata shared with live conversation
	// grouping. It is normalized by ingest and never carries a body.
	PromptCacheKey *string `json:"prompt_cache_key"`
	// Endpoint and Stream are properties of a gateway attempt. Imported history
	// never observes them, so both stay empty instead of inventing a value.
	Endpoint        *string `json:"endpoint"`
	RequestedModel  *string `json:"requested_model"`
	ResolvedModel   *string `json:"resolved_model"`
	PriceRevisionID *string `json:"price_revision_id"`
	UpstreamModel   *string `json:"upstream_model"`
	UpstreamID      *string `json:"upstream_id"`
	// UpstreamName is joined from the catalogue for display; imported history and
	// a deleted upstream legitimately have none.
	UpstreamName *string `json:"upstream_name"`
	// UpstreamArchived marks history whose upstream has since been archived;
	// the name stays readable so the row can still explain itself.
	UpstreamArchived   bool    `json:"upstream_archived"`
	AffinitySource     *string `json:"affinity_source"`
	AffinityEpoch      *int64  `json:"affinity_epoch"`
	AffinityGeneration *int64  `json:"affinity_generation"`
	AffinityUpstreamID *string `json:"affinity_upstream_id"`
	// EgressMode and EgressProxyID are the terminal attempt's egress; both are
	// absent for a phase-one event or an event with no upstream attempt.
	EgressMode    *string `json:"egress_mode"`
	EgressProxyID *string `json:"egress_proxy_id"`
	Stream        *bool   `json:"stream"`
	HTTPStatus    *int    `json:"http_status"`
	Outcome       string  `json:"outcome"`
	AttemptCount  int     `json:"attempt_count"`
	TTFT          *int    `json:"ttft_ms"`
	Duration      *int    `json:"duration_ms,omitempty"`
	// DownstreamKeyID and DownstreamKeyName identify the key that called the
	// gateway; the name is joined for display and is empty for a deleted key.
	DownstreamKeyID   *string `json:"downstream_key_id"`
	DownstreamKeyName *string `json:"downstream_key_name"`
	// DownstreamKeyArchived marks history whose key has since been archived.
	DownstreamKeyArchived bool `json:"downstream_key_archived"`
	// Source distinguishes gateway events from imported history.
	Source string `json:"source"`
	// RequestCount is 1 for gateway events and N for an imported hourly rollup
	// bucket; it is the source of the request totals.
	RequestCount int64 `json:"request_count"`
	// TotalTokens and CostUSD are the row's totals.
	TotalTokens *int64   `json:"total_tokens"`
	CostUSD     *float64 `json:"cost_usd"`
	// The per-row token dimensions and the error attribution ride on the list
	// payload so the record tables can show a cache rate and an error class
	// without a detail fetch. Every field is nullable: imported history and old
	// cores recorded nothing, and unknown stays unknown instead of becoming zero.
	InputTokens       *int64  `json:"input_tokens"`
	CachedInputTokens *int64  `json:"cached_input_tokens"`
	CacheWriteTokens  *int64  `json:"cache_write_tokens"`
	OutputTokens      *int64  `json:"output_tokens"`
	ReasoningTokens   *int64  `json:"reasoning_tokens"`
	ErrorClass        *string `json:"error_class"`
	ErrorCode         *string `json:"error_code"`
	// Transport compression facts of the terminal attempt. Every field is
	// nullable: imported history and phase-one cores have no observation.
	RequestBytesDownstream            *int64  `json:"request_bytes_downstream"`
	RequestBytesDecoded               *int64  `json:"request_bytes_decoded"`
	RequestBytesUpstream              *int64  `json:"request_bytes_upstream"`
	RequestContentEncodingDownstream  *string `json:"request_content_encoding_downstream"`
	RequestContentEncodingUpstream    *string `json:"request_content_encoding_upstream"`
	RequestCompressionAlgorithm       *string `json:"request_compression_algorithm"`
	RequestCompressionMode            *string `json:"request_compression_mode"`
	RequestCompressionLevel           *string `json:"request_compression_level"`
	RequestBodyRewritten              *bool   `json:"request_body_rewritten"`
	ResponseBytesUpstream             *int64  `json:"response_bytes_upstream"`
	ResponseBytesDecoded              *int64  `json:"response_bytes_decoded"`
	ResponseBytesDownstream           *int64  `json:"response_bytes_downstream"`
	ResponseContentEncodingUpstream   *string `json:"response_content_encoding_upstream"`
	ResponseContentEncodingDownstream *string `json:"response_content_encoding_downstream"`
	ResponseCompressionMode           *string `json:"response_compression_mode"`
}

type RequestDetail struct {
	RequestSummary
	// Attempts is the ordered per-attempt routing facts; empty for old cores.
	Attempts             []AttemptFact `json:"attempts"`
	RouteTrace           *RequestRoute `json:"route_trace"`
	TraceSource          string        `json:"trace_source"`
	ErrorMessage         *string       `json:"error_message"`
	UpstreamErrorCode    *string       `json:"upstream_error_code"`
	UpstreamErrorType    *string       `json:"upstream_error_type"`
	UpstreamErrorMessage *string       `json:"upstream_error_message"`
	// TextInputTokens/TextOutputTokens are the tokens billed at the text rates;
	// the detail counters include the cached, audio, image and reasoning parts.
	TextInputTokens        *int64 `json:"text_input_tokens"`
	TextOutputTokens       *int64 `json:"text_output_tokens"`
	AudioInputTokens       *int64 `json:"audio_input_tokens"`
	AudioOutputTokens      *int64 `json:"audio_output_tokens"`
	ImageInputTokens       *int64 `json:"image_input_tokens"`
	CachedImageInputTokens *int64 `json:"cached_image_input_tokens"`
	ImageOutputTokens      *int64 `json:"image_output_tokens"`
	AttemptTTFB            *int   `json:"attempt_ttfb_ms"`
	AttemptDuration        *int   `json:"attempt_duration_ms"`
	// Deprecated v1 aliases, always equal to the attempt_* fields.
	UpstreamTTFB        *int   `json:"upstream_ttfb_ms"`
	UpstreamDuration    *int   `json:"upstream_duration_ms"`
	RequestBytes        *int64 `json:"request_bytes"`
	ResponseBytes       *int64 `json:"response_bytes"`
	StatusRewrittenFrom *int   `json:"status_rewritten_from"`
	// RewrittenCode is the status rewrite rule code emitted downstream; null
	// for pass-through responses, fixed local mappings and old cores.
	RewrittenCode *string `json:"rewritten_code"`
	// ReasoningEffort is null for old cores and requests that omit it.
	ReasoningEffort *string `json:"reasoning_effort"`
	PriceSource     *string `json:"price_source"`
	PriceSourceID   *string `json:"price_source_id"`
	// CostParts splits the stored total by token component using the price
	// revision the event was billed with. It is empty when the event has no
	// revision or the stored use is not priceable.
	CostParts *CostParts `json:"cost_parts,omitempty"`
}

// CostParts is one request's money split by token component; every USD value
// is a decimal dollar string, and Tokens counts the billed component.
type CostParts struct {
	InputText        cost.Part `json:"input_text"`
	CachedInput      cost.Part `json:"cached_input"`
	CacheWrite       cost.Part `json:"cache_write"`
	AudioInput       cost.Part `json:"audio_input"`
	ImageInput       cost.Part `json:"image_input"`
	CachedImageInput cost.Part `json:"cached_image_input"`
	OutputText       cost.Part `json:"output_text"`
	Reasoning        cost.Part `json:"reasoning"`
	AudioOutput      cost.Part `json:"audio_output"`
	ImageOutput      cost.Part `json:"image_output"`
}

// AttemptFact is one upstream send inside a request. Only the terminal
// attempt feeds accounting; the rest explain the routing path.
type AttemptFact struct {
	AttemptIndex  int       `json:"attempt_index"`
	UpstreamID    string    `json:"upstream_id"`
	UpstreamName  *string   `json:"upstream_name"`
	UpstreamModel *string   `json:"upstream_model"`
	EgressMode    *string   `json:"egress_mode"`
	EgressProxyID *string   `json:"egress_proxy_id"`
	Status        *int      `json:"http_status"`
	ErrorClass    *string   `json:"error_class"`
	ErrorCode     *string   `json:"error_code"`
	Retry         bool      `json:"retry"`
	Terminal      bool      `json:"terminal"`
	TTFB          *int      `json:"ttfb_ms"`
	Duration      *int      `json:"duration_ms"`
	StartedAt     time.Time `json:"started_at"`
}

// RequestRoute is the decision snapshot recorded before the first attempt.
type RequestRoute struct {
	RequestedModel string          `json:"requested_model"`
	ResolvedModel  string          `json:"resolved_model"`
	Resolution     json.RawMessage `json:"resolution,omitempty"`
	Candidates     json.RawMessage `json:"candidates"`
	Excluded       json.RawMessage `json:"excluded"`
	Affinity       json.RawMessage `json:"affinity"`
	Truncated      bool            `json:"truncated"`
}

// usageTotals is the single column list every usage aggregate selects, in the
// order UsageTotals.fields scans. Adding a dimension here keeps the overview,
// the timeseries and the breakdown from drifting apart.
// The request counters are summed rather than counted: one row may stand for a
// whole rollup bucket, so `count(*)` would report buckets as requests.
const usageTotals = `coalesce(sum(request_count),0),
 coalesce(sum(total_tokens),0)::text,
 sum(cost_usd)::float8,
 -- Both sides must count requests, not rows: a bucket with a known cost stands
 -- for its whole request_count, exactly like the request total next to it.
 coalesce(sum(request_count) filter (where cost_usd is not null),0),
 coalesce(sum(success_count),0),
 coalesce(sum(failure_count),0),
 coalesce(sum(input_tokens),0),
 coalesce(sum(text_input_tokens),0),
 -- The cache rate needs numerator and denominator over the same rows: rows
 -- where BOTH counters are known. Imported history that predates the
 -- dimension columns records one side without the other, so a plain
 -- sum(cached) over every row would sit above sum(input) and yield a rate
 -- above 100%. Each sum therefore ignores the rows whose own column is null,
 -- which leaves exactly the both-known intersection in both aggregates.
 coalesce(sum(cached_input_tokens) filter (where input_tokens is not null),0),
 coalesce(sum(input_tokens) filter (where cached_input_tokens is not null),0),
 coalesce(sum(cached_input_tokens),0),
 coalesce(sum(cache_write_tokens),0),
 coalesce(sum(audio_input_tokens),0),
 coalesce(sum(output_tokens),0),
 coalesce(sum(text_output_tokens),0),
 coalesce(sum(reasoning_tokens),0),
 coalesce(sum(audio_output_tokens),0),
 coalesce(sum(image_input_tokens),0),
 coalesce(sum(cached_image_input_tokens),0),
 coalesce(sum(image_output_tokens),0)`

// usageTotalsPaired is the same column list over the union of raw events and
// hourly rollups. The union already exposes paired cache counters as columns,
// because a rollup row has no per-request rows to re-filter.
const usageTotalsPaired = `coalesce(sum(request_count),0),
 coalesce(sum(total_tokens),0)::text,
 sum(cost_usd)::float8,
 -- Both sides carry an explicit count: a raw row knows its own cost, while a
 -- rollup bucket carries the exact number of requests whose cost is known.
 -- Deriving it from the bucket's nullable total would credit every request in
 -- a partly priced hour.
 coalesce(sum(cost_known_requests),0),
 coalesce(sum(success_count),0),
 coalesce(sum(failure_count),0),
 coalesce(sum(input_tokens),0),
 coalesce(sum(text_input_tokens),0),
 coalesce(sum(cached_input_tokens_paired),0),
 coalesce(sum(input_tokens_paired),0),
 coalesce(sum(cached_input_tokens),0),
 coalesce(sum(cache_write_tokens),0),
 coalesce(sum(audio_input_tokens),0),
 coalesce(sum(output_tokens),0),
 coalesce(sum(text_output_tokens),0),
 coalesce(sum(reasoning_tokens),0),
 coalesce(sum(audio_output_tokens),0),
 coalesce(sum(image_input_tokens),0),
 coalesce(sum(cached_image_input_tokens),0),
 coalesce(sum(image_output_tokens),0)`

// fields lists the scan targets matching usageTotals column by column.
func (t *UsageTotals) fields() []any {
	return []any{&t.Requests, &t.TotalTokens, &t.CostUSD, &t.CostKnownRequests, &t.SuccessRequests,
		&t.FailureRequests, &t.InputTokens, &t.TextInputTokens, &t.CachedInputTokensPaired, &t.InputTokensPaired, &t.CachedInputTokens,
		&t.CacheWriteTokens, &t.AudioInputTokens,
		&t.OutputTokens, &t.TextOutputTokens, &t.ReasoningTokens, &t.AudioOutputTokens,
		&t.ImageInputTokens, &t.CachedImageInputTokens, &t.ImageOutputTokens}
}

// normalize derives the counter pairs the column list does not select directly.
func (t *UsageTotals) normalize() {
	t.CostUnknownRequests = t.Requests - t.CostKnownRequests
	// FailureRequests is summed, not derived: a rollup bucket can hold more
	// requests than success+failure when it also covers aborted attempts.
}

// normalize fills the totals and the derived cost-per-token rate. The rate is
// only meaningful when both cost and token counts are fully known.
func (g *UsageGroup) normalize() {
	g.UsageTotals.normalize()
	tokens, err := g.TotalTokens.Int64()
	if g.CostUSD == nil || err != nil || tokens <= 0 || g.CostUnknownRequests != 0 {
		return
	}
	v := *g.CostUSD * 1e6 / float64(tokens)
	g.CostPerMillionTokens = &v
}

// rollupCutoff is the first whole hour served from the rollup: the first hour
// that starts at or after the retention cutoff. Every earlier bucket ends at
// or before the cutoff and is complete; raw gateway rows at or after it stay
// raw. Aligning to the next hour on purpose keeps the hour containing the
// minute-accurate cutoff out of both halves, which would otherwise count it
// twice.
func (s *Store) rollupCutoff(now time.Time) time.Time {
	return RollupCutoff(now, s.UsageRetentionDays)
}

// RollupCutoff is the shared boundary between raw reads and rollup reads. Every
// reader rounds through it instead of on its own: two hand-rolled copies drifted
// once already, and the disagreement surfaced as a 5xx instead of the documented
// 400. The 5m guard is the one exception, and deliberately so: a 5m series has
// no rollup representation, so it tests RawCutoff instead.
func RollupCutoff(now time.Time, days int) time.Time {
	return firstWholeHour(RawCutoff(now, days))
}

// RawCutoff is the minute-accurate retention line: every raw gateway row at or
// after it still exists. The 5m interval has no rollup representation, so a 5m
// window is servable exactly when it starts at or after this instant. Comparing
// against the rounded rollup boundary instead would reject up to 59 minutes of
// complete data that the store can serve from raw rows.
func RawCutoff(now time.Time, days int) time.Time {
	if days <= 0 {
		days = 30
	}
	return now.UTC().AddDate(0, 0, -days)
}

// firstWholeHour rounds up to the next hour boundary. A time that already sits
// on the hour is returned unchanged, so callers can use it for both a cutoff
// that must not split a bucket and a rebuild floor that must not re-aggregate a
// partly pruned hour.
func firstWholeHour(at time.Time) time.Time {
	if aligned := at.Truncate(time.Hour); aligned.Equal(at) {
		return aligned
	}
	return at.Truncate(time.Hour).Add(time.Hour)
}

// usageFactsSQL unions raw events with hourly rollups on one boundary: every
// source before the rollup cutoff comes from the rollup and every source at or
// after it stays raw. Imported sources follow the same boundary because their
// hours are aggregated into the same tables; their raw rows remain for the
// request-level pages, but no read sums both halves.
//
// The rollup branch lowers ONLY its own lower bound to the hour containing
// r.From, because a bucket starts on the hour and a mid-hour From would
// otherwise drop the first hour of a long range. The raw branch keeps the
// minute-accurate From: sharing an hour-floored bound would pull in up to 59
// minutes before the requested window.
func (s *Store) usageFactsSQL(r UsageRange) (string, []any) {
	cutoff := s.rollupCutoff(r.now())
	args := []any{r.From, r.To, cutoff, r.Source}
	return `(
select occurred_at, source, requested_model, resolved_model, upstream_id, downstream_key_id, reasoning_effort,
 request_count, success_count, failure_count, attempt_count as attempts, total_tokens, cost_usd,
 case when cost_usd is not null then request_count else 0 end as cost_known_requests,
 input_tokens, text_input_tokens,
 case when input_tokens is not null then cached_input_tokens end as cached_input_tokens_paired,
 case when cached_input_tokens is not null then input_tokens end as input_tokens_paired,
 cached_input_tokens, cache_write_tokens, audio_input_tokens,
 output_tokens, text_output_tokens, reasoning_tokens, audio_output_tokens,
 image_input_tokens, cached_image_input_tokens, image_output_tokens,
 duration_ms, ttft_ms,
 coalesce(request_bytes_downstream, request_bytes) as request_bytes,
 coalesce(response_bytes_downstream, response_bytes) as response_bytes
from usage_events
where occurred_at >= $1 and occurred_at < $2
 and occurred_at >= $3
 and ($4::text is null or source = $4)
union all
select bucket_start, source, requested_model, resolved_model, upstream_id, downstream_key_id, reasoning_effort,
 requests, success_requests, failure_requests, attempts, total_tokens, cost_usd,
 cost_known_requests,
 input_tokens, text_input_tokens,
 cached_input_tokens_paired, input_tokens_paired,
 cached_input_tokens, cache_write_tokens, audio_input_tokens,
 output_tokens, text_output_tokens, reasoning_tokens, audio_output_tokens,
 image_input_tokens, cached_image_input_tokens, image_output_tokens,
 null::int, null::int, request_bytes, response_bytes
from usage_rollup_hourly
where bucket_start >= date_trunc('hour', $1::timestamptz at time zone 'UTC') at time zone 'UTC' and bucket_start < $2 and bucket_start < $3
 and ($4::text is null or $4 = source)
) facts`, args
}

const latencyBuckets = 23

// histogramBucketUpper returns the upper edge of a log-scale bucket. Bucket 0
// is below 1ms; buckets 1..19 are [2^(n-1), 2^n); bucket 20 and above are
// capped at the last threshold.
func histogramBucketUpper(bucket int) int {
	if bucket <= 0 {
		// Bucket 0 collects samples below the first 1ms threshold; 1 is its
		// ceiling, and returning 0 would read as a missing percentile.
		return 1
	}
	if bucket >= 20 {
		return 1_048_576
	}
	return 1 << bucket
}

func histogramTotal(hist []int64) int64 {
	var total int64
	for _, n := range hist {
		total += n
	}
	return total
}

func histogramPercentile(hist []int64, p float64) *int {
	total := histogramTotal(hist)
	if total == 0 {
		return nil
	}
	target := int64(math.Ceil(p * float64(total)))
	if target < 1 {
		target = 1
	}
	var seen int64
	for bucket, n := range hist {
		seen += n
		if seen >= target {
			value := histogramBucketUpper(bucket)
			return &value
		}
	}
	return nil
}

// usageQuerier is the read surface shared by the pool and a transaction, so the
// overview can read its totals and its histograms from one snapshot.
type usageQuerier interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

// rollupLatency merges recent raw latency samples with the stored histograms
// for old hours of every source, matching the totals union.
//
// All three results come from one statement on purpose: separate reads take
// separate snapshots, so a concurrent ingest could make latency_samples exceed
// the request count, and avg_ttft could divide a later sum by an earlier
// sample count. The caller passes a transaction for the same reason: the
// totals it reports beside these histograms must come from that snapshot too.
func (s *Store) rollupLatency(ctx context.Context, q usageQuerier, r UsageRange) ([]int64, []int64, int64, error) {
	cutoff := s.rollupCutoff(r.now())
	args := []any{r.From, r.To, cutoff, r.Source}
	rows, err := q.Query(ctx, `select kind, bucket, sum(n)::bigint from (
 select 0 as kind, width_bucket(duration_ms, `+latencyThresholdsSQL+`)::int as bucket, count(*)::bigint as n
 from usage_events
 where occurred_at >= $1 and occurred_at < $2
  and occurred_at >= $3
  and ($4::text is null or source = $4) and duration_ms is not null
 group by 1,2
 union all
 select 0, (u.ordinality - 1)::int, u.n
 from usage_rollup_latency_hourly l
 cross join lateral unnest(l.duration_hist) with ordinality as u(n, ordinality)
 where l.bucket_start >= date_trunc('hour', $1::timestamptz at time zone 'UTC') at time zone 'UTC' and l.bucket_start < $2 and l.bucket_start < $3
  and ($4::text is null or $4 = l.source)
 union all
 select 1, width_bucket(ttft_ms, `+latencyThresholdsSQL+`)::int, count(*)::bigint
 from usage_events
 where occurred_at >= $1 and occurred_at < $2
  and occurred_at >= $3
  and ($4::text is null or source = $4) and ttft_ms is not null
 group by 1,2
 union all
 select 1, (u.ordinality - 1)::int, u.n
 from usage_rollup_latency_hourly l
 cross join lateral unnest(l.ttft_hist) with ordinality as u(n, ordinality)
 where l.bucket_start >= date_trunc('hour', $1::timestamptz at time zone 'UTC') at time zone 'UTC' and l.bucket_start < $2 and l.bucket_start < $3
  and ($4::text is null or $4 = l.source)
 union all
 select 2, 0, coalesce(sum(ttft_ms),0)::bigint
 from usage_events
 where occurred_at >= $1 and occurred_at < $2
  and occurred_at >= $3
  and ($4::text is null or source = $4) and ttft_ms is not null
 union all
 select 2, 0, coalesce(sum(ttft_sum_ms),0)::bigint
 from usage_rollup_latency_hourly
 where bucket_start >= date_trunc('hour', $1::timestamptz at time zone 'UTC') at time zone 'UTC' and bucket_start < $2 and bucket_start < $3
  and ($4::text is null or $4 = source)
) h group by 1,2`, args...)
	if err != nil {
		return nil, nil, 0, err
	}
	defer rows.Close()
	duration := make([]int64, latencyBuckets)
	ttft := make([]int64, latencyBuckets)
	var ttftSum int64
	for rows.Next() {
		var kind, bucket int
		var n int64
		if err := rows.Scan(&kind, &bucket, &n); err != nil {
			return nil, nil, 0, err
		}
		switch kind {
		case 0:
			if bucket >= 0 && bucket < len(duration) {
				duration[bucket] += n
			}
		case 1:
			if bucket >= 0 && bucket < len(ttft) {
				ttft[bucket] += n
			}
		default:
			ttftSum += n
		}
	}
	if err := rows.Err(); err != nil {
		return nil, nil, 0, err
	}
	return duration, ttft, ttftSum, nil
}

// UsageOverviewRollup reads the same window as UsageOverview but fills old
// gateway hours from usage_rollup_hourly. Latency percentiles come from the
// merged raw/rollup histograms, not from recent raw samples alone.
func (s *Store) UsageOverviewRollup(ctx context.Context, r UsageRange) (UsageOverview, error) {
	if !r.From.Before(s.rollupCutoff(r.now())) {
		return s.UsageOverview(ctx, r)
	}
	// The totals and the histograms are two statements. Read from separate
	// snapshots a concurrent ingest can add a sample the totals never counted,
	// so latency_samples would exceed requests and the percentiles would cover
	// samples the totals exclude. One repeatable-read transaction closes that.
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return UsageOverview{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `set transaction isolation level repeatable read, read only`); err != nil {
		return UsageOverview{}, err
	}
	var v UsageOverview
	facts, args := s.usageFactsSQL(r)
	err = tx.QueryRow(ctx, `select `+usageTotalsPaired+`,
 null::int, null::int, null::int, 0::bigint, null::int, 0::bigint, null::float8,
 -- A rollup bucket stands for its own requests as attempts; a raw row carries
 -- its attempt_count. Both sides contribute the same quantity, so a window
 -- that mixes them still averages every request once. Gateway only, matching
 -- the raw path: imported history has no attempts and must not dilute it.
 sum(attempts) filter (where attempts is not null and source = 'gateway')::float8
 / nullif(sum(request_count) filter (where source = 'gateway'),0)
 from `+facts, args...).Scan(
		append(v.fields(), &v.P95Latency, &v.P95TTFT, &v.P50Latency, &v.LatencySamples, &v.P50TTFT, &v.TTFTSamples,
			&v.AvgTTFT, &v.AvgAttempts)...)
	if err != nil {
		return v, err
	}
	duration, ttft, ttftSum, err := s.rollupLatency(ctx, tx, r)
	if err != nil {
		return v, err
	}
	v.LatencySamples = histogramTotal(duration)
	v.TTFTSamples = histogramTotal(ttft)
	v.P50Latency = histogramPercentile(duration, 0.5)
	v.P95Latency = histogramPercentile(duration, 0.95)
	v.P50TTFT = histogramPercentile(ttft, 0.5)
	v.P95TTFT = histogramPercentile(ttft, 0.95)
	if v.TTFTSamples > 0 {
		avg := float64(ttftSum) / float64(v.TTFTSamples)
		v.AvgTTFT = &avg
	}
	v.normalize()
	if v.Requests > 0 {
		v.SuccessRate = float64(v.SuccessRequests) / float64(v.Requests)
	}
	if err := tx.Commit(ctx); err != nil {
		return v, err
	}
	return v, nil
}

func (s *Store) UsageOverview(ctx context.Context, r UsageRange) (UsageOverview, error) {
	var v UsageOverview
	where, args := r.window(1)
	err := s.Pool.QueryRow(ctx, `select `+usageTotals+`,
 percentile_disc(0.95) within group (order by duration_ms),
 percentile_disc(0.95) within group (order by ttft_ms),
 percentile_disc(0.5) within group (order by duration_ms),
 count(duration_ms),
 percentile_disc(0.5) within group (order by ttft_ms),
 count(ttft_ms),
 avg(ttft_ms)::float8,
 avg(attempt_count) filter (where source='gateway')::float8
 from usage_events where `+where, args...).Scan(
		append(v.fields(), &v.P95Latency, &v.P95TTFT, &v.P50Latency, &v.LatencySamples, &v.P50TTFT, &v.TTFTSamples,
			&v.AvgTTFT, &v.AvgAttempts)...)
	if err == nil {
		v.normalize()
		if v.Requests > 0 {
			v.SuccessRate = float64(v.SuccessRequests) / float64(v.Requests)
		}
	}
	return v, err
}

type CoreTrafficPoint struct {
	Bucket   time.Time
	Version  string
	Requests int64
}

// CoreTrafficSeries returns completed requests per core version in short,
// fixed buckets. Completion time is deliberate: long-lived streams started on
// an old version keep contributing after the weight change, which is exactly
// the drain behavior the actual-traffic chart must show.
func (s *Store) CoreTrafficSeries(ctx context.Context, since time.Time, interval time.Duration) ([]CoreTrafficPoint, error) {
	if interval <= 0 {
		return nil, errors.New("invalid traffic interval")
	}
	rows, err := s.Pool.Query(ctx, `select date_bin(make_interval(secs => $2), occurred_at, '1970-01-01 00:00:00+00'::timestamptz) as bucket,
core_version,count(*)::bigint
 from usage_events where occurred_at >= $1 and core_version is not null group by bucket,core_version order by bucket,core_version`, since, interval.Seconds())
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (CoreTrafficPoint, error) {
		var point CoreTrafficPoint
		err := row.Scan(&point.Bucket, &point.Version, &point.Requests)
		point.Bucket = point.Bucket.UTC()
		return point, err
	})
}

// UsageTimeseriesRollup builds the trend from recent raw events plus old
// gateway hours. Five-minute buckets have no rollup representation and fall
// back to the raw query; the overview page only asks for 5m on short windows.
func (s *Store) UsageTimeseriesRollup(ctx context.Context, r UsageRange, interval string) ([]UsagePoint, error) {
	if !r.From.Before(s.rollupCutoff(r.now())) {
		return s.UsageTimeseries(ctx, r, interval)
	}
	if interval == "5m" {
		// Five-minute buckets have no rollup representation, so the raw query is
		// the only source. It is complete for a window starting at or after the
		// minute-accurate retention line, which reaches earlier than the rounded
		// rollup boundary this function already tested above.
		if fiveMinuteIsRaw(r.From, r.now(), s.UsageRetentionDays) {
			return s.UsageTimeseries(ctx, r, interval)
		}
		return nil, errors.New("5m interval cannot cover rollups")
	}
	facts, args := s.usageFactsSQL(r)
	var query string
	if interval == "1d" {
		zone := r.Timezone
		if zone == "" {
			zone = "UTC"
		}
		// Rollup rows carry bucket_start, so their day is the day of the bucket
		// start while raw rows are grouped by their own instant. The two agree
		// whenever the business offset is a whole hour; at +05:30 or +05:45 an
		// hour bucket can straddle local midnight and is attributed whole to the
		// day it starts on. A bucket cannot be split without a finer histogram,
		// so the boundary shifts by up to an hour and docs/api.md says so.
		query = `select date_trunc('day', occurred_at at time zone $5) at time zone $5 as bucket, ` + usageTotalsPaired +
			` from ` + facts + ` group by bucket order by bucket`
		args = append(args, zone)
	} else if interval == "1h" {
		query = `select date_bin('1 hour', occurred_at, '1970-01-01 00:00:00+00'::timestamptz) as bucket, ` + usageTotalsPaired +
			` from ` + facts + ` group by bucket order by bucket`
	} else {
		return nil, errors.New("unsupported interval")
	}
	rows, err := s.Pool.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	points, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (UsagePoint, error) {
		var p UsagePoint
		err := row.Scan(append([]any{&p.Bucket}, p.fields()...)...)
		if err == nil {
			p.normalize()
		}
		p.Bucket = p.Bucket.UTC()
		return p, err
	})
	if err != nil {
		return nil, err
	}
	if interval == "1d" {
		// The rollup branch reaches back to the whole hour holding From, and a
		// bucket is attributed to the local day of its start. With a non-whole-hour
		// offset that day can precede From's own, so the fill has to emit it or the
		// point is silently dropped and the trend disagrees with the summary.
		return fillUsageDayBuckets(points, r)
	}
	return points, nil
}

func (s *Store) UsageTimeseries(ctx context.Context, r UsageRange, interval string) ([]UsagePoint, error) {
	var stride string
	switch interval {
	case "5m":
		stride = "5 minutes"
	case "1h":
		stride = "1 hour"
	case "1d":
		stride = "1 day"
	default:
		return nil, errors.New("unsupported interval")
	}
	where, args := r.window(1)
	query, args, err := bucketQuery(r, interval, stride, where, args)
	if err != nil {
		return nil, err
	}
	rows, err := s.Pool.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	points, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (UsagePoint, error) {
		var p UsagePoint
		err := row.Scan(append([]any{&p.Bucket}, p.fields()...)...)
		if err == nil {
			p.normalize()
		}
		p.Bucket = p.Bucket.UTC()
		return p, err
	})
	if err != nil {
		return nil, err
	}
	if interval == "1d" {
		return fillUsageDayBuckets(points, r)
	}
	return points, nil
}

// dayBucketStarts lists the local midnights covering the half-open [from,to)
// range. Calendar arithmetic follows loc, so DST days stay one day apart.
func dayBucketStarts(from, to time.Time, loc *time.Location) []time.Time {
	local := from.In(loc)
	day := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, loc)
	days := []time.Time{}
	for day.Before(to) {
		days = append(days, day)
		next := day.In(loc)
		day = time.Date(next.Year(), next.Month(), next.Day()+1, 0, 0, 0, 0, loc)
	}
	return days
}

// fiveMinuteIsRaw reports whether a 5m window can be answered from raw rows.
// They survive to the minute-accurate retention line, so the window must start
// at or after it; the rounded rollup boundary is later and would refuse windows
// whose data is still complete.
func fiveMinuteIsRaw(from, now time.Time, days int) bool {
	return !from.Before(RawCutoff(now, days))
}

// fillUsageDayBuckets emits a zero point for every idle local day. The API
// otherwise returns only non-empty groups, which would leave the trend chart
// with missing days once clients stopped synthesizing a UTC grid.
func fillUsageDayBuckets(points []UsagePoint, r UsageRange) ([]UsagePoint, error) {
	zone := r.Timezone
	if zone == "" {
		zone = "UTC"
	}
	loc, err := time.LoadLocation(zone)
	if err != nil {
		return nil, err
	}
	byBucket := make(map[int64]UsagePoint, len(points))
	for _, p := range points {
		byBucket[p.Bucket.Unix()] = p
	}
	starts := dayBucketStarts(r.From, r.To, loc)
	// The rollup branch reaches back to the whole hour holding From, and a bucket
	// is attributed to the local day of its start. With a non-whole-hour business
	// offset that day can precede From's own, so those points lead the grid
	// instead of being dropped. Deriving the widened start from the offset would
	// add a day that holds no point whenever the earliest bucket is in From's own
	// local day but its midnight precedes a mid-day From.
	lead := 0
	for lead < len(points) && (len(starts) == 0 || points[lead].Bucket.Before(starts[0])) {
		lead++
	}
	if lead > 0 {
		leadDays := make([]time.Time, 0, lead)
		for _, p := range points[:lead] {
			leadDays = append(leadDays, p.Bucket)
		}
		starts = append(leadDays, starts...)
	}
	out := make([]UsagePoint, 0, len(starts))
	for _, day := range starts {
		if p, ok := byBucket[day.Unix()]; ok {
			out = append(out, p)
			continue
		}
		zero := UsagePoint{Bucket: day.UTC()}
		zero.TotalTokens = json.Number("0")
		zero.CostUSD = new(float64)
		out = append(out, zero)
	}
	return out, nil
}

// bucketQuery selects the bucket column and its arguments. Calendar-day
// buckets follow the business timezone, so a DST day is 23 or 25 hours;
// rolling intervals keep the epoch-anchored UTC grid.
func bucketQuery(r UsageRange, interval, stride, where string, args []any) (string, []any, error) {
	if interval == "1d" {
		zone := r.Timezone
		if zone == "" {
			zone = "UTC"
		}
		n := len(args) + 1
		return fmt.Sprintf(`select date_trunc('day',occurred_at at time zone $%d) at time zone $%d as bucket,
 `, n, n) + usageTotals + ` from usage_events where ` + where + ` group by bucket order by bucket`, append(args, zone), nil
	}
	return fmt.Sprintf(`select date_bin($%d::text::interval,occurred_at,'1970-01-01 00:00:00+00'::timestamptz) as bucket,
 `, len(args)+1) + usageTotals + ` from usage_events where ` + where + ` group by bucket order by bucket`, append(args, stride), nil
}

func (s *Store) UsageBreakdown(ctx context.Context, r UsageRange, group string) ([]UsageGroup, error) {
	var column string
	switch group {
	case "model":
		column = "coalesce(resolved_model, requested_model)"
	case "upstream":
		column = "upstream_id::text"
	case "downstream_key":
		column = "downstream_key_id::text"
	case "reasoning_effort":
		column = "reasoning_effort"
	case "source":
		column = "source"
	default:
		return nil, errors.New("unsupported group")
	}
	where, args := r.window(1)
	rows, err := s.Pool.Query(ctx, `select coalesce(`+column+`,'unknown') as key,`+usageTotals+
		` from usage_events where `+where+` group by 1 order by sum(request_count) desc,key`, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (UsageGroup, error) {
		var g UsageGroup
		err := row.Scan(append([]any{&g.Key}, g.fields()...)...)
		if err == nil {
			g.normalize()
		}
		return g, err
	})
}

// UsageBreakdownRollup groups the union of raw events and hourly rollups. It is
// the long-range counterpart of UsageBreakdown: old gateway hours come from the
// rollup, imported rows stay raw.
func (s *Store) UsageBreakdownRollup(ctx context.Context, r UsageRange, group string) ([]UsageGroup, error) {
	if !r.From.Before(s.rollupCutoff(r.now())) {
		return s.UsageBreakdown(ctx, r, group)
	}
	var column string
	switch group {
	case "model":
		column = "coalesce(resolved_model, requested_model)"
	case "upstream":
		column = "upstream_id::text"
	case "downstream_key":
		column = "downstream_key_id::text"
	case "reasoning_effort":
		column = "reasoning_effort"
	case "source":
		column = "source"
	default:
		return nil, errors.New("unsupported breakdown group")
	}
	facts, args := s.usageFactsSQL(r)
	rows, err := s.Pool.Query(ctx, `select coalesce(`+column+`,'unknown') as key,`+usageTotalsPaired+
		` from `+facts+` group by 1 order by sum(request_count) desc,key`, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (UsageGroup, error) {
		var g UsageGroup
		err := row.Scan(append([]any{&g.Key}, g.fields()...)...)
		if err == nil {
			g.normalize()
		}
		return g, err
	})
}

// UsageRollupBreakdown reads the long-lived hourly aggregates. It is the read
// surface for ranges whose raw events have already been pruned. Every source's
// hours live here: gateway hours are rebuilt by the retention pass, imported
// hours by ops/sql/usage-history-dedupe/05-build-import-rollups.sql.
func (s *Store) UsageRollupBreakdown(ctx context.Context, r UsageRange, group string, limit int) ([]UsageGroup, error) {
	var column string
	switch group {
	case "model":
		column = "coalesce(resolved_model, requested_model)"
	case "upstream":
		column = "upstream_id::text"
	case "downstream_key":
		column = "downstream_key_id::text"
	case "reasoning_effort":
		column = "reasoning_effort"
	case "source":
		column = "source"
	default:
		return nil, errors.New("unsupported rollup group")
	}
	if limit < 1 {
		limit = 50
	}
	if limit > 100 {
		limit = 100
	}
	// Every source's hours live here, so the range alone selects them and
	// r.Source narrows to one below.
	where := "bucket_start >= $1 and bucket_start < $2"
	args := []any{r.From.Truncate(time.Hour), r.To}
	if r.Source != nil {
		where += " and source = $3"
		args = append(args, *r.Source)
	}
	args = append(args, limit)
	rows, err := s.Pool.Query(ctx, fmt.Sprintf(`select coalesce(%s,'unknown') as key,
coalesce(sum(requests),0),
coalesce(sum(total_tokens),0)::text,
sum(cost_usd)::float8,
coalesce(sum(cost_known_requests),0),
coalesce(sum(success_requests),0),
coalesce(sum(failure_requests),0),
coalesce(sum(input_tokens),0),
coalesce(sum(text_input_tokens),0),
coalesce(sum(cached_input_tokens_paired),0),
coalesce(sum(input_tokens_paired),0),
coalesce(sum(cached_input_tokens),0),
coalesce(sum(cache_write_tokens),0),
coalesce(sum(audio_input_tokens),0),
coalesce(sum(output_tokens),0),
coalesce(sum(text_output_tokens),0),
coalesce(sum(reasoning_tokens),0),
coalesce(sum(audio_output_tokens),0),
coalesce(sum(image_input_tokens),0),
coalesce(sum(cached_image_input_tokens),0),
coalesce(sum(image_output_tokens),0)
from usage_rollup_hourly where source = 'gateway' and `+where+` group by 1 order by sum(requests) desc,key limit $%d`, column, len(args)), args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (UsageGroup, error) {
		var g UsageGroup
		err := row.Scan(append([]any{&g.Key}, g.fields()...)...)
		if err == nil {
			g.normalize()
		}
		return g, err
	})
}

// OldestGatewayHour returns the instant of the oldest surviving gateway row, or
// the zero value when none survive. Callers round it to an hour themselves: the
// offset inside that hour is what separates an hour a prune cut in the middle
// from one where the gateway history simply starts, and the two need opposite
// handling.
func (s *Store) OldestGatewayHour(ctx context.Context) (time.Time, error) {
	var at *time.Time
	if err := s.Pool.QueryRow(ctx, `select min(occurred_at) from usage_events where source = 'gateway'`).Scan(&at); err != nil {
		return time.Time{}, err
	}
	if at == nil {
		return time.Time{}, nil
	}
	return at.UTC(), nil
}

// UsageSources lists every source that has reported usage, with its coverage.
// Coverage spans the hourly rollups: gateway raw rows are pruned below the
// cutoff and imported rows below it are aggregated, so a picker that only read
// usage_events would claim either source starts at the retention cutoff.
func (s *Store) UsageSources(ctx context.Context) ([]UsageSource, error) {
	// The same boundary the read surfaces use: rows below the cutoff live in the
	// rollup, so counting both halves would double the hours that exist in both
	// (recent ones on every refresh, the whole window after a first backfill).
	cutoff := s.rollupCutoff(time.Now())
	rows, err := s.Pool.Query(ctx, `select source, sum(requests)::bigint, min(first), max(last) from (
 select source, coalesce(sum(request_count),0) as requests, min(occurred_at) as first, max(occurred_at) as last
 from usage_events where occurred_at >= $1 group by 1
 union all
 -- A bucket only knows the hour it covers, so report its start: adding an hour
 -- would claim coverage past the newest event the bucket actually holds.
 select source, coalesce(sum(requests),0), min(bucket_start), max(bucket_start)
 from usage_rollup_hourly where bucket_start < $1 group by 1
) s group by 1 order by 1`, cutoff)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (UsageSource, error) {
		var v UsageSource
		err := row.Scan(&v.Source, &v.Requests, &v.FirstOccurredAt, &v.LastOccurredAt)
		v.FirstOccurredAt = v.FirstOccurredAt.UTC()
		v.LastOccurredAt = v.LastOccurredAt.UTC()
		return v, err
	})
}

const requestColumns = `u.event_id::text,u.request_id,u.occurred_at,u.endpoint,u.requested_model,u.resolved_model,
u.price_revision_id,u.upstream_model,u.upstream_id::text,u.egress_mode,u.egress_proxy_id::text,u.stream,u.http_status,u.outcome,u.attempt_count,u.ttft_ms,u.duration_ms,u.prompt_cache_key,up.name,coalesce(up.archived_at is not null,false),
u.downstream_key_id::text,k.name,coalesce(k.archived_at is not null,false),u.source,u.total_tokens,u.cost_usd::float8,
u.affinity_source,u.affinity_epoch,u.affinity_generation,u.affinity_upstream_id::text,
coalesce(u.request_bytes_downstream,u.request_bytes),u.request_bytes_decoded,u.request_bytes_upstream,
u.request_content_encoding_downstream,u.request_content_encoding_upstream,
u.request_compression_algorithm,u.request_compression_mode,u.request_compression_level,u.request_body_rewritten,
u.response_bytes_upstream,u.response_bytes_decoded,coalesce(u.response_bytes_downstream,u.response_bytes),
u.response_content_encoding_upstream,u.response_content_encoding_downstream,u.response_compression_mode,u.request_count,
u.input_tokens,u.cached_input_tokens,u.cache_write_tokens,u.output_tokens,u.reasoning_tokens,u.error_class,u.error_code`

// requestFrom carries the catalogue joins every request query needs for the
// trailing `up.name` and `k.name` columns in requestColumns.
const requestFrom = `from usage_events u left join upstreams up on up.id=u.upstream_id
 left join downstream_api_keys k on k.id=u.downstream_key_id`

func (v *RequestSummary) fields() []any {
	return []any{&v.EventID, &v.RequestID, &v.OccurredAt, &v.Endpoint, &v.RequestedModel, &v.ResolvedModel,
		&v.PriceRevisionID, &v.UpstreamModel, &v.UpstreamID, &v.EgressMode, &v.EgressProxyID, &v.Stream, &v.HTTPStatus, &v.Outcome, &v.AttemptCount, &v.TTFT, &v.Duration, &v.PromptCacheKey,
		&v.UpstreamName, &v.UpstreamArchived, &v.DownstreamKeyID, &v.DownstreamKeyName, &v.DownstreamKeyArchived, &v.Source, &v.TotalTokens, &v.CostUSD,
		&v.AffinitySource, &v.AffinityEpoch, &v.AffinityGeneration, &v.AffinityUpstreamID,
		&v.RequestBytesDownstream, &v.RequestBytesDecoded, &v.RequestBytesUpstream,
		&v.RequestContentEncodingDownstream, &v.RequestContentEncodingUpstream,
		&v.RequestCompressionAlgorithm, &v.RequestCompressionMode, &v.RequestCompressionLevel, &v.RequestBodyRewritten,
		&v.ResponseBytesUpstream, &v.ResponseBytesDecoded, &v.ResponseBytesDownstream,
		&v.ResponseContentEncodingUpstream, &v.ResponseContentEncodingDownstream, &v.ResponseCompressionMode, &v.RequestCount,
		&v.InputTokens, &v.CachedInputTokens, &v.CacheWriteTokens, &v.OutputTokens, &v.ReasoningTokens, &v.ErrorClass, &v.ErrorCode}
}

func (s *Store) UsageRequests(ctx context.Context, f RequestFilter) ([]RequestSummary, error) {
	var before *time.Time
	var id *string
	if f.Cursor != nil {
		before, id = &f.Cursor.Time, &f.Cursor.ID
	}
	// The window keeps $1/$2 and the source is appended as $10 so the
	// pre-existing placeholders stay stable.
	rows, err := s.Pool.Query(ctx, `select `+requestColumns+` `+requestFrom+` where occurred_at >= $1 and occurred_at < $2
 and (coalesce(cardinality($3::text[]),0) = 0 or requested_model = any($3::text[]))
 and ($9::text is null or resolved_model=$9)
 and (coalesce(cardinality($4::uuid[]),0) = 0 or upstream_id = any($4::uuid[]))
 and (coalesce(cardinality($5::int[]),0) = 0 or http_status = any($5::int[]))
 and ($6::timestamptz is null or (occurred_at,event_id)<($6,$7::uuid))
 and ($10::text is null or u.source=$10)
	and (coalesce(cardinality($11::uuid[]),0) = 0 or downstream_key_id = any($11::uuid[]))
	and (coalesce(cardinality($12::text[]),0) = 0 or u.outcome = any($12::text[]))
	order by occurred_at desc,event_id desc limit $8`, f.From, f.To, f.Models, f.Upstreams, f.Statuses, before, id, f.Limit, f.ResolvedModel, f.Source, f.DownstreamKeys, f.Outcomes)

	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (RequestSummary, error) {
		var v RequestSummary
		err := row.Scan(v.fields()...)
		v.OccurredAt = v.OccurredAt.UTC()
		return v, err
	})
}

func (s *Store) UsageRequest(ctx context.Context, id string) (RequestDetail, error) {
	var v RequestDetail
	var base cost.Prices
	var rawTiers []byte
	var revisionUsable bool
	err := s.Pool.QueryRow(ctx, `select `+requestColumns+`,pr.source,pr.source_id,error_message,upstream_error_code,upstream_error_type,upstream_error_message,text_input_tokens,text_output_tokens,
 audio_input_tokens,audio_output_tokens,
 image_input_tokens,cached_image_input_tokens,image_output_tokens,
 attempt_ttfb_ms,attempt_duration_ms,
request_bytes,response_bytes,status_rewritten_from,rewritten_code,reasoning_effort,
pr.input_usd_per_mtok::text,pr.cached_input_usd_per_mtok::text,pr.output_usd_per_mtok::text,
pr.cache_write_usd_per_mtok::text,pr.audio_input_usd_per_mtok::text,pr.audio_output_usd_per_mtok::text,
pr.reasoning_usd_per_mtok::text,pr.image_input_usd_per_mtok::text,
pr.cached_image_input_usd_per_mtok::text,pr.image_output_usd_per_mtok::text,
 pr.tiers,u.price_revision_id is not null `+requestFrom+` left join price_revisions pr on pr.id=u.price_revision_id where request_id=$1
 order by occurred_at desc,event_id desc limit 1`, id).Scan(append(v.fields(), &v.PriceSource, &v.PriceSourceID, &v.ErrorMessage, &v.UpstreamErrorCode, &v.UpstreamErrorType, &v.UpstreamErrorMessage, &v.TextInputTokens, &v.TextOutputTokens,
		&v.AudioInputTokens, &v.AudioOutputTokens,
		&v.ImageInputTokens, &v.CachedImageInputTokens, &v.ImageOutputTokens,
		&v.AttemptTTFB, &v.AttemptDuration,
		&v.RequestBytes, &v.ResponseBytes, &v.StatusRewrittenFrom, &v.RewrittenCode, &v.ReasoningEffort,
		&base.Input, &base.Cached, &base.Output, &base.CacheWrite, &base.AudioIn, &base.AudioOut,
		&base.Reasoning, &base.ImageIn, &base.CachedImageIn, &base.ImageOut,
		&rawTiers, &revisionUsable)...)
	v.OccurredAt = v.OccurredAt.UTC()
	if err != nil {
		return v, normalize(err)
	}
	v.UpstreamTTFB = v.AttemptTTFB
	v.UpstreamDuration = v.AttemptDuration
	if revisionUsable {
		// The stored total came from this revision, so splitting with it keeps the
		// parts and the total on the same price facts.
		v.CostParts = breakdownParts(base, rawTiers, v)
	}
	rows, err := s.Pool.Query(ctx, `select a.attempt_index,a.upstream_id,up.name,a.upstream_model,a.egress_mode,a.egress_proxy_id,a.status,a.error_class,a.error_code,a.retry,a.is_terminal,a.ttfb_ms,a.duration_ms,a.occurred_at
from request_attempts a left join upstreams up on up.id=a.upstream_id
where a.terminal_event_id=$1 order by a.attempt_index`, v.EventID)
	if err != nil {
		return v, normalize(err)
	}
	defer rows.Close()
	for rows.Next() {
		var a AttemptFact
		if err := rows.Scan(&a.AttemptIndex, &a.UpstreamID, &a.UpstreamName, &a.UpstreamModel, &a.EgressMode, &a.EgressProxyID, &a.Status, &a.ErrorClass, &a.ErrorCode, &a.Retry, &a.Terminal, &a.TTFB, &a.Duration, &a.StartedAt); err != nil {
			return v, err
		}
		a.StartedAt = a.StartedAt.UTC()
		v.Attempts = append(v.Attempts, a)
	}
	if err := rows.Err(); err != nil {
		return v, err
	}
	// Release the attempt query's pooled connection before acquiring another
	// one for the route snapshot; holding both can exhaust the pool under
	// concurrent detail reads.
	rows.Close()
	var route RequestRoute
	if err := s.Pool.QueryRow(ctx, `select coalesce(nullif(r.resolution->>'requested_model',''),e.requested_model,''),
 coalesce(nullif(r.resolution->>'resolved_model',''),e.resolved_model,''),
 r.resolution,r.candidates,r.excluded,r.affinity,r.truncated
 from request_routes r join usage_events e on e.event_id=r.terminal_event_id
 where r.terminal_event_id=$1`, v.EventID).Scan(&route.RequestedModel, &route.ResolvedModel, &route.Resolution, &route.Candidates, &route.Excluded, &route.Affinity, &route.Truncated); err == nil {
		if len(route.Candidates) == 0 || string(route.Candidates) == "null" {
			route.Candidates = json.RawMessage("[]")
		}
		if len(route.Excluded) == 0 || string(route.Excluded) == "null" {
			route.Excluded = json.RawMessage("[]")
		}
		v.RouteTrace = &route
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return v, err
	}
	return v, nil
}

// breakdownParts splits one stored row using the revision it was billed with.
// A row with a stored total but no price facts keeps a nil breakdown rather
// than a zeroed one, because zero dollars would read as a free request.
func breakdownParts(base cost.Prices, rawTiers []byte, row RequestDetail) *CostParts {
	var tiers []cost.Tier
	if len(rawTiers) > 0 {
		if err := json.Unmarshal(rawTiers, &tiers); err != nil {
			tiers = nil
		}
	}
	parts, ok := cost.Breakdown(base, tiers, cost.Usage{
		TextInput: row.TextInputTokens, TextOutput: row.TextOutputTokens,
		Input: row.InputTokens, Cached: row.CachedInputTokens, CacheWrite: row.CacheWriteTokens,
		AudioIn: row.AudioInputTokens, AudioOut: row.AudioOutputTokens,
		Reasoning: row.ReasoningTokens, Output: row.OutputTokens,
		ImageIn: row.ImageInputTokens, CachedImageIn: row.CachedImageInputTokens,
		ImageOut: row.ImageOutputTokens,
	})
	// A structurally valid breakdown can still fail to reproduce the stored
	// total: a dangling price revision leaves every rate null, and a component
	// with tokens but no rate leaves it partially priced. Returning such a split
	// would render every component as free beside an unknown total.
	if !ok || parts.TotalUSD() == nil {
		return nil
	}
	return &CostParts{
		InputText: parts.InputText, CachedInput: parts.CachedInput,
		CacheWrite: parts.CacheWrite, AudioInput: parts.AudioInput,
		ImageInput: parts.ImageInput, CachedImageInput: parts.CachedImageInput,
		OutputText: parts.OutputText, Reasoning: parts.Reasoning,
		AudioOutput: parts.AudioOutput, ImageOutput: parts.ImageOutput,
	}
}

// PruneUsage, PruneAudit and PruneRouteRejections delete one bounded batch.
// Scheduling belongs to callers; the API does not execute these hooks on startup
// or in the background.
// Pruning only touches gateway rows: imported history is a permanent record of
// facts the gateway never saw, so the gateway retention window must not
// silently delete it.
func (s *Store) PruneUsage(ctx context.Context, now time.Time, limit int) (int64, error) {
	days := s.UsageRetentionDays
	if days < 1 || days > 3650 {
		days = 30
	}
	if limit < 1 || limit > 10000 {
		return 0, errors.New("prune limit must be between 1 and 10000")
	}
	// The same writer lock a rollup pass takes: deleting rows out of an hour that
	// pass is aggregating would freeze a fragment as that hour's only record.
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := lockRollupWriters(ctx, tx); err != nil {
		return 0, err
	}
	tag, err := tx.Exec(ctx, `delete from usage_events where event_id in (
		select event_id from usage_events where occurred_at < $1 and source = 'gateway'
		order by occurred_at,event_id limit $2 for update skip locked)`,
		now.Add(-time.Duration(days)*24*time.Hour), limit)
	if err != nil {
		return 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}

// PruneUsageRollups deletes old hourly aggregates only when an operator has
// explicitly set USAGE_ROLLUP_RETENTION_DAYS; zero keeps them forever.
func (s *Store) PruneUsageRollups(ctx context.Context, now time.Time, limit int) (int64, error) {
	days := s.UsageRollupRetentionDays
	if days <= 0 {
		return 0, nil
	}
	if days > 36500 {
		days = 36500
	}
	// Floored to the hour: the read surfaces keep every bucket at or above the
	// rounded-up cutoff, and deleting the bucket that straddles the raw cutoff
	// would blank the oldest hour of every long window.
	cutoff := now.UTC().Add(-time.Duration(days) * 24 * time.Hour).Truncate(time.Hour)
	if limit < 1 || limit > 10000 {
		return 0, errors.New("prune limit must be between 1 and 10000")
	}
	// `limit` counts hours, not rows. The totals table holds one row per hour
	// and dimension combination while the histogram holds exactly one, so a
	// per-table row limit would advance the two cutoffs to different hours and
	// leave hours with counts but no percentiles (or the reverse). One statement
	// picks the hours once and deletes both tables from that same set.
	// The writer lock keeps the doomed set stable against a pass rebuilding one of
	// those hours from rows this prune has not deleted yet.
	//
	// Only gateway hours age out. An imported hour is aggregated from raw rows
	// that are never pruned, so the rollup is the only copy the read surfaces see
	// below the cutoff: deleting it would blank that history until a rebuild runs.
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := lockRollupWriters(ctx, tx); err != nil {
		return 0, err
	}
	var total int64
	err = tx.QueryRow(ctx, `
with doomed as (
 select bucket_start from (
  select bucket_start from usage_rollup_hourly where source = 'gateway' and bucket_start < $1
  union
  select bucket_start from usage_rollup_latency_hourly where source = 'gateway' and bucket_start < $1
  union
  select bucket_start from usage_conversation_rollup_hourly where bucket_start < $1
  union
  select bucket_start from usage_upstream_rollup_hourly where bucket_start < $1
  union
  select bucket_start from usage_model_rollup_hourly where bucket_start < $1
 ) u order by bucket_start limit $2
), totals as (
 delete from usage_rollup_hourly where source = 'gateway' and bucket_start in (select bucket_start from doomed) returning 1
), hists as (
 delete from usage_rollup_latency_hourly where source = 'gateway' and bucket_start in (select bucket_start from doomed) returning 1
), conversations as (
 delete from usage_conversation_rollup_hourly where bucket_start in (select bucket_start from doomed) returning 1
), upstreams as (
 delete from usage_upstream_rollup_hourly where bucket_start in (select bucket_start from doomed) returning 1
), models as (
 delete from usage_model_rollup_hourly where bucket_start in (select bucket_start from doomed) returning 1
)
select (select count(*) from totals) + (select count(*) from hists) + (select count(*) from conversations) + (select count(*) from upstreams) + (select count(*) from models)`, cutoff, limit).Scan(&total)
	if err != nil {
		return 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return total, nil
}

func (s *Store) PruneAudit(ctx context.Context, now time.Time, limit int) (int64, error) {
	return s.prune(ctx, now.Add(-90*24*time.Hour), limit, `delete from audit_events where id in (
 select id from audit_events where created_at < $1 order by created_at,id limit $2 for update skip locked)`)
}

// PruneRouteRejections keeps the configured rejection window. Rejection rows do
// not cascade from usage_events, so they need their own bounded delete.
func (s *Store) PruneRouteRejections(ctx context.Context, now time.Time, limit int) (int64, error) {
	days := s.RouteRejectionRetentionDays
	if days < 1 || days > 3650 {
		days = 7
	}
	return s.prune(ctx, now.Add(-time.Duration(days)*24*time.Hour), limit, `delete from route_rejections where id in (
 select id from route_rejections where occurred_at < $1 order by occurred_at,id limit $2 for update skip locked)`)
}

func (s *Store) prune(ctx context.Context, cutoff time.Time, limit int, sql string) (int64, error) {
	if limit < 1 || limit > 10000 {
		return 0, errors.New("prune limit must be between 1 and 10000")
	}
	tag, err := s.Pool.Exec(ctx, sql, cutoff, limit)
	return tag.RowsAffected(), err
}
