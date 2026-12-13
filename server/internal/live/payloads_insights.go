package live

import (
	"context"
	"sort"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

type ModelStat struct {
	Model             string   `json:"model"`
	Requests          int64    `json:"requests"`
	TPM               int64    `json:"tpm"`
	StreamingRequests int64    `json:"streaming_requests"`
	AvgResponseMS     *float64 `json:"avg_response_ms"`
	AvgTTFTMS         *float64 `json:"avg_ttft_ms"`
	WallClockMS       int64    `json:"wall_clock_ms"`
	CumulativeMS      int64    `json:"cumulative_ms"`
	Parallelism       *float64 `json:"parallelism"`
}

type ModelsPayload struct {
	Models []ModelStat `json:"models"`
}

// maxModels bounds the model table independently of the event-window limit.
const maxModels = 200

func (h *Hub) buildModels(ctx context.Context) (any, error) {
	now := h.now()
	events, err := h.q.LiveEvents(ctx, now.Add(-5*time.Minute), now, 5000)
	if err != nil {
		return nil, err
	}
	type sample struct {
		stat  ModelStat
		count int64
		dur   int64
		durN  int64
		ttft  int64
		ttftN int64
		spans [][2]int64
	}
	groups := map[string]*sample{}
	for _, e := range events {
		if e.Outcome != "success" || e.TotalTokens == nil || e.ResolvedModel == nil || *e.ResolvedModel == "" {
			continue
		}
		key := *e.ResolvedModel
		g := groups[key]
		if g == nil {
			g = &sample{stat: ModelStat{Model: key}}
			groups[key] = g
		}
		g.stat.Requests++
		g.count++
		if e.Stream != nil && *e.Stream {
			g.stat.StreamingRequests++
		}
		if e.OccurredAt.After(now.Add(-time.Minute)) {
			g.stat.TPM += *e.TotalTokens
		}
		if e.Duration != nil {
			g.dur += int64(*e.Duration)
			g.durN++
			g.stat.CumulativeMS += int64(*e.Duration)
			start := e.OccurredAt.Add(-time.Duration(*e.Duration) * time.Millisecond).UnixMilli()
			g.spans = append(g.spans, [2]int64{start, e.OccurredAt.UnixMilli()})
		}
		if e.TTFT != nil {
			g.ttft += int64(*e.TTFT)
			g.ttftN++
		}
	}
	out := ModelsPayload{Models: []ModelStat{}}
	for _, g := range groups {
		if g.durN > 0 {
			avg := float64(g.dur) / float64(g.durN)
			g.stat.AvgResponseMS = &avg
		}
		if g.ttftN > 0 {
			avg := float64(g.ttft) / float64(g.ttftN)
			g.stat.AvgTTFTMS = &avg
		}
		g.stat.WallClockMS = unionLength(g.spans)
		if g.stat.WallClockMS > 0 && g.stat.CumulativeMS > 0 {
			p := float64(g.stat.CumulativeMS) / float64(g.stat.WallClockMS)
			g.stat.Parallelism = &p
		}
		out.Models = append(out.Models, g.stat)
	}
	sort.Slice(out.Models, func(i, j int) bool {
		if out.Models[i].Requests == out.Models[j].Requests {
			return out.Models[i].Model < out.Models[j].Model
		}
		return out.Models[i].Requests > out.Models[j].Requests
	})
	if len(out.Models) > maxModels {
		out.Models = out.Models[:maxModels]
	}
	return out, nil
}

func unionLength(spans [][2]int64) int64 {
	if len(spans) == 0 {
		return 0
	}
	sort.Slice(spans, func(i, j int) bool { return spans[i][0] < spans[j][0] })
	total, start, end := int64(0), spans[0][0], spans[0][1]
	for _, s := range spans[1:] {
		if s[0] > end {
			total += end - start
			start, end = s[0], s[1]
			continue
		}
		if s[1] > end {
			end = s[1]
		}
	}
	return total + end - start
}

type ErrorReason struct {
	Reason string `json:"reason"`
	Count  int64  `json:"count"`
}

type ErrorsPayload struct {
	Scope                 string        `json:"scope"`
	TotalFailures         int64         `json:"total_failures"`
	ActionableFailureRate *float64      `json:"actionable_failure_rate"`
	AttemptCount          int64         `json:"attempt_count"`
	RewrittenCount        int64         `json:"rewritten_count"`
	Top                   []ErrorReason `json:"top"`
}

func (h *Hub) buildErrors(ctx context.Context, p ErrorsParams) (any, error) {
	now := h.now()
	events, err := h.q.LiveEvents(ctx, now.Add(-5*time.Minute), now, 5000)
	if err != nil {
		return nil, err
	}
	var total, service, failures, attempts, rewritten int64
	reasons := map[string]int64{}
	for _, e := range events {
		scope := failureScope(e)
		if scope == "" {
			continue
		}
		total++
		if scope == "service" {
			service++
		}
		if p.Scope != "all" && scope != p.Scope {
			continue
		}
		failures++
		attempts += int64(e.AttemptCount)
		if e.StatusRewrittenFrom != nil {
			rewritten++
		}
		reasons[errorReason(e)]++
	}
	out := ErrorsPayload{Scope: p.Scope, TotalFailures: failures, AttemptCount: attempts, RewrittenCount: rewritten, Top: []ErrorReason{}}
	if total > 0 {
		rate := float64(service) / float64(total)
		out.ActionableFailureRate = &rate
	}
	list := make([]ErrorReason, 0, len(reasons))
	for reason, count := range reasons {
		list = append(list, ErrorReason{Reason: reason, Count: count})
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].Count == list[j].Count {
			return list[i].Reason < list[j].Reason
		}
		return list[i].Count > list[j].Count
	})
	if len(list) > 8 {
		var other int64
		for _, v := range list[8:] {
			other += v.Count
		}
		list = list[:8]
		if other > 0 {
			list = append(list, ErrorReason{Reason: "other", Count: other})
		}
	}
	out.Top = list
	return out, nil
}

func failureScope(e store.LiveEvent) string {
	if e.Outcome == "success" {
		return ""
	}
	if e.Outcome == "client_disconnected" || e.ErrorClass != nil && *e.ErrorClass == "client_disconnected" {
		return "client"
	}
	if e.Outcome == "aborted" || e.ErrorClass != nil && *e.ErrorClass == "aborted" {
		return "abort"
	}
	// A failure before any upstream attempt is request-side, not an
	// actionable service failure.
	if e.AttemptCount == 0 {
		return "client"
	}
	return "service"
}

func errorReason(e store.LiveEvent) string {
	var reason string
	switch {
	case e.ErrorCode != nil && *e.ErrorCode != "":
		reason = *e.ErrorCode
	case e.ErrorClass != nil && *e.ErrorClass != "":
		reason = *e.ErrorClass
	default:
		reason = e.Outcome
	}
	if len(reason) > 64 {
		reason = reason[:64]
	}
	return reason
}

type RoutingDecision struct {
	At                  time.Time          `json:"at"`
	RequestID           string             `json:"request_id"`
	Model               *string            `json:"model"`
	UpstreamID          *string            `json:"upstream_id"`
	UpstreamName        *string            `json:"upstream_name"`
	UpstreamModel       *string            `json:"upstream_model"`
	Attempt             int                `json:"attempt"`
	RetryReason         *string            `json:"retry_reason"`
	StatusRewrittenFrom *int               `json:"status_rewritten_from"`
	EgressMode          *string            `json:"egress_mode"`
	AffinitySource      *string            `json:"affinity_source"`
	AffinityEpoch       *int64             `json:"affinity_epoch"`
	AffinityGeneration  *int64             `json:"affinity_generation"`
	AffinityUpstreamID  *string            `json:"affinity_upstream_id"`
	Result              string             `json:"result"`
	Candidates          []RoutingCandidate `json:"candidates"`
	TraceSource         string             `json:"trace_source"`
	CandidateCount      int                `json:"candidate_count"`
	FirstRetryError     *string            `json:"first_retry_error"`
}

type RoutingCandidate struct {
	UpstreamID    string  `json:"upstream_id"`
	UpstreamName  *string `json:"upstream_name"`
	UpstreamModel string  `json:"upstream_model"`
	Tier          string  `json:"tier,omitempty"`
	Order         int     `json:"order,omitempty"`
	State         string  `json:"state"`
	Selected      bool    `json:"selected"`
	Reason        *string `json:"reason"`
	ReasonCode    string  `json:"reason_code,omitempty"`
}

type RoutingLane struct {
	Model         string    `json:"model"`
	UpstreamID    string    `json:"upstream_id"`
	UpstreamName  *string   `json:"upstream_name"`
	UpstreamModel *string   `json:"upstream_model"`
	Decisions     int       `json:"decisions"`
	Successes     int       `json:"successes"`
	Failures      int       `json:"failures"`
	FirstAt       time.Time `json:"first_at"`
	LastAt        time.Time `json:"last_at"`
}

type RoutingPayload struct {
	Decisions []RoutingDecision `json:"decisions"`
	Lanes     []RoutingLane     `json:"lanes"`
}

func (h *Hub) buildRouting(ctx context.Context, p RoutingParams) (any, error) {
	now := h.now()
	duration := map[string]time.Duration{"15m": 15 * time.Minute, "1h": time.Hour, "6h": 6 * time.Hour, "24h": 24 * time.Hour}[p.Window]
	events, err := h.q.LiveEvents(ctx, now.Add(-duration), now, p.Limit)
	if err != nil {
		return nil, err
	}
	routeTraceEnabled, err := h.opts.RouteTraceEnabled(ctx)
	if err != nil {
		return nil, err
	}
	recorded := map[string]store.RecordedRoute{}
	candidates := map[string][]store.LiveCandidate{}
	recomputeOK := true
	if routeTraceEnabled {
		eventIDs := make([]string, 0, len(events))
		for _, e := range events {
			eventIDs = append(eventIDs, e.EventID)
		}
		recorded, err = h.q.RecordedRoutes(ctx, eventIDs)
		if err != nil {
			return nil, err
		}
		// Recompute candidates only for events without a recorded snapshot.
		// Recorded rows must stay available even when current-config
		// recomputation fails.
		models := make([]string, 0, 8)
		seen := map[string]bool{}
		for _, e := range events {
			rec, ok := recorded[e.EventID]
			if ok && rec.Candidates != nil {
				continue
			}
			if e.ResolvedModel != nil && !seen[*e.ResolvedModel] {
				seen[*e.ResolvedModel] = true
				models = append(models, *e.ResolvedModel)
			}
		}
		if len(models) > 0 {
			candidates, err = h.q.LiveRoutingCandidates(ctx, models)
			if err != nil {
				// Recorded snapshots remain valid even when current-config
				// recomputation fails; mark only the missing rows as missing.
				recomputeOK = false
				candidates = nil
			}
		}
	}
	upstreams, err := h.q.Upstreams(ctx)
	if err != nil {
		return nil, err
	}
	names := make(map[string]string, len(upstreams))
	for _, u := range upstreams {
		names[u.ID] = u.Name
	}
	nameOf := func(id *string) *string {
		if id == nil {
			return nil
		}
		if n, ok := names[*id]; ok && n != "" {
			return &n
		}
		return nil
	}
	out := RoutingPayload{Decisions: make([]RoutingDecision, 0, len(events)), Lanes: []RoutingLane{}}
	for _, e := range events {
		var reason *string
		if e.AttemptCount > 1 {
			reason = e.ErrorClass
		}
		var firstRetry *string
		candidatesFor := []RoutingCandidate{}
		traceSource := "missing"
		rec, hasRecorded := recorded[e.EventID]
		if hasRecorded {
			firstRetry = rec.FirstRetryError
			if rec.FirstRetryError != nil {
				reason = rec.FirstRetryError
			}
		}
		if !routeTraceEnabled {
			traceSource = "closed"
			firstRetry = nil
		} else if hasRecorded && rec.Candidates != nil {
			traceSource = "recorded"
			candidatesFor = make([]RoutingCandidate, 0, len(rec.Candidates))
			for _, c := range rec.Candidates {
				candidatesFor = append(candidatesFor, RoutingCandidate{
					UpstreamID: c.UpstreamID, UpstreamName: nameOf(&c.UpstreamID),
					UpstreamModel: c.UpstreamModel, Tier: c.Tier, Order: c.Order, State: c.State,
					Selected: c.Selected, Reason: c.Reason, ReasonCode: c.ReasonCode,
				})
			}
		} else if e.ResolvedModel != nil && recomputeOK {
			traceSource = "recomputed"
			for _, c := range candidates[*e.ResolvedModel] {
				state, detail := routingCandidateState(c)
				candidatesFor = append(candidatesFor, RoutingCandidate{
					UpstreamID: c.UpstreamID, UpstreamName: nameOf(&c.UpstreamID),
					UpstreamModel: c.UpstreamModelID, Order: len(candidatesFor) + 1, State: state,
					Selected: e.UpstreamID != nil && *e.UpstreamID == c.UpstreamID, Reason: detail,
				})
			}
		}
		out.Decisions = append(out.Decisions, RoutingDecision{
			At: e.OccurredAt, RequestID: e.RequestID, Model: e.ResolvedModel, UpstreamID: e.UpstreamID,
			UpstreamName:  nameOf(e.UpstreamID),
			UpstreamModel: e.UpstreamModel, Attempt: e.AttemptCount, RetryReason: reason,
			StatusRewrittenFrom: e.StatusRewrittenFrom, EgressMode: e.EgressMode, Result: e.Outcome,
			AffinitySource: e.AffinitySource, AffinityEpoch: e.AffinityEpoch,
			AffinityGeneration: e.AffinityGeneration, AffinityUpstreamID: e.AffinityUpstreamID,
			Candidates: candidatesFor, TraceSource: traceSource,
			CandidateCount: len(candidatesFor), FirstRetryError: firstRetry,
		})
	}
	out.Lanes = buildRoutingLanes(out.Decisions)
	return out, nil
}

func routingCandidateState(c store.LiveCandidate) (string, *string) {
	if !c.BindingEnabled {
		if !c.UpstreamEnabled && c.BindingTier == nil {
			return "disabled", new("upstream_disabled")
		}
		return "disabled", new("binding_disabled")
	}
	if c.ProxyID != nil && (!c.ProxyEnabled || !c.ProxyEffective || c.ProxyRuntime != "ready" && c.ProxyRuntime != "swapping") {
		return "proxy_unavailable", new("proxy_unavailable")
	}
	if !c.PolicyAllowed {
		return "disabled", new("policy_denied")
	}
	return "available", nil
}

func buildRoutingLanes(decisions []RoutingDecision) []RoutingLane {
	type laneKey struct{ model, upstream string }
	index := map[laneKey]int{}
	lanes := []RoutingLane{}
	for _, d := range decisions {
		if d.Model == nil || d.UpstreamID == nil {
			continue
		}
		key := laneKey{*d.Model, *d.UpstreamID}
		i, ok := index[key]
		if !ok {
			i = len(lanes)
			index[key] = i
			lanes = append(lanes, RoutingLane{Model: *d.Model, UpstreamID: *d.UpstreamID, UpstreamName: d.UpstreamName, UpstreamModel: d.UpstreamModel, FirstAt: d.At, LastAt: d.At})
		}
		lane := &lanes[i]
		lane.Decisions++
		if d.Result == "success" {
			lane.Successes++
		} else {
			lane.Failures++
		}
		if d.At.Before(lane.FirstAt) {
			lane.FirstAt = d.At
		}
		if d.At.After(lane.LastAt) {
			lane.LastAt = d.At
		}
		if lane.UpstreamModel == nil {
			lane.UpstreamModel = d.UpstreamModel
		}
	}
	sort.Slice(lanes, func(i, j int) bool {
		if lanes[i].Model == lanes[j].Model {
			return lanes[i].UpstreamID < lanes[j].UpstreamID
		}
		return lanes[i].Model < lanes[j].Model
	})
	return lanes
}
