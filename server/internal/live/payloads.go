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
	Window      string        `json:"window"`
	Timezone    string        `json:"timezone"`
	Bounds      SummaryBounds `json:"bounds"`
	Totals      SummaryTotals `json:"totals"`
	Rates       Rates         `json:"rates"`
	Active      ActiveCounts  `json:"active"`
	Comparisons Comparisons   `json:"comparisons"`
}

type SummaryBounds struct {
	From *time.Time `json:"from"`
	To   time.Time  `json:"to"`
}

func (h *Hub) buildSummary(ctx context.Context, p SummaryParams, active ActivePayload) (any, error) {
	now := h.buildTime()
	zone, _, err := h.opts.Zone(ctx)
	if err != nil {
		return nil, err
	}
	r := resolveWindow(p.Window, now)
	overview, err := h.q.UsageOverviewRollup(ctx, store.UsageRange{From: r.From, To: r.To})
	if err != nil {
		return nil, err
	}
	recent, err := h.q.UsageOverviewRollup(ctx, store.UsageRange{From: now.Add(-time.Minute), To: now})
	if err != nil {
		return nil, err
	}
	var previous, previousRecent store.UsageOverview
	if r.HasBaseline {
		previous, err = h.q.UsageOverviewRollup(ctx, store.UsageRange{From: r.PrevFrom, To: r.PrevTo})
		if err != nil {
			return nil, err
		}
		// Rate baselines compare the last minute of the previous equal window.
		previousRecent, err = h.q.UsageOverviewRollup(ctx, store.UsageRange{From: r.PrevTo.Add(-time.Minute), To: r.PrevTo})
		if err != nil {
			return nil, err
		}
	}
	spend := recent.CostUSD
	if recent.CostKnownRequests == 0 {
		spend = nil
	}
	comparisons := Comparisons{}
	if r.HasBaseline {
		comparisons = Comparisons{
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
		}
	}
	return SummaryPayload{
		Window:   p.Window,
		Timezone: zone,
		Bounds:   SummaryBounds{From: windowBoundsFrom(r), To: r.To},
		Totals: SummaryTotals{
			UsageTotals: overview.UsageTotals, SuccessRate: overview.SuccessRate,
			P50TTFT: overview.P50TTFT, P95TTFT: overview.P95TTFT,
			P50Latency: overview.P50Latency, P95Latency: overview.P95Latency,
			AvgTTFT: overview.AvgTTFT, AvgAttempts: overview.AvgAttempts,
			TTFTSamples: overview.TTFTSamples, LatencySamples: overview.LatencySamples,
		},
		Rates:       Rates{TPM: tokensOf(recent.TotalTokens), SpendPerMin: spend},
		Active:      activeCounts(active),
		Comparisons: comparisons,
	}, nil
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

func (h *Hub) buildRecords(ctx context.Context, p RecordsParams) (any, error) {
	now := h.buildTime()
	f := store.RequestFilter{
		UsageRange:     store.UsageRange{From: now.Add(-5 * time.Minute), To: now, Source: p.Filters.Source},
		Models:         []string(p.Filters.Model),
		ResolvedModel:  p.Filters.ResolvedModel,
		Upstreams:      []string(p.Filters.Upstream),
		DownstreamKeys: []string(p.Filters.DownstreamKey),
		Statuses:       []int(p.Filters.HTTPStatus),
		Outcomes:       []string(p.Filters.Status),
		Limit:          p.Limit + 1,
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
	Affinity                []ConversationAffinity `json:"affinity"`
	Requests                int64                  `json:"requests"`
	SuccessRequests         int64                  `json:"success_requests"`
	FailureRequests         int64                  `json:"failure_requests"`
	TotalTokens             int64                  `json:"total_tokens"`
	InputTokens             int64                  `json:"input_tokens"`
	CachedInputTokens       int64                  `json:"cached_input_tokens"`
	CachedInputTokensPaired int64                  `json:"cached_input_tokens_paired"`
	InputTokensPaired       int64                  `json:"input_tokens_paired"`
	CacheWriteTokens        int64                  `json:"cache_write_tokens"`
	OutputTokens            int64                  `json:"output_tokens"`
	ReasoningTokens         int64                  `json:"reasoning_tokens"`
	CostUSD                 *float64               `json:"cost_usd"`
	CostKnownRequests       int64                  `json:"cost_known_requests"`
	FirstAt                 time.Time              `json:"first_at"`
	LastAt                  time.Time              `json:"last_at"`
	Recent                  []store.RequestSummary `json:"recent"`
	Sparkline               []SparklinePoint       `json:"sparkline"`
}

type SparklinePoint struct {
	Bucket   time.Time `json:"bucket"`
	Requests int64     `json:"requests"`
}

type ConversationsPayload struct {
	CapturedAt    time.Time      `json:"captured_at"`
	Window        string         `json:"window"`
	Conversations []Conversation `json:"conversations"`
	HasMore       bool           `json:"has_more"`
	// WorkingSetTruncated reports that the 5-minute window held more terminal
	// events than one tick reads, so the list describes part of the working set
	// and an absent conversation cannot be called absent.
	WorkingSetTruncated bool `json:"working_set_truncated"`
}

func (h *Hub) buildConversations(ctx context.Context, p ConversationsParams, active ActivePayload) (any, error) {
	now := h.buildTime()
	r := resolveWindow(p.Window, now)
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
	members := map[string]*conversationMember{}
	get := func(key string, downstream, prompt *string) *conversationMember {
		a := members[key]
		if a == nil {
			a = &conversationMember{key: key, downstream: downstream, prompt: prompt}
			members[key] = a
		}
		if a.downstream == nil && downstream != nil {
			a.downstream = downstream
		}
		return a
	}
	for _, e := range events {
		prompt, ok := normalizedPromptKey(e.PromptCacheKey)
		if !ok {
			continue
		}
		key := conversationKey(e.DownstreamKeyID, &prompt, e.RequestID)
		a := get(key, e.DownstreamKeyID, &prompt)
		if !e.OccurredAt.IsZero() {
			touch(&a.firstEvent, &a.lastEvent, e.OccurredAt)
		}
	}
	for _, r := range active.Records {
		prompt, ok := normalizedPromptKey(r.PromptCacheKey)
		if !ok {
			continue
		}
		key := conversationKey(r.DownstreamKeyID, &prompt, r.RequestID)
		a := get(key, r.DownstreamKeyID, &prompt)
		if !r.StartedAt.IsZero() {
			touch(&a.firstActive, &a.lastActive, r.StartedAt)
		}
	}
	keys := make([]store.AffinityKey, 0, len(members))
	for _, m := range members {
		if m.downstream == nil || m.prompt == nil {
			continue
		}
		keys = append(keys, store.AffinityKey{DownstreamKeyID: *m.downstream, PromptCacheKey: *m.prompt})
	}
	stats, err := h.q.LiveConversationUsage(ctx, keys, r.From, r.To, now)
	if err != nil {
		return nil, err
	}
	recentByKey, err := h.q.LiveConversationRecent(ctx, keys, r.From, r.To, now, 3)
	if err != nil {
		return nil, err
	}
	type row struct {
		Conversation
		sortLast  time.Time
		sortFirst time.Time
	}
	rows := make([]row, 0, len(members))
	for key, m := range members {
		var u store.ConversationUsage
		if m.downstream != nil && m.prompt != nil {
			u = stats[store.AffinityKey{DownstreamKeyID: *m.downstream, PromptCacheKey: *m.prompt}]
		}
		models := u.Models
		if models == nil {
			models = []string{}
		}
		var recent []store.RequestSummary
		if m.downstream != nil && m.prompt != nil {
			recent = recentByKey[store.AffinityKey{DownstreamKeyID: *m.downstream, PromptCacheKey: *m.prompt}]
		}
		if recent == nil {
			recent = []store.RequestSummary{}
		}
		var firstAt, lastAt time.Time
		if u.FirstOccurredAt != nil {
			firstAt = *u.FirstOccurredAt
		}
		if u.LastOccurredAt != nil {
			lastAt = *u.LastOccurredAt
		}
		// A conversation with no selected-window usage (for example an
		// in-flight-only conversation or one without a downstream key) falls
		// back to the working-set timestamps so first_at/last_at stay real.
		if firstAt.IsZero() {
			for _, at := range []time.Time{m.firstEvent, m.firstActive, m.lastActive} {
				if !at.IsZero() && (firstAt.IsZero() || at.Before(firstAt)) {
					firstAt = at
				}
			}
		}
		if lastAt.IsZero() {
			for _, at := range []time.Time{m.lastEvent, m.lastActive, m.firstActive} {
				if at.After(lastAt) {
					lastAt = at
				}
			}
		}
		sortLast := lastAt
		if m.lastActive.After(sortLast) {
			sortLast = m.lastActive
		}
		sortFirst := firstAt
		if sortFirst.IsZero() && m.lastActive.After(sortFirst) {
			sortFirst = m.lastActive
		}
		affinity := []ConversationAffinity{}
		if snap == nil {
			affinity = nil
		} else if entries, ok := snap.byConversation[key]; ok {
			affinity = entries
		}
		rows = append(rows, row{Conversation: Conversation{
			Key: key, DownstreamKeyID: m.downstream, PromptCacheKey: m.prompt, Models: models,
			Affinity: affinity,
			Requests: u.Requests, SuccessRequests: u.SuccessRequests, FailureRequests: u.FailureRequests,
			TotalTokens: u.TotalTokens, InputTokens: u.InputTokens, CachedInputTokens: u.CachedInputTokens,
			CachedInputTokensPaired: u.CachedInputTokensPaired, InputTokensPaired: u.InputTokensPaired,
			CacheWriteTokens: u.CacheWriteTokens, OutputTokens: u.OutputTokens, ReasoningTokens: u.ReasoningTokens,
			CostUSD: u.CostUSD, CostKnownRequests: u.CostKnownRequests,
			FirstAt: firstAt, LastAt: lastAt, Recent: recent, Sparkline: []SparklinePoint{},
		}, sortLast: sortLast, sortFirst: sortFirst})
	}
	sort.Slice(rows, func(i, j int) bool {
		switch p.Sort {
		case "cost":
			ci, cj := rows[i].CostUSD, rows[j].CostUSD
			if ci == nil {
				return false
			}
			if cj == nil {
				return true
			}
			return *ci > *cj
		case "tokens":
			return rows[i].TotalTokens > rows[j].TotalTokens
		case "created_at":
			return rows[i].sortFirst.After(rows[j].sortFirst)
		default:
			return rows[i].sortLast.After(rows[j].sortLast)
		}
	})
	captured := h.affinityCapturedAt(now)
	if snap != nil {
		captured = snap.capturedAt
	}
	list := make([]Conversation, len(rows))
	for i := range rows {
		list[i] = rows[i].Conversation
	}
	out := ConversationsPayload{
		CapturedAt: captured, Window: p.Window, Conversations: list, HasMore: len(list) > p.Limit,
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

type conversationMember struct {
	key                string
	downstream, prompt *string
	firstActive        time.Time
	lastActive         time.Time
	firstEvent         time.Time
	lastEvent          time.Time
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
