package live

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"sort"
	"strings"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

type Window struct {
	From time.Time `json:"from"`
	To   time.Time `json:"to"`
}

type SummaryTotals struct {
	store.UsageTotals
	SuccessRate    float64  `json:"success_rate"`
	P50TTFT        *int     `json:"p50_ttft_ms"`
	P95TTFT        *int     `json:"p95_ttft_ms"`
	P50Latency     *int     `json:"p50_latency_ms"`
	P95Latency     *int     `json:"p95_latency_ms"`
	AvgTTFT        *float64 `json:"avg_ttft_ms"`
	AvgAttempts    *float64 `json:"avg_attempts"`
	TTFTSamples    int64    `json:"ttft_samples"`
	LatencySamples int64    `json:"latency_samples"`
}

type Rates struct {
	TPM         int64    `json:"tpm"`
	SpendPerMin *float64 `json:"spend_per_min"`
}

type ActiveCounts struct {
	Inflight              int `json:"inflight"`
	Queued                int `json:"queued"`
	ParallelConversations int `json:"parallel_conversations"`
}

type Comparisons struct {
	Requests          *float64 `json:"requests"`
	TotalTokens       *float64 `json:"total_tokens"`
	CostUSD           *float64 `json:"cost_usd"`
	P95TTFT           *float64 `json:"p95_ttft_ms"`
	P95Latency        *float64 `json:"p95_latency_ms"`
	SuccessRate       *float64 `json:"success_rate"`
	TPM               *float64 `json:"tpm"`
	SpendPerMin       *float64 `json:"spend_per_min"`
	SuccessRequests   *float64 `json:"success_requests"`
	FailureRequests   *float64 `json:"failure_requests"`
	AvgTTFT           *float64 `json:"avg_ttft_ms"`
	P50TTFT           *float64 `json:"p50_ttft_ms"`
	P50Latency        *float64 `json:"p50_latency_ms"`
	AvgAttempts       *float64 `json:"avg_attempts"`
	CachedInputTokens *float64 `json:"cached_input_tokens"`
	CacheWriteTokens  *float64 `json:"cache_write_tokens"`
	// Active counts have no persisted history. They stay null rather than
	// comparing a live gauge against a fabricated baseline.
	Inflight              *float64 `json:"inflight"`
	Queued                *float64 `json:"queued"`
	ParallelConversations *float64 `json:"parallel_conversations"`
}

type SummaryPayload struct {
	Range       string        `json:"range"`
	Window      Window        `json:"window"`
	Totals      SummaryTotals `json:"totals"`
	Rates       Rates         `json:"rates"`
	Active      ActiveCounts  `json:"active"`
	Comparisons Comparisons   `json:"comparisons"`
}

func (h *Hub) buildSummary(ctx context.Context, p SummaryParams, active ActivePayload) (any, error) {
	now := h.now()
	from, to := summaryWindow(p.Range, now)
	overview, err := h.q.UsageOverview(ctx, store.UsageRange{From: from, To: to})
	if err != nil {
		return nil, err
	}
	recent, err := h.q.UsageOverview(ctx, store.UsageRange{From: now.Add(-time.Minute), To: now})
	if err != nil {
		return nil, err
	}
	length := to.Sub(from)
	previous, err := h.q.UsageOverview(ctx, store.UsageRange{From: from.Add(-length), To: from})
	if err != nil {
		return nil, err
	}
	// Rate baselines compare the last minute of the previous equal window.
	previousRecent, err := h.q.UsageOverview(ctx, store.UsageRange{From: from.Add(-time.Minute), To: from})
	if err != nil {
		return nil, err
	}
	spend := recent.CostUSD
	if recent.CostKnownRequests == 0 {
		spend = nil
	}
	return SummaryPayload{
		Range:  p.Range,
		Window: Window{From: from, To: to},
		Totals: SummaryTotals{
			UsageTotals: overview.UsageTotals, SuccessRate: overview.SuccessRate,
			P50TTFT: overview.P50TTFT, P95TTFT: overview.P95TTFT,
			P50Latency: overview.P50Latency, P95Latency: overview.P95Latency,
			AvgTTFT: overview.AvgTTFT, AvgAttempts: overview.AvgAttempts,
			TTFTSamples: overview.TTFTSamples, LatencySamples: overview.LatencySamples,
		},
		Rates:  Rates{TPM: tokensOf(recent.TotalTokens), SpendPerMin: spend},
		Active: activeCounts(active),
		Comparisons: Comparisons{
			Requests:          ratio(float64(overview.Requests), float64(previous.Requests), previous.Requests > 0),
			TotalTokens:       ratio(float64(tokensOf(overview.TotalTokens)), float64(tokensOf(previous.TotalTokens)), previous.Requests > 0),
			CostUSD:           costRatio(overview, previous),
			P95TTFT:           intRatio(overview.P95TTFT, previous.P95TTFT),
			P95Latency:        intRatio(overview.P95Latency, previous.P95Latency),
			SuccessRate:       ratio(overview.SuccessRate, previous.SuccessRate, previous.Requests > 0),
			TPM:               ratio(float64(tokensOf(recent.TotalTokens)), float64(tokensOf(previousRecent.TotalTokens)), previousRecent.Requests > 0),
			SpendPerMin:       costRatio(recent, previousRecent),
			SuccessRequests:   ratio(float64(overview.SuccessRequests), float64(previous.SuccessRequests), previous.Requests > 0),
			FailureRequests:   ratio(float64(overview.FailureRequests), float64(previous.FailureRequests), previous.Requests > 0),
			AvgTTFT:           floatRatio(overview.AvgTTFT, previous.AvgTTFT),
			P50TTFT:           intRatio(overview.P50TTFT, previous.P50TTFT),
			P50Latency:        intRatio(overview.P50Latency, previous.P50Latency),
			AvgAttempts:       floatRatio(overview.AvgAttempts, previous.AvgAttempts),
			CachedInputTokens: ratio(float64(overview.CachedInputTokens), float64(previous.CachedInputTokens), previous.Requests > 0),
			CacheWriteTokens:  ratio(float64(overview.CacheWriteTokens), float64(previous.CacheWriteTokens), previous.Requests > 0),
		},
	}, nil
}

func summaryWindow(name string, now time.Time) (time.Time, time.Time) {
	now = now.UTC()
	day := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	switch name {
	case "yesterday":
		return day.AddDate(0, 0, -1), day
	case "24h":
		return now.Add(-24 * time.Hour), now
	default:
		return day, now
	}
}

// ratio compares two periods and reports the relative change. When the
// baseline window held no data the comparison stays null instead of 0%.
func ratio(current, previous float64, present bool) *float64 {
	if !present || previous == 0 {
		return nil
	}
	v := (current - previous) / previous
	return &v
}

func costRatio(current, previous store.UsageOverview) *float64 {
	if current.CostUSD == nil || previous.CostUSD == nil || previous.CostKnownRequests == 0 {
		return nil
	}
	return ratio(*current.CostUSD, *previous.CostUSD, true)
}

func intRatio(current, previous *int) *float64 {
	if current == nil || previous == nil {
		return nil
	}
	return ratio(float64(*current), float64(*previous), true)
}

func floatRatio(current, previous *float64) *float64 {
	if current == nil || previous == nil {
		return nil
	}
	return ratio(*current, *previous, true)
}

func tokensOf(v json.Number) int64 {
	n, err := v.Int64()
	if err != nil {
		return 0
	}
	return n
}

func activeCounts(active ActivePayload) ActiveCounts {
	out := ActiveCounts{}
	conversations := map[string]struct{}{}
	for _, r := range active.Records {
		// A record that vanished from a core snapshot is shown as unknown but
		// is not counted as an active request.
		if r.Unknown {
			continue
		}
		out.Inflight++
		if r.Phase == "queued" {
			out.Queued++
		}
		prompt, ok := normalizedPromptKey(r.PromptCacheKey)
		if !ok {
			continue
		}
		conversations[conversationKey(r.DownstreamKeyID, &prompt, r.RequestID)] = struct{}{}
	}
	out.ParallelConversations = len(conversations)
	return out
}

type RecordsPayload struct {
	Records    []store.RequestSummary `json:"records"`
	NextCursor *string                `json:"next_cursor"`
}

func (h *Hub) buildRecords(ctx context.Context, p RecordsParams) (any, error) {
	now := h.now()
	f := store.RequestFilter{
		UsageRange:    store.UsageRange{From: now.Add(-5 * time.Minute), To: now, Source: p.Filters.Source},
		Model:         p.Filters.Model,
		ResolvedModel: p.Filters.ResolvedModel,
		Upstream:      p.Filters.Upstream,
		DownstreamKey: p.Filters.DownstreamKey,
		Outcome:       p.Filters.Status,
		Limit:         p.Limit + 1,
	}
	rows, err := h.q.UsageRequests(ctx, f)
	if err != nil {
		return nil, err
	}
	out := RecordsPayload{Records: rows}
	if len(rows) > p.Limit {
		out.Records = rows[:p.Limit]
		last := rows[p.Limit-1]
		cursor := encodeRequestCursor(store.Cursor{Time: last.OccurredAt, ID: last.EventID})
		out.NextCursor = &cursor
	}
	if out.Records == nil {
		out.Records = []store.RequestSummary{}
	}
	return out, nil
}

type Conversation struct {
	Key               string                 `json:"key"`
	DownstreamKeyID   *string                `json:"downstream_key_id"`
	PromptCacheKey    *string                `json:"prompt_cache_key"`
	Models            []string               `json:"models"`
	Requests          int64                  `json:"requests"`
	SuccessRequests   int64                  `json:"success_requests"`
	FailureRequests   int64                  `json:"failure_requests"`
	TotalTokens       int64                  `json:"total_tokens"`
	InputTokens       int64                  `json:"input_tokens"`
	CachedInputTokens int64                  `json:"cached_input_tokens"`
	CacheWriteTokens  int64                  `json:"cache_write_tokens"`
	OutputTokens      int64                  `json:"output_tokens"`
	ReasoningTokens   int64                  `json:"reasoning_tokens"`
	CostUSD           *float64               `json:"cost_usd"`
	FirstAt           time.Time              `json:"first_at"`
	LastAt            time.Time              `json:"last_at"`
	Recent            []store.RequestSummary `json:"recent"`
	Sparkline         []SparklinePoint       `json:"sparkline"`
}

type SparklinePoint struct {
	Bucket   time.Time `json:"bucket"`
	Requests int64     `json:"requests"`
}

type ConversationsPayload struct {
	Conversations []Conversation `json:"conversations"`
	HasMore       bool           `json:"has_more"`
}

func (h *Hub) buildConversations(ctx context.Context, p ConversationsParams, active ActivePayload) (any, error) {
	now := h.now()
	from := now.Add(-5 * time.Minute)
	events, err := h.q.LiveEvents(ctx, from, now, 2000)
	if err != nil {
		return nil, err
	}
	buckets := 5
	start := now.Truncate(time.Minute).Add(-time.Duration(buckets-1) * time.Minute)
	aggs := map[string]*conversationAgg{}
	get := func(key string, downstream, prompt *string) *conversationAgg {
		a := aggs[key]
		if a == nil {
			a = &conversationAgg{key: key, downstream: downstream, prompt: prompt, models: map[string]bool{}, spark: make([]int64, buckets)}
			aggs[key] = a
		}
		if a.downstream == nil && downstream != nil {
			a.downstream = downstream
		}
		return a
	}
	addModel := func(a *conversationAgg, resolved, requested *string) {
		if resolved != nil && *resolved != "" {
			a.models[*resolved] = true
		} else if requested != nil && *requested != "" {
			a.models[*requested] = true
		}
	}
	bucketOf := func(t time.Time) int {
		i := int(t.Sub(start) / time.Minute)
		if i < 0 {
			i = 0
		}
		if i >= buckets {
			i = buckets - 1
		}
		return i
	}
	for _, e := range events {
		// A missing prompt key is a single request, not a conversation. It stays
		// visible in active/records but must not be presented as a conversation.
		prompt, ok := normalizedPromptKey(e.PromptCacheKey)
		if !ok {
			continue
		}
		key := conversationKey(e.DownstreamKeyID, &prompt, e.RequestID)
		a := get(key, e.DownstreamKeyID, &prompt)
		a.requests++
		if e.Outcome == "success" {
			a.success++
		} else {
			a.failure++
		}
		addTokens(&a.total, &a.input, &a.cached, &a.write, &a.output, &a.reasoning, e)
		if e.CostUSD != nil {
			a.cost += *e.CostUSD
			a.costKnown = true
		}
		touch(&a.first, &a.last, e.OccurredAt)
		addModel(a, e.ResolvedModel, e.RequestedModel)
		if len(a.recent) < 3 {
			a.recent = append(a.recent, e.RequestSummary)
		}
		a.spark[bucketOf(e.OccurredAt)]++
	}
	for _, r := range active.Records {
		prompt, ok := normalizedPromptKey(r.PromptCacheKey)
		if !ok {
			continue
		}
		key := conversationKey(r.DownstreamKeyID, &prompt, r.RequestID)
		a := get(key, r.DownstreamKeyID, &prompt)
		a.requests++
		touch(&a.first, &a.last, r.StartedAt)
		addModel(a, r.ResolvedModel, r.RequestedModel)
		a.spark[bucketOf(h.now())]++
	}

	list := make([]Conversation, 0, len(aggs))
	for _, a := range aggs {
		models := make([]string, 0, len(a.models))
		for m := range a.models {
			models = append(models, m)
		}
		sort.Strings(models)
		spark := make([]SparklinePoint, buckets)
		for i := range spark {
			spark[i] = SparklinePoint{Bucket: start.Add(time.Duration(i) * time.Minute), Requests: a.spark[i]}
		}
		var cost *float64
		if a.costKnown {
			c := a.cost
			cost = &c
		}
		recent := a.recent
		if recent == nil {
			recent = []store.RequestSummary{}
		}
		list = append(list, Conversation{
			Key: a.key, DownstreamKeyID: a.downstream, PromptCacheKey: a.prompt, Models: models,
			Requests: a.requests, SuccessRequests: a.success, FailureRequests: a.failure,
			TotalTokens: a.total, InputTokens: a.input, CachedInputTokens: a.cached,
			CacheWriteTokens: a.write, OutputTokens: a.output, ReasoningTokens: a.reasoning,
			CostUSD: cost, FirstAt: a.first, LastAt: a.last, Recent: recent, Sparkline: spark,
		})
	}
	sort.Slice(list, func(i, j int) bool {
		switch p.Sort {
		case "cost":
			ci, cj := list[i].CostUSD, list[j].CostUSD
			if ci == nil {
				return false
			}
			if cj == nil {
				return true
			}
			return *ci > *cj
		case "tokens":
			return list[i].TotalTokens > list[j].TotalTokens
		case "created_at":
			return list[i].FirstAt.After(list[j].FirstAt)
		default:
			return list[i].LastAt.After(list[j].LastAt)
		}
	})
	out := ConversationsPayload{Conversations: list, HasMore: len(list) > p.Limit}
	if len(list) > p.Limit {
		out.Conversations = list[:p.Limit]
	}
	if out.Conversations == nil {
		out.Conversations = []Conversation{}
	}
	return out, nil
}

type conversationAgg struct {
	key                                            string
	downstream, prompt                             *string
	models                                         map[string]bool
	requests, success, failure                     int64
	total, input, cached, write, output, reasoning int64
	cost                                           float64
	costKnown                                      bool
	first, last                                    time.Time
	recent                                         []store.RequestSummary
	spark                                          []int64
}

func normalizedPromptKey(value *string) (string, bool) {
	if value == nil {
		return "", false
	}
	trimmed := strings.TrimSpace(*value)
	if trimmed == "" || strings.ContainsRune(trimmed, 0) {
		return "", false
	}
	runes := []rune(trimmed)
	if len(runes) > 256 {
		trimmed = strings.TrimSpace(string(runes[:256]))
	}
	return trimmed, trimmed != ""
}

func conversationKey(downstream, prompt *string, requestID string) string {
	if prompt == nil || *prompt == "" {
		return "req:" + requestID
	}
	d := ""
	if downstream != nil {
		d = *downstream
	}
	return "ck:" + d + ":" + *prompt
}

func touch(first, last *time.Time, at time.Time) {
	if first.IsZero() || at.Before(*first) {
		*first = at
	}
	if last.IsZero() || at.After(*last) {
		*last = at
	}
}

func addTokens(total, input, cached, write, output, reasoning *int64, e store.LiveEvent) {
	if e.TotalTokens != nil {
		*total += *e.TotalTokens
	}
	if e.InputTokens != nil {
		*input += *e.InputTokens
	}
	if e.CachedInputTokens != nil {
		*cached += *e.CachedInputTokens
	}
	if e.CacheWriteTokens != nil {
		*write += *e.CacheWriteTokens
	}
	if e.OutputTokens != nil {
		*output += *e.OutputTokens
	}
	if e.ReasoningTokens != nil {
		*reasoning += *e.ReasoningTokens
	}
}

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
}

type RoutingCandidate struct {
	UpstreamID    string  `json:"upstream_id"`
	UpstreamName  *string `json:"upstream_name"`
	UpstreamModel string  `json:"upstream_model"`
	State         string  `json:"state"`
	Selected      bool    `json:"selected"`
	Reason        *string `json:"reason"`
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
	models := make([]string, 0, 8)
	seen := map[string]bool{}
	for _, e := range events {
		if e.ResolvedModel != nil && !seen[*e.ResolvedModel] {
			seen[*e.ResolvedModel] = true
			models = append(models, *e.ResolvedModel)
		}
	}
	candidates, err := h.q.LiveRoutingCandidates(ctx, models)
	if err != nil {
		return nil, err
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
		var candidatesFor []RoutingCandidate
		if e.ResolvedModel != nil {
			for _, c := range candidates[*e.ResolvedModel] {
				state, detail := routingCandidateState(c)
				candidatesFor = append(candidatesFor, RoutingCandidate{
					UpstreamID: c.UpstreamID, UpstreamName: nameOf(&c.UpstreamID),
					UpstreamModel: c.UpstreamModelID, State: state,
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
			Candidates: candidatesFor,
		})
	}
	out.Lanes = buildRoutingLanes(out.Decisions)
	return out, nil
}

func routingCandidateState(c store.LiveCandidate) (string, *string) {
	if !c.BindingEnabled || !c.UpstreamEnabled {
		return "disabled", new("binding_or_upstream_disabled")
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

type EgressWindow struct {
	Direct int64 `json:"direct"`
	Proxy  int64 `json:"proxy"`
}

type EgressWindows struct {
	M5  EgressWindow `json:"m5"`
	H1  EgressWindow `json:"h1"`
	H24 EgressWindow `json:"h24"`
	D7  EgressWindow `json:"d7"`
}

type EgressTrendPoint struct {
	Bucket time.Time `json:"bucket"`
	Direct int64     `json:"direct"`
	Proxy  int64     `json:"proxy"`
}

type EgressProfile struct {
	ID                string             `json:"id"`
	Name              string             `json:"name"`
	RuntimeState      string             `json:"runtime_state"`
	EffectiveEnabled  bool               `json:"effective_enabled"`
	BoundUpstreams    int                `json:"bound_upstreams"`
	LastTest          *ProbeView         `json:"last_test"`
	LastError         *string            `json:"last_error"`
	AffectedUpstreams []EgressUpstream   `json:"affected_upstreams"`
	Windows           EgressWindows      `json:"windows"`
	Trend             []EgressTrendPoint `json:"trend"`
}

type EgressUpstream struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type EgressPayload struct {
	Profiles  []EgressProfile `json:"profiles"`
	Truncated int             `json:"truncated"`
}

func (h *Hub) buildEgress(ctx context.Context) (any, error) {
	now := h.now()
	profiles, err := h.q.EgressProxies(ctx)
	if err != nil {
		return nil, err
	}
	upstreams, err := h.q.Upstreams(ctx)
	if err != nil {
		return nil, err
	}
	counts, err := h.q.LiveEgressCounts(ctx, now)
	if err != nil {
		return nil, err
	}
	trend, err := h.q.LiveEgressTrend(ctx, now.Add(-7*24*time.Hour), now)
	if err != nil {
		return nil, err
	}
	bound := map[string]int{}
	boundList := map[string][]EgressUpstream{}
	for _, u := range upstreams {
		if u.EgressProxyID != nil {
			bound[*u.EgressProxyID]++
			boundList[*u.EgressProxyID] = append(boundList[*u.EgressProxyID], EgressUpstream{ID: u.ID, Name: u.Name})
		}
	}
	type key struct{ id, mode string }
	stat := map[key]store.LiveEgressStat{}
	for _, c := range counts {
		stat[key{c.ProfileID, c.Mode}] = c
	}
	trendMap := map[key]map[time.Time]int64{}
	for _, b := range trend {
		k := key{b.ProfileID, b.Mode}
		if trendMap[k] == nil {
			trendMap[k] = map[time.Time]int64{}
		}
		// Six-hour buckets keep a seven-day trend inside one bounded frame.
		trendMap[k][b.Bucket.Truncate(6*time.Hour)] += b.Requests
	}
	// Keep degraded and bound profiles in the bounded frame even when a bulk
	// subscription pushes the inventory beyond maxEgressProfiles.
	priority := func(p store.EgressProxy) int {
		if p.RuntimeState == "degraded" {
			return 0
		}
		if bound[p.ID] > 0 {
			return 1
		}
		if p.Effective && (p.RuntimeState == "ready" || p.RuntimeState == "swapping") {
			return 2
		}
		return 3
	}
	sort.SliceStable(profiles, func(i, j int) bool { return priority(profiles[i]) < priority(profiles[j]) })
	out := EgressPayload{Profiles: make([]EgressProfile, 0, len(profiles))}
	for _, p := range profiles {
		direct := stat[key{p.ID, "direct"}]
		proxy := stat[key{p.ID, "proxy"}]
		trendDirect := trendMap[key{p.ID, "direct"}]
		trendProxy := trendMap[key{p.ID, "proxy"}]
		points := make([]EgressTrendPoint, 0, len(trendProxy))
		buckets := map[time.Time]struct{}{}
		for b := range trendDirect {
			buckets[b] = struct{}{}
		}
		for b := range trendProxy {
			buckets[b] = struct{}{}
		}
		for b := range buckets {
			points = append(points, EgressTrendPoint{Bucket: b, Direct: trendDirect[b], Proxy: trendProxy[b]})
		}
		sort.Slice(points, func(i, j int) bool { return points[i].Bucket.Before(points[j].Bucket) })
		var affected []EgressUpstream
		if !p.Effective || p.RuntimeState != "ready" && p.RuntimeState != "swapping" {
			affected = boundList[p.ID]
		}
		if affected == nil {
			affected = []EgressUpstream{}
		}
		out.Profiles = append(out.Profiles, EgressProfile{
			ID: p.ID, Name: p.Name, RuntimeState: p.RuntimeState, EffectiveEnabled: p.Effective,
			BoundUpstreams:    bound[p.ID],
			LastTest:          h.probe("egress", p.ID),
			LastError:         redact(p.LastError, p.Server),
			AffectedUpstreams: affected,
			Windows: EgressWindows{
				M5:  EgressWindow{Direct: direct.M5, Proxy: proxy.M5},
				H1:  EgressWindow{Direct: direct.H1, Proxy: proxy.H1},
				H24: EgressWindow{Direct: direct.H24, Proxy: proxy.H24},
				D7:  EgressWindow{Direct: direct.D7, Proxy: proxy.D7},
			},
			Trend: points,
		})
		if len(out.Profiles) >= maxEgressProfiles {
			break
		}
	}
	// The count cap alone is not a byte cap: 200 profiles with seven-day trends
	// can exceed the live frame limit, and the hub drops the whole topic frame.
	for {
		out.Truncated = len(profiles) - len(out.Profiles)
		raw, err := json.Marshal(out)
		if err != nil || len(raw) <= maxEgressFrameBytes || len(out.Profiles) == 0 {
			break
		}
		out.Profiles = out.Profiles[:len(out.Profiles)-1]
	}
	return out, nil
}

// maxEgressProfiles bounds one egress frame; the panel never lists more.
const maxEgressProfiles = 200

// maxEgressFrameBytes leaves room for the topic envelope inside the 256 KiB
// single-frame budget.
const maxEgressFrameBytes = 240 << 10

type UpstreamWindow struct {
	Requests int64 `json:"requests"`
	Success  int64 `json:"success"`
	Failure  int64 `json:"failure"`
}

type UpstreamWindows struct {
	M5 UpstreamWindow `json:"m5"`
	H1 UpstreamWindow `json:"h1"`
}

type UpstreamCard struct {
	ID            string          `json:"id"`
	Name          string          `json:"name"`
	Enabled       bool            `json:"enabled"`
	EgressProxyID *string         `json:"egress_proxy_id"`
	RuntimeState  *string         `json:"runtime_state"`
	BoundModels   int             `json:"bound_models"`
	Windows       UpstreamWindows `json:"windows"`
	LastError     *string         `json:"last_error"`
	LastTest      *ProbeView      `json:"last_test"`
}

type UpstreamsPayload struct {
	Upstreams []UpstreamCard `json:"upstreams"`
}

// maxUpstreams bounds the working-set upstream view.
const maxUpstreams = 200

func (h *Hub) buildUpstreams(ctx context.Context) (any, error) {
	now := h.now()
	upstreams, err := h.q.Upstreams(ctx)
	if err != nil {
		return nil, err
	}
	profiles, err := h.q.EgressProxies(ctx)
	if err != nil {
		return nil, err
	}
	stats, err := h.q.LiveUpstreamStats(ctx, now)
	if err != nil {
		return nil, err
	}
	runtime := map[string]*string{}
	for _, p := range profiles {
		state := p.RuntimeState
		runtime[p.ID] = &state
	}
	byID := map[string]store.LiveUpstreamStat{}
	for _, s := range stats {
		byID[s.UpstreamID] = s
	}
	out := UpstreamsPayload{Upstreams: make([]UpstreamCard, 0, len(upstreams))}
	for _, u := range upstreams {
		stat := byID[u.ID]
		bound := 0
		for _, m := range u.Models {
			if m.Enabled {
				bound++
			}
		}
		var state *string
		if u.EgressProxyID != nil {
			state = runtime[*u.EgressProxyID]
		}
		out.Upstreams = append(out.Upstreams, UpstreamCard{
			ID: u.ID, Name: u.Name, Enabled: u.Enabled, EgressProxyID: u.EgressProxyID,
			RuntimeState: state, BoundModels: bound,
			Windows: UpstreamWindows{
				M5: UpstreamWindow{Requests: stat.M5Requests, Success: stat.M5Success, Failure: stat.M5Failure},
				H1: UpstreamWindow{Requests: stat.H1Requests, Success: stat.H1Success, Failure: stat.H1Failure},
			},
			LastError: stat.LastError,
			LastTest:  h.probe("upstream", u.ID),
		})
		if len(out.Upstreams) >= maxUpstreams {
			break
		}
	}
	return out, nil
}

// redact removes the profile's third-party address from a runtime error. The
// live payload must never carry a real upstream address.
func redact(v *string, server string) *string {
	if v == nil {
		return nil
	}
	s := *v
	if server != "" {
		s = strings.ReplaceAll(s, server, "[redacted]")
	}
	if len(s) > 512 {
		s = s[:512]
	}
	return &s
}

type SpoolSummary struct {
	// Attached is false when a serving core reports no usage spool; nil means
	// no serving core reported the field yet (rolling upgrade).
	Attached        *bool      `json:"attached"`
	UnackedEvents   int64      `json:"unacked_events"`
	Bytes           int64      `json:"bytes"`
	OldestUnackedAt *time.Time `json:"oldest_unacked_at"`
}

type SystemInstance struct {
	InstanceID     string `json:"instance_id"`
	State          string `json:"state"`
	Weight         int    `json:"weight"`
	HeartbeatAgeMS *int64 `json:"heartbeat_age_ms"`
	ConfigRevision *int64 `json:"config_revision"`
	Inflight       int    `json:"inflight"`
	LiveSupported  bool   `json:"live_supported"`
	SpoolAttached  *bool  `json:"spool_attached"`
}

type ConnectionState struct {
	Status        string    `json:"status"`
	LastMessageAt time.Time `json:"last_message_at"`
	Skipped       int64     `json:"skipped"`
}

type SystemPayload struct {
	LastEventAt    *time.Time       `json:"last_event_at"`
	IngestLagMS    *float64         `json:"ingest_lag_ms"`
	Spool          SpoolSummary     `json:"spool"`
	Instances      []SystemInstance `json:"instances"`
	Connection     ConnectionState  `json:"connection"`
	ActiveOverflow int              `json:"active_overflow"`
}

func (h *Hub) buildSystem(ctx context.Context, active ActivePayload) (any, error) {
	now := h.now()
	instances, err := h.q.LiveInstances(ctx)
	if err != nil {
		return nil, err
	}
	freshness, err := h.q.LiveFreshness(ctx, now)
	if err != nil {
		return nil, err
	}
	inflight := map[string]int{}
	for _, r := range active.Records {
		inflight[r.InstanceID]++
	}
	out := SystemPayload{
		LastEventAt: freshness.LastEventAt, IngestLagMS: freshness.IngestLagMS,
		Instances:      make([]SystemInstance, 0, len(instances)),
		Connection:     ConnectionState{Status: "live", LastMessageAt: now, Skipped: int64(h.skipped.Load())},
		ActiveOverflow: active.Overflow,
	}
	oldest := (*time.Time)(nil)
	var spoolAttached *bool
	attachmentKnown := true
	attachmentMissing := false
	for _, i := range instances {
		if i.State == "running" && i.Weight > 0 {
			if i.SpoolAttached == nil {
				attachmentKnown = false
			} else if !*i.SpoolAttached {
				attachmentMissing = true
			}
		}
		if i.SpoolUnacked != nil {
			out.Spool.UnackedEvents += *i.SpoolUnacked
		}
		if i.SpoolBytes != nil {
			out.Spool.Bytes += *i.SpoolBytes
		}
		if i.SpoolUnacked != nil && *i.SpoolUnacked > 0 && i.OldestUnackedAt != nil {
			if oldest == nil || i.OldestUnackedAt.Before(*oldest) {
				oldest = i.OldestUnackedAt
			}
		}
		out.Instances = append(out.Instances, SystemInstance{
			InstanceID: i.ID, State: i.State, Weight: i.Weight, HeartbeatAgeMS: heartbeatAge(i.HeartbeatAt, now),
			ConfigRevision: i.Revision, Inflight: inflight[i.ID], LiveSupported: i.LiveSupported,
			SpoolAttached: i.SpoolAttached,
		})
	}
	out.Spool.OldestUnackedAt = oldest
	switch {
	case attachmentMissing:
		missing := false
		spoolAttached = &missing
	case attachmentKnown:
		attached := true
		spoolAttached = &attached
	}
	out.Spool.Attached = spoolAttached
	return out, nil
}

type TimeseriesPoint struct {
	Bucket        time.Time `json:"bucket"`
	Requests      int64     `json:"requests"`
	TotalTokens   int64     `json:"total_tokens"`
	CostUSD       *float64  `json:"cost_usd"`
	UploadBytes   int64     `json:"upload_bytes"`
	DownloadBytes int64     `json:"download_bytes"`
}

type TimeseriesPayload struct {
	Metric string            `json:"metric"`
	Points []TimeseriesPoint `json:"points"`
}

func (h *Hub) buildTimeseries(ctx context.Context, p TimeseriesParams) (any, error) {
	now := h.now()
	from := now.Add(-24 * time.Hour)
	if p.Interval == "1d" {
		from = now.Add(-7 * 24 * time.Hour)
	}
	to := now
	if p.From != nil {
		from = p.From.UTC()
	}
	if p.To != nil {
		to = p.To.UTC()
	}
	if !from.Before(to) || to.Sub(from) > 31*24*time.Hour {
		return nil, errInvalidTimeseries
	}
	points, err := h.q.LiveTimeseries(ctx, store.UsageRange{From: from, To: to}, p.Interval)
	if err != nil {
		return nil, err
	}
	out := TimeseriesPayload{Metric: p.Metric, Points: make([]TimeseriesPoint, 0, len(points))}
	for _, v := range points {
		out.Points = append(out.Points, TimeseriesPoint{
			Bucket: v.Bucket, Requests: v.Requests, TotalTokens: tokensOf(v.TotalTokens),
			CostUSD: v.CostUSD, UploadBytes: v.UploadBytes, DownloadBytes: v.DownloadBytes,
		})
	}
	out.Points = compactSeries(out.Points, maxSeriesPoints)
	return out, nil
}

// maxSeriesPoints bounds one timeseries frame. A seven-day window at five
// minutes would otherwise exceed the 256 KiB frame limit once counters are
// real; adjacent buckets are merged instead of dropping history or fabricating
// an empty chart.
const maxSeriesPoints = 1024

func compactSeries(points []TimeseriesPoint, limit int) []TimeseriesPoint {
	if len(points) <= limit {
		return points
	}
	stride := (len(points) + limit - 1) / limit
	out := make([]TimeseriesPoint, 0, limit)
	for i := 0; i < len(points); i += stride {
		end := i + stride
		if end > len(points) {
			end = len(points)
		}
		merged := points[i]
		for _, p := range points[i+1 : end] {
			merged.Requests += p.Requests
			merged.TotalTokens += p.TotalTokens
			merged.UploadBytes += p.UploadBytes
			merged.DownloadBytes += p.DownloadBytes
			if p.CostUSD != nil {
				if merged.CostUSD == nil {
					merged.CostUSD = new(float64)
				}
				*merged.CostUSD += *p.CostUSD
			}
		}
		out = append(out, merged)
	}
	return out
}

var errInvalidTimeseries = &requestError{400, "invalid_params", "invalid timeseries window"}

func encodeRequestCursor(c store.Cursor) string {
	b, _ := json.Marshal(c)
	return base64.RawURLEncoding.EncodeToString(b)
}
