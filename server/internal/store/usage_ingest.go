package store

import (
	"context"
	"encoding/json"
	"log/slog"
	"slices"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/cost"
	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/jackc/pgx/v5"
)

type pricedUsage struct {
	usage.Event
	Cost                 *string `json:"cost_usd"`
	PriceRevisionID      *string `json:"price_revision_id"`
	PriceResolutionState string  `json:"price_resolution_state"`
}

type attemptRow struct {
	TerminalEventID   string    `json:"terminal_event_id"`
	RequestID         string    `json:"request_id"`
	RequestOccurredAt time.Time `json:"request_occurred_at"`
	AttemptIndex      int       `json:"attempt_index"`
	OccurredAt        time.Time `json:"occurred_at"`
	UpstreamID        string    `json:"upstream_id"`
	UpstreamModel     *string   `json:"upstream_model"`
	EgressMode        *string   `json:"egress_mode"`
	EgressProxyID     *string   `json:"egress_proxy_id"`
	Status            *int      `json:"status"`
	ErrorClass        *string   `json:"error_class"`
	ErrorCode         *string   `json:"error_code"`
	Retry             bool      `json:"retry"`
	IsTerminal        bool      `json:"is_terminal"`
	TTFB              *int      `json:"ttfb_ms"`
	Duration          *int      `json:"duration_ms"`
}

// bindingTime decodes the timestamps the binding query emits. PostgreSQL
// renders an interval with no lower bound as "-infinity", which time.Time's
// JSON decoder rejects; every migrated model carries that sentinel.
type bindingTime struct{ time.Time }

func (t *bindingTime) UnmarshalJSON(data []byte) error {
	switch string(data) {
	case `"-infinity"`:
		t.Time = time.Time{}
		return nil
	case `"infinity"`:
		t.Time = time.Date(9999, 12, 31, 23, 59, 59, 0, time.UTC)
		return nil
	}
	return t.Time.UnmarshalJSON(data)
}

// priceBinding is one half-open binding interval of a system model. It is the
// only authority for resolving the ledger in effect at an event instant.
type priceBinding struct {
	LedgerID    string       `json:"LedgerID"`
	EffectiveAt bindingTime  `json:"EffectiveAt"`
	ReleasedAt  *bindingTime `json:"ReleasedAt"`
}

// priceSnapshot is the ingestion view of shared price ledgers: the binding
// intervals of each requested model, and the timelines of every ledger those
// intervals reference.
type priceSnapshot struct {
	Bindings map[string][]priceBinding `json:"Bindings"`
	Ledgers  map[string]priceProfile   `json:"Ledgers"`
}

// ledgerAt resolves the ledger in effect at one instant. A model whose binding
// history does not cover the instant is unresolved: its cost stays unknown
// instead of being priced with the model's current ledger.
func (s priceSnapshot) ledgerAt(modelID string, at time.Time) (priceProfile, bool) {
	bindings, ok := s.Bindings[modelID]
	if !ok {
		return priceProfile{}, false
	}
	for _, b := range bindings {
		if !b.EffectiveAt.After(at) && (b.ReleasedAt == nil || b.ReleasedAt.After(at)) {
			ledger, ok := s.Ledgers[b.LedgerID]
			if !ok {
				return priceProfile{}, false
			}
			return ledger, true
		}
	}
	return priceProfile{}, false
}

// priceProfile mirrors the ingestion price query. Overrides is keyed by
// upstream UUID; the global row carries no upstream override.
type priceProfile struct {
	Input, Cached, CacheWrite, AudioIn, AudioOut, Reasoning, Output *string
	ImageIn, CachedImageIn, ImageOut                                *string
	RevisionID                                                      *string
	Tiers                                                           []cost.Tier
	Overrides                                                       map[string]priceProfile
	Segments                                                        []priceSegment
}

// priceSegment is one effective interval returned by the ingestion price
// query. The legacy current fields remain for rows that predate timelines.
type priceSegment struct {
	ValidFrom     time.Time   `json:"ValidFrom"`
	ValidTo       *time.Time  `json:"ValidTo"`
	Input         *string     `json:"Input"`
	Cached        *string     `json:"Cached"`
	CacheWrite    *string     `json:"CacheWrite"`
	AudioIn       *string     `json:"AudioIn"`
	AudioOut      *string     `json:"AudioOut"`
	Reasoning     *string     `json:"Reasoning"`
	Output        *string     `json:"Output"`
	ImageIn       *string     `json:"ImageIn"`
	CachedImageIn *string     `json:"CachedImageIn"`
	ImageOut      *string     `json:"ImageOut"`
	Tiers         []cost.Tier `json:"Tiers"`
	RevisionID    *string     `json:"RevisionID"`
}

func (s priceSegment) Prices() cost.Prices {
	return cost.Prices{
		Input: s.Input, Cached: s.Cached, CacheWrite: s.CacheWrite,
		AudioIn: s.AudioIn, AudioOut: s.AudioOut, Reasoning: s.Reasoning, Output: s.Output,
		ImageIn: s.ImageIn, CachedImageIn: s.CachedImageIn, ImageOut: s.ImageOut,
	}
}

func (p priceProfile) segmentAt(at time.Time) (priceProfile, bool) {
	if len(p.Segments) == 0 {
		if p.Segments == nil {
			// No segment key at all is the legacy current-price shape used by
			// pre-timeline fixtures and stored corrections.
			return p, true
		}
		// An explicit empty array is an unpriced gap, not a free price.
		return priceProfile{}, false
	}
	for _, seg := range p.Segments {
		if !seg.ValidFrom.After(at) && (seg.ValidTo == nil || seg.ValidTo.After(at)) {
			return priceProfile{
				Input: seg.Input, Cached: seg.Cached, CacheWrite: seg.CacheWrite,
				AudioIn: seg.AudioIn, AudioOut: seg.AudioOut, Reasoning: seg.Reasoning,
				Output: seg.Output, ImageIn: seg.ImageIn, CachedImageIn: seg.CachedImageIn,
				ImageOut: seg.ImageOut, RevisionID: seg.RevisionID, Tiers: seg.Tiers,
			}, true
		}
	}
	return priceProfile{}, false
}

// effectiveAt applies the upstream override only when that override has a
// segment covering the event time; otherwise the global timeline is used. A
// global gap returns false so the event stays a fact with unknown cost.
func (p priceProfile) effectiveAt(at time.Time, upstreamID *string) (priceProfile, bool) {
	if upstreamID != nil {
		// An empty override is a tombstone left by deleting a future-only
		// override. It must not mask the global timeline.
		if override, ok := p.Overrides[*upstreamID]; ok && len(override.Segments) > 0 {
			if effective, covered := override.segmentAt(at); covered {
				return effective, true
			}
		}
	}
	return p.segmentAt(at)
}

func (p priceProfile) Prices() cost.Prices {
	return cost.Prices{
		Input: p.Input, Cached: p.Cached, CacheWrite: p.CacheWrite,
		AudioIn: p.AudioIn, AudioOut: p.AudioOut, Reasoning: p.Reasoning, Output: p.Output,
		ImageIn: p.ImageIn, CachedImageIn: p.CachedImageIn, ImageOut: p.ImageOut,
	}
}

type UsageTx interface {
	QueryRow(context.Context, string, ...any) pgx.Row
	Query(context.Context, string, ...any) (pgx.Rows, error)
	Commit(context.Context) error
	Rollback(context.Context) error
}

type UsagePool interface {
	Begin(context.Context) (pgx.Tx, error)
}

type UsageInserter struct {
	Pool           UsagePool
	PriceQuery     string
	ReferenceQuery string
	InsertQuery    string
}

func NewUsageInserter(pool UsagePool) *UsageInserter {
	return &UsageInserter{Pool: pool, PriceQuery: usagePriceQuery, ReferenceQuery: usageReferenceQuery, InsertQuery: usageInsert}
}

func (u *UsageInserter) IngestUsage(ctx context.Context, batch usage.Batch) (usage.Result, error) {
	return ingestUsage(ctx, u.Pool, batch, u.PriceQuery, u.ReferenceQuery, u.InsertQuery)
}

const usageInsert = `
insert into usage_events (
 event_id, request_id, occurred_at, core_version, core_instance, downstream_key_id, upstream_id,
 endpoint, requested_model, resolved_model, upstream_model, stream, http_status, status_rewritten_from, rewritten_code, reasoning_effort, outcome,
 error_class, error_code, error_message, upstream_error_code, upstream_error_type, upstream_error_message,
 attempt_count, text_input_tokens, text_output_tokens, input_tokens, cached_input_tokens,
 cache_write_tokens, audio_input_tokens, audio_output_tokens, output_tokens,
 image_input_tokens, cached_image_input_tokens, image_output_tokens,
 reasoning_tokens, total_tokens, cost_usd, price_revision_id, price_resolution_state, ttft_ms, attempt_ttfb_ms, duration_ms, attempt_duration_ms,
 request_bytes, response_bytes, egress_mode, egress_proxy_id,
 affinity_epoch, affinity_generation, affinity_source, affinity_upstream_id,
 prompt_cache_key, conversion, request_count, success_count, failure_count,
 request_bytes_downstream, request_bytes_decoded, request_bytes_upstream,
 request_content_encoding_downstream, request_content_encoding_upstream,
 request_compression_algorithm, request_compression_mode, request_compression_level, request_body_rewritten,
 response_bytes_upstream, response_bytes_decoded, response_bytes_downstream,
 response_content_encoding_upstream, response_content_encoding_downstream, response_compression_mode
)
select e.event_id, e.request_id, e.occurred_at, e.core_version, e.core_instance,
 e.downstream_key_id, e.upstream_id, e.endpoint, e.requested_model, e.resolved_model,
 e.upstream_model, e.stream, e.http_status, e.status_rewritten_from, e.rewritten_code, e.reasoning_effort, e.outcome,
 e.error_class, e.error_code, e.error_message, e.upstream_error_code, e.upstream_error_type, e.upstream_error_message, e.attempt_count,
 e.text_input_tokens, e.text_output_tokens, e.input_tokens, e.cached_input_tokens,
 e.cache_write_tokens, e.audio_input_tokens, e.audio_output_tokens, e.output_tokens,
 e.image_input_tokens, e.cached_image_input_tokens, e.image_output_tokens,
 e.reasoning_tokens, e.total_tokens, e.cost_usd, e.price_revision_id, e.price_resolution_state,
 e.ttft_ms, e.attempt_ttfb_ms, e.duration_ms, e.attempt_duration_ms,
 e.request_bytes, e.response_bytes, e.egress_mode, e.egress_proxy_id,
 e.affinity_epoch, e.affinity_generation, e.affinity_source, e.affinity_upstream_id,
 e.prompt_cache_key,
 e.conversion,
 -- The gateway always reports one request per event and never sends these
 -- counters, so a missing key must fall back to the per-call shape instead of
 -- overriding the column defaults with NULL through jsonb_to_recordset.
 coalesce(e.request_count, 1),
 coalesce(e.success_count, case when e.outcome = 'success' then 1 else 0 end),
 coalesce(e.failure_count, case when e.outcome = 'success' then 0 else 1 end),
 e.request_bytes_downstream, e.request_bytes_decoded, e.request_bytes_upstream,
 e.request_content_encoding_downstream, e.request_content_encoding_upstream,
 e.request_compression_algorithm, e.request_compression_mode, e.request_compression_level, e.request_body_rewritten,
 e.response_bytes_upstream, e.response_bytes_decoded, e.response_bytes_downstream,
 e.response_content_encoding_upstream, e.response_content_encoding_downstream, e.response_compression_mode
 from jsonb_to_recordset($1::jsonb) as e (
 event_id uuid, request_id text, occurred_at timestamptz, core_version text, core_instance text,
 downstream_key_id uuid, upstream_id uuid, endpoint text, requested_model text, resolved_model text, upstream_model text,
 stream boolean, http_status int, status_rewritten_from int, rewritten_code text, reasoning_effort text, outcome text, error_class text,
 error_code text, error_message text, upstream_error_code text, upstream_error_type text, upstream_error_message text,
 attempt_count int, text_input_tokens bigint, text_output_tokens bigint,
 input_tokens bigint, cached_input_tokens bigint,
 cache_write_tokens bigint, audio_input_tokens bigint, audio_output_tokens bigint,
 image_input_tokens bigint, cached_image_input_tokens bigint, image_output_tokens bigint,
 output_tokens bigint, reasoning_tokens bigint, total_tokens bigint, cost_usd numeric(14,6), price_revision_id uuid, price_resolution_state text,
 ttft_ms int, attempt_ttfb_ms int, duration_ms int, attempt_duration_ms int, request_bytes bigint,
 response_bytes bigint, egress_mode text, egress_proxy_id uuid,
 affinity_epoch bigint, affinity_generation bigint, affinity_source text, affinity_upstream_id uuid,
 prompt_cache_key text,
 conversion text,
 request_count bigint, success_count bigint, failure_count bigint,
 request_bytes_downstream bigint, request_bytes_decoded bigint, request_bytes_upstream bigint,
 request_content_encoding_downstream text, request_content_encoding_upstream text,
 request_compression_algorithm text, request_compression_mode text, request_compression_level text, request_body_rewritten boolean,
 response_bytes_upstream bigint, response_bytes_decoded bigint, response_bytes_downstream bigint,
 response_content_encoding_upstream text, response_content_encoding_downstream text, response_compression_mode text
)
order by e.event_id
on conflict (event_id) do nothing
returning event_id::text`

const usagePriceQuery = `select jsonb_build_object(
  'Bindings',coalesce((
    select jsonb_object_agg(bm.model_id, bm.intervals)
    from (
      select model_id, jsonb_agg(jsonb_build_object(
        'LedgerID',ledger_id::text,'EffectiveAt',effective_at,'ReleasedAt',released_at)
        order by effective_at) as intervals
      from model_price_ledger_bindings
      where model_id=any($1::text[])
        and model_id not in (select model_id from models where archived_at is not null)
      group by model_id
    ) bm),'{}'::jsonb),
  'Ledgers',coalesce((
    select jsonb_object_agg(l.id::text, jsonb_build_object(
      'Segments',coalesce((
        select jsonb_agg(jsonb_build_object(
        'ValidFrom',s.valid_from,'ValidTo',s.valid_to,
        'Input',sr.input_usd_per_mtok::text,'Cached',sr.cached_input_usd_per_mtok::text,
        'CacheWrite',sr.cache_write_usd_per_mtok::text,'AudioIn',sr.audio_input_usd_per_mtok::text,
        'AudioOut',sr.audio_output_usd_per_mtok::text,'Reasoning',sr.reasoning_usd_per_mtok::text,
        'Output',sr.output_usd_per_mtok::text,'ImageIn',sr.image_input_usd_per_mtok::text,
        'CachedImageIn',sr.cached_image_input_usd_per_mtok::text,'ImageOut',sr.image_output_usd_per_mtok::text,
        'Tiers',coalesce((select jsonb_agg(jsonb_build_object(
          'threshold_tokens',(t->>'threshold_tokens')::bigint,
          'input_usd_per_mtok',t->>'input_usd_per_mtok',
          'cached_input_usd_per_mtok',t->>'cached_input_usd_per_mtok',
          'cache_write_usd_per_mtok',t->>'cache_write_usd_per_mtok',
          'audio_input_usd_per_mtok',t->>'audio_input_usd_per_mtok',
          'audio_output_usd_per_mtok',t->>'audio_output_usd_per_mtok',
          'reasoning_usd_per_mtok',t->>'reasoning_usd_per_mtok',
          'output_usd_per_mtok',t->>'output_usd_per_mtok',
          'image_input_usd_per_mtok',t->>'image_input_usd_per_mtok',
          'cached_image_input_usd_per_mtok',t->>'cached_image_input_usd_per_mtok',
          'image_output_usd_per_mtok',t->>'image_output_usd_per_mtok'))
          from jsonb_array_elements(sr.tiers) t),'[]'::jsonb),
        'RevisionID',sr.id::text) order by s.valid_from)
        from price_timelines t
        join price_timeline_segments s on s.timeline_id=t.id and s.version=t.current_version
        join price_revisions sr on sr.id=s.price_revision_id
        where t.ledger_id=l.id and t.upstream_id is null),'[]'::jsonb),
      'Overrides',coalesce((
        select jsonb_object_agg(x.upstream_id::text, jsonb_build_object('Segments',x.segments))
        from (
          select t.upstream_id,
            (select jsonb_agg(jsonb_build_object(
        'ValidFrom',s.valid_from,'ValidTo',s.valid_to,
        'Input',sr.input_usd_per_mtok::text,'Cached',sr.cached_input_usd_per_mtok::text,
        'CacheWrite',sr.cache_write_usd_per_mtok::text,'AudioIn',sr.audio_input_usd_per_mtok::text,
        'AudioOut',sr.audio_output_usd_per_mtok::text,'Reasoning',sr.reasoning_usd_per_mtok::text,
        'Output',sr.output_usd_per_mtok::text,'ImageIn',sr.image_input_usd_per_mtok::text,
        'CachedImageIn',sr.cached_image_input_usd_per_mtok::text,'ImageOut',sr.image_output_usd_per_mtok::text,
        'Tiers',coalesce((select jsonb_agg(jsonb_build_object(
          'threshold_tokens',(t->>'threshold_tokens')::bigint,
          'input_usd_per_mtok',t->>'input_usd_per_mtok',
          'cached_input_usd_per_mtok',t->>'cached_input_usd_per_mtok',
          'cache_write_usd_per_mtok',t->>'cache_write_usd_per_mtok',
          'audio_input_usd_per_mtok',t->>'audio_input_usd_per_mtok',
          'audio_output_usd_per_mtok',t->>'audio_output_usd_per_mtok',
          'reasoning_usd_per_mtok',t->>'reasoning_usd_per_mtok',
          'output_usd_per_mtok',t->>'output_usd_per_mtok',
          'image_input_usd_per_mtok',t->>'image_input_usd_per_mtok',
          'cached_image_input_usd_per_mtok',t->>'cached_image_input_usd_per_mtok',
          'image_output_usd_per_mtok',t->>'image_output_usd_per_mtok'))
          from jsonb_array_elements(sr.tiers) t),'[]'::jsonb),
        'RevisionID',sr.id::text) order by s.valid_from)
            from price_timeline_segments s
            join price_revisions sr on sr.id=s.price_revision_id
            where s.timeline_id=t.id and s.version=t.current_version) as segments
          from price_timelines t where t.ledger_id=l.id and t.upstream_id is not null
        ) x),'{}'::jsonb)))
    from price_ledgers l
    where l.id in (select b2.ledger_id from model_price_ledger_bindings b2
      where b2.model_id=any($1::text[])
        and b2.model_id not in (select model_id from models where archived_at is not null))),'{}'::jsonb))`

const usageReferenceQuery = `select
 array(select event_id::text from usage_events where event_id=any($1::text[]::uuid[])),
 array(select id::text from downstream_api_keys where id=any($2::text[]::uuid[])),
 coalesce((select jsonb_object_agg(id::text,name) from upstreams where id=any($3::text[]::uuid[])), '{}'),
 array(select version from core_versions where version=any($4::text[]))`

const attemptsInsert = `
insert into request_attempts (
 terminal_event_id, request_id, request_occurred_at, attempt_index, occurred_at,
 upstream_id, upstream_model, egress_mode, egress_proxy_id, status,
 error_class, error_code, retry, is_terminal, ttfb_ms, duration_ms
)
select a.terminal_event_id, a.request_id, a.request_occurred_at, a.attempt_index, a.occurred_at,
 a.upstream_id, a.upstream_model, a.egress_mode, a.egress_proxy_id, a.status,
 a.error_class, a.error_code, a.retry, a.is_terminal, a.ttfb_ms, a.duration_ms
from jsonb_to_recordset($1::jsonb) as a (
 terminal_event_id uuid, request_id text, request_occurred_at timestamptz, attempt_index int, occurred_at timestamptz,
 upstream_id uuid, upstream_model text, egress_mode text, egress_proxy_id uuid, status int,
 error_class text, error_code text, retry boolean, is_terminal boolean, ttfb_ms int, duration_ms int
)
on conflict (terminal_event_id, attempt_index) do nothing`

// IngestUsage returns observations only for rows inserted by a committed transaction.
func (s *Store) IngestUsage(ctx context.Context, batch usage.Batch) (usage.Result, error) {
	return ingestUsage(ctx, s.Pool, batch, usagePriceQuery, usageReferenceQuery, usageInsert)
}

func ingestUsage(ctx context.Context, pool UsagePool, batch usage.Batch, priceQuery, referenceQuery, insertQuery string) (usage.Result, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return usage.Result{}, err
	}
	defer tx.Rollback(ctx)

	var registered bool
	if err := tx.QueryRow(ctx, "select exists(select 1 from core_instances where id=$1)", batch.Instance).Scan(&registered); err != nil {
		return usage.Result{}, err
	}
	if !registered {
		return usage.Result{}, usage.ErrUnknownInstance
	}

	eventIDs, keyIDs, upstreamIDs, models, versions := []string{}, []string{}, []string{}, []string{}, []string{}
	seenModels := map[string]bool{}
	addModel := func(v *string) {
		if v != nil && !seenModels[*v] {
			seenModels[*v] = true
			models = append(models, *v)
		}
	}
	for _, e := range batch.Events {
		eventIDs = append(eventIDs, e.EventID)
		if e.CoreVersion != nil {
			versions = append(versions, *e.CoreVersion)
		}
		if e.DownstreamKeyID != nil {
			keyIDs = append(keyIDs, *e.DownstreamKeyID)
		}
		if e.UpstreamID != nil {
			upstreamIDs = append(upstreamIDs, *e.UpstreamID)
		}
		addModel(e.RequestedModel)
		addModel(e.ResolvedModel)
	}
	// All lookups share a statement snapshot. Previously accepted events skip
	// reference validation so retries survive removal of old configurations.
	var existing, keys, knownVersions []string
	var upstreamJSON, pricingJSON []byte
	err = tx.QueryRow(ctx, referenceQuery, eventIDs, keyIDs, upstreamIDs, versions).Scan(&existing, &keys, &upstreamJSON, &knownVersions)
	if err != nil {
		return usage.Result{}, err
	}
	if err = tx.QueryRow(ctx, priceQuery, models).Scan(&pricingJSON); err != nil {
		return usage.Result{}, err
	}
	var upstreams map[string]string
	var snapshot priceSnapshot
	if err := json.Unmarshal(upstreamJSON, &upstreams); err != nil {
		return usage.Result{}, err
	}
	if err := json.Unmarshal(pricingJSON, &snapshot); err != nil {
		return usage.Result{}, err
	}

	rows := make([]pricedUsage, 0, len(batch.Events))
	observations := make(map[string]usage.AcceptedEvent, len(batch.Events))
	inconsistent := make(map[string]bool)
	for i, e := range batch.Events {
		if slices.Contains(existing, e.EventID) {
			continue
		}
		if e.DownstreamKeyID != nil && !slices.Contains(keys, *e.DownstreamKeyID) {
			return usage.Result{}, usage.EventProblem(i, "downstream_key_id", "downstream key is not registered")
		}
		obs := usage.AcceptedEvent{ModelLabel: "unknown", UpstreamLabel: "unknown", VersionLabel: "unknown"}
		if e.UpstreamID != nil {
			name, ok := upstreams[*e.UpstreamID]
			if !ok {
				return usage.Result{}, usage.EventProblem(i, "upstream_id", "upstream is not registered")
			}
			obs.UpstreamLabel = name
		}
		if e.CoreVersion != nil && slices.Contains(knownVersions, *e.CoreVersion) {
			obs.VersionLabel = *e.CoreVersion
		}
		// A non-null resolved model is the billing identity even when it no
		// longer exists in the current configuration. Only a missing resolved
		// model falls back to the requested alias.
		modelID := e.RequestedModel
		if e.ResolvedModel != nil {
			modelID = e.ResolvedModel
		}
		var revisionID *string
		resolutionState := "resolved"
		if modelID != nil {
			obs.ModelLabel = *modelID
			if ledger, resolved := snapshot.ledgerAt(*modelID, e.OccurredAt); resolved {
				if effective, covered := ledger.effectiveAt(e.OccurredAt, e.UpstreamID); covered {
					u := cost.Usage{
						TextInput: e.TextInputTokens, TextOutput: e.TextOutputTokens,
						Input: e.InputTokens, Cached: e.CachedInputTokens, CacheWrite: e.CacheWriteTokens,
						AudioIn: e.AudioInputTokens, AudioOut: e.AudioOutputTokens,
						Reasoning: e.ReasoningTokens, Output: e.OutputTokens,
						ImageIn: e.ImageInputTokens, CachedImageIn: e.CachedImageInputTokens, ImageOut: e.ImageOutputTokens,
					}
					priced, ok := cost.Calculate(effective.Prices(), effective.Tiers, u)
					if !ok && u.TextInput != nil && u.TextOutput != nil {
						// Both text dimensions are reported, so the only remaining
						// failure is an unrepresentable cost; the row cannot be stored.
						return usage.Result{}, usage.EventProblem(i, "input_tokens", "calculated cost exceeds storage range")
					}
					// A missing text dimension instead leaves the cost empty: the usage
					// row is still a fact, only its price is unknown.
					obs.Cost = priced
					revisionID = effective.RevisionID
				} else {
					resolutionState = "unpriced_gap"
					slog.WarnContext(ctx, "usage event falls in a price timeline gap", "event_id", e.EventID, "model", *modelID, "occurred_at", e.OccurredAt)
				}
			} else {
				resolutionState = "ledger_unresolved"
				slog.WarnContext(ctx, "usage event has no ledger binding for its instant", "event_id", e.EventID, "model", *modelID, "occurred_at", e.OccurredAt)
			}
		}
		inconsistent[e.EventID] = e.NormalizeTotal()
		// Decode already fills these from the deprecated aliases; doing it again
		// here keeps direct store callers (imports, tests) from persisting an
		// alias without its downstream column.
		if e.RequestBytesDownstream == nil {
			e.RequestBytesDownstream = e.RequestBytes
		} else if e.RequestBytes == nil {
			e.RequestBytes = e.RequestBytesDownstream
		}
		if e.ResponseBytesDownstream == nil {
			e.ResponseBytesDownstream = e.ResponseBytes
		} else if e.ResponseBytes == nil {
			e.ResponseBytes = e.ResponseBytesDownstream
		}
		obs.Event = e
		observations[e.EventID] = obs
		rows = append(rows, pricedUsage{Event: e, Cost: obs.Cost, PriceRevisionID: revisionID, PriceResolutionState: resolutionState})
	}

	result := usage.Result{Duplicates: len(batch.Events)}
	if len(rows) != 0 {
		data, err := json.Marshal(rows)
		if err != nil {
			return usage.Result{}, err
		}
		returned, err := tx.Query(ctx, insertQuery, data)
		if err != nil {
			return usage.Result{}, err
		}
		ids, err := pgx.CollectRows(returned, pgx.RowTo[string])
		if err != nil {
			return usage.Result{}, err
		}
		for _, id := range ids {
			result.Inserted = append(result.Inserted, observations[id])
		}
		result.Duplicates -= len(ids)
	}
	attemptRows := buildAttemptRows(result.Inserted)
	if len(attemptRows) > 0 {
		data, err := json.Marshal(attemptRows)
		if err != nil {
			return usage.Result{}, err
		}
		if _, err := tx.Exec(ctx, attemptsInsert, data); err != nil {
			return usage.Result{}, err
		}
	}
	if err := insertRouteRows(ctx, tx, result.Inserted); err != nil {
		return usage.Result{}, err
	}
	if err := upsertConversationsTx(ctx, tx, result.Inserted); err != nil {
		return usage.Result{}, err
	}
	if err := insertRejections(ctx, tx, batch.Instance, batch.Rejections); err != nil {
		return usage.Result{}, err
	}
	if err := markRollupDirty(ctx, tx, result.Inserted); err != nil {
		return usage.Result{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return usage.Result{}, err
	}
	for _, obs := range result.Inserted {
		if inconsistent[obs.EventID] {
			slog.WarnContext(ctx, "usage total differs from input plus output", "event_id", obs.EventID)
		}
	}
	return result, nil
}

// buildAttemptRows keeps the per-attempt fan-out out of ingestUsage so the
// transaction function stays within the cognitive-complexity budget.
func buildAttemptRows(inserted []usage.AcceptedEvent) []attemptRow {
	rows := make([]attemptRow, 0, len(inserted))
	for _, obs := range inserted {
		for _, a := range obs.Event.Attempts {
			if a.UpstreamID == nil || a.StartedAt == nil {
				continue
			}
			rows = append(rows, attemptRow{
				TerminalEventID:   obs.Event.EventID,
				RequestID:         obs.Event.RequestID,
				RequestOccurredAt: obs.Event.OccurredAt,
				AttemptIndex:      a.AttemptIndex,
				OccurredAt:        *a.StartedAt,
				UpstreamID:        *a.UpstreamID,
				UpstreamModel:     a.UpstreamModel,
				EgressMode:        a.EgressMode,
				EgressProxyID:     a.EgressProxyID,
				Status:            a.HTTPStatus,
				ErrorClass:        a.ErrorClass,
				ErrorCode:         a.ErrorCode,
				Retry:             a.Retry,
				IsTerminal:        a.Terminal,
				TTFB:              a.TTFB,
				Duration:          a.Duration,
			})
		}
	}
	return rows
}

func markRollupDirty(ctx context.Context, tx pgx.Tx, events []usage.AcceptedEvent) error {
	if len(events) == 0 {
		return nil
	}
	times := make([]time.Time, 0, len(events))
	for _, obs := range events {
		times = append(times, obs.Event.OccurredAt)
	}
	hours := rollupHoursOf(times)
	return markRollupHoursDirty(ctx, tx, hours)
}

// markRollupHoursDirty marks finished hours whose gateway facts changed. Every
// path that rewrites a historical row must call it, not just ingestion: pricing
// recalc and attribution correction touch hours far outside the trailing
// refresh window, and once those rows are pruned the bucket is the only source,
// so a missed mark freezes the old totals permanently.
func markRollupHoursDirty(ctx context.Context, tx pgx.Tx, hours []time.Time) error {
	if len(hours) == 0 {
		return nil
	}
	// The in-progress hour is skipped: it cannot be aggregated until it ends,
	// and the next pass refreshes the trailing window anyway. Marking it would
	// rewrite one hot row on every ingest transaction for no benefit.
	_, err := tx.Exec(ctx, `insert into usage_rollup_dirty_hours (bucket_start, marked_at)
select distinct h, now() from unnest($1::timestamptz[]) as h
where h < date_trunc('hour', now() at time zone 'UTC') at time zone 'UTC'
on conflict (bucket_start) do update set marked_at = now()`, hours)
	return err
}

// rollupHoursOf collects the finished hours covered by the given timestamps.
func rollupHoursOf(times []time.Time) []time.Time {
	seen := make(map[time.Time]struct{}, len(times))
	hours := make([]time.Time, 0, len(times))
	for _, at := range times {
		hour := at.UTC().Truncate(time.Hour)
		if _, ok := seen[hour]; ok {
			continue
		}
		seen[hour] = struct{}{}
		hours = append(hours, hour)
	}
	return hours
}
