package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

// RouteTraceFilter selects recorded routing facts. A conversation filter uses
// DownstreamKeyID and PromptCacheKey together; an upstream filter uses
// UpstreamID and Scope.
type RouteTraceFilter struct {
	DownstreamKeyID string
	PromptCacheKey  string
	UpstreamID      string
	Scope           string
	Limit           int
	Before          *time.Time
	BeforeEventID   string
}

// RouteTraceAttempt is one recorded upstream send.
type RouteTraceAttempt struct {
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

// RouteTraceRequest groups the attempts of one terminal usage event.
type RouteTraceRequest struct {
	RequestID          string              `json:"request_id"`
	EventID            string              `json:"event_id"`
	OccurredAt         time.Time           `json:"occurred_at"`
	RequestedModel     *string             `json:"requested_model"`
	ResolvedModel      *string             `json:"resolved_model"`
	Outcome            string              `json:"outcome"`
	UpstreamID         *string             `json:"upstream_id"`
	UpstreamName       *string             `json:"upstream_name"`
	TraceSource        string              `json:"trace_source"`
	Attempts           []RouteTraceAttempt `json:"attempts"`
	RouteTrace         *RouteTraceSnapshot `json:"route_trace"`
	AttemptsHere       int                 `json:"attempts_here,omitempty"`
	AttemptsTotal      int                 `json:"attempts_total,omitempty"`
	Relation           *string             `json:"relation,omitempty"`
	TerminalUpstreamID *string             `json:"terminal_upstream_id,omitempty"`
}

type RouteTraceSnapshot struct {
	RequestedModel string                `json:"requested_model"`
	ResolvedModel  string                `json:"resolved_model"`
	Resolution     json.RawMessage       `json:"resolution"`
	Affinity       json.RawMessage       `json:"affinity"`
	Candidates     []RouteTraceCandidate `json:"candidates"`
	Excluded       []RouteTraceExcluded  `json:"excluded"`
	Truncated      bool                  `json:"truncated"`
}

type RouteTraceCandidate struct {
	UpstreamID    string  `json:"upstream_id"`
	UpstreamModel string  `json:"upstream_model"`
	Tier          string  `json:"tier,omitempty"`
	Order         int     `json:"order,omitempty"`
	State         string  `json:"state"`
	Selected      bool    `json:"selected"`
	Reason        *string `json:"reason"`
	ReasonCode    string  `json:"reason_code,omitempty"`
}

type RouteTraceExcluded struct {
	UpstreamID    string `json:"upstream_id"`
	UpstreamModel string `json:"upstream_model"`
	Reason        string `json:"reason"`
}

// RouteRejection is a request rejected before any upstream attempt.
type RouteRejection struct {
	ID              string    `json:"id"`
	OccurredAt      time.Time `json:"occurred_at"`
	CoreInstance    string    `json:"core_instance"`
	RequestID       string    `json:"request_id"`
	DownstreamKeyID *string   `json:"downstream_key_id"`
	RequestedModel  *string   `json:"requested_model"`
	Endpoint        *string   `json:"endpoint"`
	Reason          string    `json:"reason"`
	Detail          *string   `json:"detail"`
	HTTPStatus      int       `json:"http_status"`
	Count           int       `json:"count"`
	Sampled         bool      `json:"sampled"`
}

// RecordedRoute is the snapshot the live routing topic reuses when the usage
// event has already been ingested with its decision facts.
type RecordedRoute struct {
	EventID         string
	RequestID       string
	Candidates      []RecordedCandidate
	FirstRetryError *string
}

type RecordedCandidate struct {
	UpstreamID    string  `json:"upstream_id"`
	UpstreamModel string  `json:"upstream_model"`
	Tier          string  `json:"tier,omitempty"`
	Order         int     `json:"order,omitempty"`
	State         string  `json:"state"`
	Selected      bool    `json:"selected"`
	Reason        *string `json:"reason"`
	ReasonCode    string  `json:"reason_code,omitempty"`
}

// RecordedRoutes reads decision snapshots and first-retry errors for the live
// event batch. A nil Candidates slice means attempts exist but no snapshot was
// recorded; callers may recompute candidates while keeping the retry error.
func (s *Store) RecordedRoutes(ctx context.Context, eventIDs []string) (map[string]RecordedRoute, error) {
	out := map[string]RecordedRoute{}
	if len(eventIDs) == 0 {
		return out, nil
	}
	ids := make([]uuid.UUID, 0, len(eventIDs))
	for _, id := range eventIDs {
		parsed, err := uuid.Parse(id)
		if err != nil {
			continue
		}
		ids = append(ids, parsed)
	}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := s.Pool.Query(ctx, `with base as (
 select terminal_event_id,request_id from request_attempts where terminal_event_id=any($1::uuid[])
 union
 select terminal_event_id,request_id from request_routes where terminal_event_id=any($1::uuid[])
)
select b.terminal_event_id,b.request_id,r.candidates,
 (select ra.error_class from request_attempts ra
  where ra.terminal_event_id=b.terminal_event_id and ra.retry
  order by ra.attempt_index limit 1)
	from base b
	left join request_routes r on r.terminal_event_id=b.terminal_event_id`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var eventID, requestID string
		var raw []byte
		var retry *string
		if err := rows.Scan(&eventID, &requestID, &raw, &retry); err != nil {
			return nil, err
		}
		var candidates []RecordedCandidate
		if len(raw) > 0 {
			if err := json.Unmarshal(raw, &candidates); err != nil {
				return nil, err
			}
		}
		out[eventID] = RecordedRoute{EventID: eventID, RequestID: requestID, Candidates: candidates, FirstRetryError: retry}
	}
	return out, rows.Err()
}

// RejectionFilter bounds the pre-forward rejection listing.
type RejectionFilter struct {
	From   time.Time
	To     time.Time
	Reason string
	Limit  int
}

// RouteRejectionRetention is the configured raw retention window for route
// rejections. The HTTP reader uses the same bound as the prune pass so an
// `all` query cannot silently stop at a hard-coded seven days.
func (s *Store) RouteRejectionRetention() time.Duration {
	days := s.RouteRejectionRetentionDays
	if days < 1 || days > 3650 {
		days = 7
	}
	return time.Duration(days) * 24 * time.Hour
}

// RouteTraces returns recorded attempts grouped by terminal request. Only
// requests with at least one recorded attempt appear; missing traces stay a
// separate state instead of being invented from current configuration.
func (s *Store) RouteTraces(ctx context.Context, f RouteTraceFilter) ([]RouteTraceRequest, error) {
	scope := f.Scope
	if scope == "" {
		scope = "terminal"
	}
	var downstream, upstream any
	if f.DownstreamKeyID != "" {
		downstream = f.DownstreamKeyID
	}
	if f.UpstreamID != "" {
		upstream = f.UpstreamID
	}
	var prompt any
	if f.PromptCacheKey != "" {
		prompt = f.PromptCacheKey
	}
	var before any
	if f.Before != nil {
		before = *f.Before
	}
	var beforeEvent any
	if f.BeforeEventID != "" {
		beforeEvent = f.BeforeEventID
	}
	limit := f.Limit
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	rows, err := s.Pool.Query(ctx, `
with picked as (
  select e.event_id,e.request_id,e.occurred_at,e.requested_model,e.resolved_model,e.outcome,e.upstream_id
  from usage_events e
  where ($1::uuid is null or e.downstream_key_id=$1::uuid)
    and ($2::text is null or e.prompt_cache_key=$2::text)
    and ($3::uuid is null or (
      ($4::text = 'terminal' and e.upstream_id=$3::uuid)
      or ($4::text = 'touched' and exists (
        select 1 from request_attempts x where x.terminal_event_id=e.event_id and x.upstream_id=$3::uuid
      ))
    ))
		and exists (select 1 from request_attempts a where a.terminal_event_id=e.event_id)
    and ($5::timestamptz is null or (e.occurred_at,e.event_id) < ($5::timestamptz,$6::uuid))
  order by e.occurred_at desc,e.event_id desc
  limit $7
)
select p.request_id,p.event_id,p.occurred_at,
  coalesce(p.requested_model,rt.resolution->>'requested_model'),
  coalesce(p.resolved_model,rt.resolution->>'resolved_model'),
  p.outcome,p.upstream_id,u.name,
  rt.candidates,rt.excluded,rt.resolution,rt.affinity,rt.truncated,
  a.attempt_index,a.upstream_id,au.name,a.upstream_model,a.egress_mode,a.egress_proxy_id,a.status,
  a.error_class,a.error_code,a.retry,a.is_terminal,a.ttfb_ms,a.duration_ms,a.occurred_at
from picked p
join request_attempts a on a.terminal_event_id=p.event_id
left join upstreams u on u.id=p.upstream_id
left join request_routes rt on rt.terminal_event_id=p.event_id
left join upstreams au on au.id=a.upstream_id
order by p.occurred_at desc,p.event_id desc,a.attempt_index`, downstream, prompt, upstream, scope, before, beforeEvent, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]RouteTraceRequest, 0, limit)
	index := map[string]int{}
	for rows.Next() {
		var requestID string
		var eventID string
		var occurredAt time.Time
		var requestedModel, resolvedModel, upstreamID, upstreamName *string
		var outcome string
		var candidates, excluded, resolution, affinity []byte
		var truncated *bool
		var a RouteTraceAttempt
		if err := rows.Scan(&requestID, &eventID, &occurredAt, &requestedModel, &resolvedModel, &outcome, &upstreamID, &upstreamName,
			&candidates, &excluded, &resolution, &affinity, &truncated,
			&a.AttemptIndex, &a.UpstreamID, &a.UpstreamName, &a.UpstreamModel, &a.EgressMode, &a.EgressProxyID,
			&a.Status, &a.ErrorClass, &a.ErrorCode, &a.Retry, &a.Terminal, &a.TTFB, &a.Duration, &a.StartedAt); err != nil {
			return nil, err
		}
		at, ok := index[eventID]
		if !ok {
			var trace *RouteTraceSnapshot
			if len(candidates) > 0 {
				candidateRows := []RouteTraceCandidate{}
				excludedRows := []RouteTraceExcluded{}
				if err := json.Unmarshal(candidates, &candidateRows); err != nil {
					return nil, err
				}
				if len(excluded) > 0 {
					if err := json.Unmarshal(excluded, &excludedRows); err != nil {
						return nil, err
					}
				}
				requested := ""
				if requestedModel != nil {
					requested = *requestedModel
				}
				resolved := ""
				if resolvedModel != nil {
					resolved = *resolvedModel
				}
				trace = &RouteTraceSnapshot{
					RequestedModel: requested, ResolvedModel: resolved,
					Resolution: resolution, Affinity: affinity,
					Candidates: candidateRows, Excluded: excludedRows,
					Truncated: truncated != nil && *truncated,
				}
			}
			traceSource := "missing"
			if trace != nil {
				traceSource = "recorded"
			}
			out = append(out, RouteTraceRequest{
				RequestID: requestID, EventID: eventID, OccurredAt: occurredAt.UTC(), RequestedModel: requestedModel,
				ResolvedModel: resolvedModel, Outcome: outcome, UpstreamID: upstreamID,
				UpstreamName: upstreamName, TraceSource: traceSource, Attempts: []RouteTraceAttempt{},
				RouteTrace: trace,
			})
			at = len(out) - 1
			index[eventID] = at
		}
		a.StartedAt = a.StartedAt.UTC()
		out[at].Attempts = append(out[at].Attempts, a)
	}
	if f.UpstreamID != "" {
		for i := range out {
			here := 0
			terminalID := ""
			for _, attempt := range out[i].Attempts {
				if attempt.UpstreamID == f.UpstreamID {
					here++
				}
				if attempt.Terminal {
					terminalID = attempt.UpstreamID
				}
			}
			out[i].AttemptsHere = here
			out[i].AttemptsTotal = len(out[i].Attempts)
			if terminalID != "" {
				out[i].TerminalUpstreamID = &terminalID
			}
			switch {
			case terminalID == f.UpstreamID && here == len(out[i].Attempts):
				relation := "terminal"
				out[i].Relation = &relation
			case terminalID == f.UpstreamID:
				relation := "failover_in"
				out[i].Relation = &relation
			case here > 0:
				relation := "failover_away"
				out[i].Relation = &relation
			}
		}
	}
	return out, rows.Err()
}

// RouteRejections lists pre-forward rejections newest first.
func (s *Store) RouteRejections(ctx context.Context, f RejectionFilter) ([]RouteRejection, error) {
	limit := f.Limit
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	var reason any
	if f.Reason != "" {
		reason = f.Reason
	}
	rows, err := s.Pool.Query(ctx, `select id,occurred_at,core_instance,request_id,downstream_key_id,
 requested_model,endpoint,reason,detail,http_status,count,sampled
 from route_rejections
 where occurred_at >= $1 and occurred_at <= $2
   and ($3::text is null or reason=$3::text)
 order by occurred_at desc,id desc limit $4`, f.From, f.To, reason, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]RouteRejection, 0, limit)
	for rows.Next() {
		var r RouteRejection
		if err := rows.Scan(&r.ID, &r.OccurredAt, &r.CoreInstance, &r.RequestID, &r.DownstreamKeyID,
			&r.RequestedModel, &r.Endpoint, &r.Reason, &r.Detail, &r.HTTPStatus, &r.Count, &r.Sampled); err != nil {
			return nil, err
		}
		r.OccurredAt = r.OccurredAt.UTC()
		out = append(out, r)
	}
	return out, rows.Err()
}
