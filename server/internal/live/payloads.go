package live

import (
	"context"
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
	Timezone    string        `json:"timezone"`
	Window      Window        `json:"window"`
	Totals      SummaryTotals `json:"totals"`
	Rates       Rates         `json:"rates"`
	Active      ActiveCounts  `json:"active"`
	Comparisons Comparisons   `json:"comparisons"`
}

func (h *Hub) buildSummary(ctx context.Context, p SummaryParams, active ActivePayload) (any, error) {
	now := h.now()
	zone, loc, err := h.opts.Zone(ctx)
	if err != nil {
		return nil, err
	}
	from, to := summaryWindow(p.Range, now, loc)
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
		Range:    p.Range,
		Timezone: zone,
		Window:   Window{From: from, To: to},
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

func summaryWindow(name string, now time.Time, loc *time.Location) (time.Time, time.Time) {
	if loc == nil {
		loc = time.UTC
	}
	local := now.In(loc)
	day := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, loc)
	switch name {
	case "yesterday":
		previous := time.Date(local.Year(), local.Month(), local.Day()-1, 0, 0, 0, 0, loc)
		return previous, day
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
	// Records omitted by the bounded snapshot are still in flight; the core
	// reports them through overflow. Queued and conversation counts remain a
	// lower bound because an omitted record's phase and conversation key are
	// unknown.
	out := ActiveCounts{Inflight: active.Overflow}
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

func one(value *string) []string {
	if value == nil {
		return nil
	}
	return []string{*value}
}

func (h *Hub) buildRecords(ctx context.Context, p RecordsParams) (any, error) {
	now := h.now()
	f := store.RequestFilter{
		UsageRange:    store.UsageRange{From: now.Add(-5 * time.Minute), To: now, Source: p.Filters.Source},
		Models:        one(p.Filters.Model),
		ResolvedModel: p.Filters.ResolvedModel,
		Upstreams:     one(p.Filters.Upstream),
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
	Key             string   `json:"key"`
	DownstreamKeyID *string  `json:"downstream_key_id"`
	PromptCacheKey  *string  `json:"prompt_cache_key"`
	Models          []string `json:"models"`
	// Affinity is null when this tick's snapshot could not be built and [] when
	// the conversation carries no model affinity information.
	Affinity          []ConversationAffinity `json:"affinity"`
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
	CapturedAt    time.Time      `json:"captured_at"`
	Conversations []Conversation `json:"conversations"`
	HasMore       bool           `json:"has_more"`
	// WorkingSetTruncated reports that the 5-minute window held more terminal
	// events than one tick reads, so the list describes part of the working set
	// and an absent conversation cannot be called absent.
	WorkingSetTruncated bool `json:"working_set_truncated"`
}

func (h *Hub) buildConversations(ctx context.Context, p ConversationsParams, active ActivePayload) (any, error) {
	now := h.now()
	from := now.Add(-5 * time.Minute)
	events, err := h.q.LiveEvents(ctx, from, now, workingSetEventLimit+1)
	if err != nil {
		return nil, err
	}
	truncated := len(events) > workingSetEventLimit
	if truncated {
		events = events[:workingSetEventLimit]
	}
	snap := h.affinitySnapshotFor(ctx, now, active)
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
		affinity := []ConversationAffinity{}
		if snap == nil {
			affinity = nil
		} else if entries, ok := snap.byConversation[a.key]; ok {
			affinity = entries
		}
		list = append(list, Conversation{
			Key: a.key, DownstreamKeyID: a.downstream, PromptCacheKey: a.prompt, Models: models,
			Affinity: affinity,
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
	captured := h.affinityCapturedAt(now)
	if snap != nil {
		captured = snap.capturedAt
	}
	out := ConversationsPayload{
		CapturedAt: captured, Conversations: list, HasMore: len(list) > p.Limit,
		WorkingSetTruncated: truncated,
	}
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
