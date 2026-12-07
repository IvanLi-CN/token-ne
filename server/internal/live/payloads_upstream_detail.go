package live

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

// UpstreamDetailConversation is one conversation row of an upstream detail
// page. List membership comes from the tick's working-set affinity snapshot;
// every counter counts only calls that actually landed on the page's upstream,
// so a conversation that switched away keeps its row but loses those calls.
type UpstreamDetailConversation struct {
	Key               string     `json:"key"`
	DownstreamKeyID   *string    `json:"downstream_key_id"`
	PromptCacheKey    *string    `json:"prompt_cache_key"`
	Models            []string   `json:"models"`
	Requests          int64      `json:"requests"`
	SuccessRequests   int64      `json:"success_requests"`
	FailureRequests   int64      `json:"failure_requests"`
	TotalTokens       int64      `json:"total_tokens"`
	CachedInputTokens int64      `json:"cached_input_tokens"`
	CostUSD           *float64   `json:"cost_usd"`
	LastAt            *time.Time `json:"last_at"`
}

// UpstreamDetailModel is one model row of an upstream detail page.
type UpstreamDetailModel struct {
	Model             string     `json:"model"`
	Requests          int64      `json:"requests"`
	TotalTokens       int64      `json:"total_tokens"`
	CachedInputTokens int64      `json:"cached_input_tokens"`
	CostUSD           *float64   `json:"cost_usd"`
	LastAt            *time.Time `json:"last_at"`
}

// UpstreamDetailMetricWindow is one window of the 3x4 matrix: the average and
// the p95 of duration, TTFT and upstream TTFB. A nil figure means the window
// held no sample, so the page renders unknown instead of zero.
type UpstreamDetailMetricWindow struct {
	TTFTAvgMS     *float64 `json:"ttft_avg_ms"`
	TTFTP95MS     *float64 `json:"ttft_p95_ms"`
	TTFBAvgMS     *float64 `json:"ttfb_avg_ms"`
	TTFBP95MS     *float64 `json:"ttfb_p95_ms"`
	DurationAvgMS *float64 `json:"duration_avg_ms"`
	DurationP95MS *float64 `json:"duration_p95_ms"`
}

// UpstreamDetailMetric carries one row's batched latency figures, keyed by
// scope and key: one entry per conversation row and one per model row. A
// conversation's figures cover every call of that conversation that landed on
// this upstream, whatever model served it.
type UpstreamDetailMetric struct {
	Scope string                     `json:"scope"`
	Key   string                     `json:"key"`
	M5    UpstreamDetailMetricWindow `json:"m5"`
	Today UpstreamDetailMetricWindow `json:"today"`
}

// UpstreamDetailPayload is one page of an upstream detail page. Only the
// requested section carries rows; metrics covers that page's rows in one batch
// and drops from its end into Truncated when the frame budget is exceeded.
type UpstreamDetailPayload struct {
	CapturedAt time.Time `json:"captured_at"`
	UpstreamID string    `json:"upstream_id"`
	Section    string    `json:"section"`
	Limit      int       `json:"limit"`
	NextCursor *string   `json:"next_cursor"`
	HasMore    bool      `json:"has_more"`
	Truncated  int       `json:"truncated"`
	// WorkingSetTruncated reports a truncated working set, so the membership of
	// this page describes part of it; Truncated above counts metrics dropped to
	// stay inside the frame budget instead.
	WorkingSetTruncated bool                         `json:"working_set_truncated"`
	Conversations       []UpstreamDetailConversation `json:"conversations,omitempty"`
	Models              []UpstreamDetailModel        `json:"models,omitempty"`
	Metrics             []UpstreamDetailMetric       `json:"metrics"`
}

// upstreamDetailCursor is the opaque per-section page cursor: the section it
// belongs to and the last key of the previous page. It is base64url of JSON so
// a caller never has to parse a key, and a cursor from the other section is
// rejected instead of silently paginating the wrong list.
type upstreamDetailCursor struct {
	Section string `json:"s"`
	Key     string `json:"k"`
}

func encodeUpstreamDetailCursor(section, key string) string {
	b, _ := json.Marshal(upstreamDetailCursor{Section: section, Key: key})
	return base64.RawURLEncoding.EncodeToString(b)
}

func decodeUpstreamDetailCursor(section, raw string) (string, *Unavailable) {
	b, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil {
		return "", unavailable("invalid_params", "cursor must be base64url encoded")
	}
	var v upstreamDetailCursor
	if err := json.Unmarshal(b, &v); err != nil || v.Key == "" {
		return "", unavailable("invalid_params", "cursor is malformed")
	}
	if v.Section != section {
		return "", unavailable("invalid_params", "cursor belongs to another section")
	}
	return v.Key, nil
}

// splitConversationKey recovers the two key parts of a conversation display
// key. The downstream key id is a UUID and never holds a colon, and the prompt
// key is the remainder so its own colons survive.
func splitConversationKey(key string) (downstream, prompt string, ok bool) {
	rest, found := strings.CutPrefix(key, "ck:")
	if !found {
		return "", "", false
	}
	downstream, prompt, found = strings.Cut(rest, ":")
	if !found || downstream == "" || prompt == "" {
		return "", "", false
	}
	return downstream, prompt, true
}

// upstreamDetailMember is one conversation of the tick's snapshot that targets
// the requested upstream, with the key parts the page needs to rebuild the
// conversation detail URL.
type upstreamDetailMember struct {
	key        string
	downstream string
	prompt     string
	models     []string
}

// upstreamDetailMembership slices the tick's snapshot down to one upstream. A
// conversation is a member when at least one of its models targets the
// upstream, and its model set is the full set the card shows — the same rule
// live.upstreams uses for affinity_models. A conversation that switched away
// from the upstream is not one of its members.
func upstreamDetailMembership(snap *affinitySnapshot, upstreamID string) (members []upstreamDetailMember, models []string) {
	modelSeen := map[string]bool{}
	for key, affinities := range snap.byConversation {
		targets := false
		names := make([]string, 0, len(affinities))
		for _, a := range affinities {
			if a.EffectiveUpstreamID != nil && *a.EffectiveUpstreamID == upstreamID {
				targets = true
			}
			names = append(names, a.Model)
		}
		if !targets {
			continue
		}
		downstream, prompt, ok := splitConversationKey(key)
		if !ok {
			continue
		}
		sort.Strings(names)
		members = append(members, upstreamDetailMember{key: key, downstream: downstream, prompt: prompt, models: names})
		for _, name := range names {
			if !modelSeen[name] {
				modelSeen[name] = true
				models = append(models, name)
			}
		}
	}
	sort.Slice(members, func(i, j int) bool { return members[i].key < members[j].key })
	sort.Strings(models)
	return members, models
}

// upstreamDetailFrameHeadroom keeps the topic envelope and the SSE framing
// inside the hub's single-frame budget.
const upstreamDetailFrameHeadroom = 4096

// buildUpstreamDetail renders one page of the upstream detail page with the
// metrics of that page's rows batched in one query. An upstream that no longer
// exists is not an error: the snapshot binds nothing to it, so the requested
// section comes back empty rather than failing the topic.
func (h *Hub) buildUpstreamDetail(ctx context.Context, p UpstreamDetailParams, active ActivePayload) (any, error) {
	now := h.now()
	_, loc, err := h.opts.Zone(ctx)
	if err != nil {
		return nil, err
	}
	// Today is cut in the deployment business timezone, exactly like the KPI
	// summary day.
	dayStart, _ := summaryWindow("today", now, loc)
	snap := h.affinitySnapshotFor(ctx, now, active)
	if snap == nil {
		// Without this tick's working set the membership is unknown; an empty
		// list would be a fabricated answer instead.
		return nil, errors.New("tick affinity snapshot is unavailable")
	}
	members, models := upstreamDetailMembership(snap, p.UpstreamID)
	out := UpstreamDetailPayload{
		CapturedAt: snap.capturedAt, UpstreamID: p.UpstreamID, Section: p.Section,
		Limit: p.Limit, Metrics: []UpstreamDetailMetric{},
		WorkingSetTruncated: snap.truncated,
	}
	if p.Section == "models" {
		if err := h.buildUpstreamDetailModels(ctx, p, models, now, dayStart, &out); err != nil {
			return nil, err
		}
	} else if err := h.buildUpstreamDetailConversations(ctx, p, members, now, dayStart, &out); err != nil {
		return nil, err
	}
	batch := out.Metrics
	budget := h.opts.MaxFrameBytes - upstreamDetailFrameHeadroom
	if budget < 0 {
		budget = 0
	}
	// Rows are bounded by limit; the metric batch can still exceed the frame
	// budget, so drop entries from its end and count them.
	for {
		out.Truncated = len(batch) - len(out.Metrics)
		raw, err := json.Marshal(out)
		if err != nil || len(raw) <= budget || len(out.Metrics) == 0 {
			break
		}
		out.Metrics = out.Metrics[:len(out.Metrics)-1]
	}
	return out, nil
}

func (h *Hub) buildUpstreamDetailConversations(ctx context.Context, p UpstreamDetailParams, members []upstreamDetailMember, now, dayStart time.Time, out *UpstreamDetailPayload) error {
	page, hasMore := upstreamDetailPage(members, p.Limit, p.Cursor, func(m upstreamDetailMember) string { return m.key })
	out.HasMore = hasMore
	if hasMore {
		cursor := encodeUpstreamDetailCursor(p.Section, page[len(page)-1].key)
		out.NextCursor = &cursor
	}
	keys := make([]store.AffinityKey, 0, len(page))
	for _, m := range page {
		keys = append(keys, store.AffinityKey{DownstreamKeyID: m.downstream, PromptCacheKey: m.prompt})
	}
	out.Conversations = make([]UpstreamDetailConversation, 0, len(page))
	if len(page) == 0 {
		// No rows, no aggregate read: an empty page has no metrics to batch.
		return nil
	}
	usage, err := h.q.LiveUpstreamConversations(ctx, p.UpstreamID, keys, now, dayStart)
	if err != nil {
		return err
	}
	byKey := make(map[string]store.LiveUpstreamConversationUsage, len(usage))
	for _, u := range usage {
		byKey[conversationKey(&u.DownstreamKeyID, &u.PromptCacheKey, "")] = u
	}
	rows := make([]UpstreamDetailConversation, 0, len(page))
	for _, m := range page {
		downstream, prompt := m.downstream, m.prompt
		u := byKey[m.key]
		rows = append(rows, UpstreamDetailConversation{
			Key: m.key, DownstreamKeyID: &downstream, PromptCacheKey: &prompt, Models: m.models,
			Requests: u.Requests, SuccessRequests: u.SuccessRequests, FailureRequests: u.FailureRequests,
			TotalTokens: u.TotalTokens, CachedInputTokens: u.CachedInputTokens, CostUSD: u.CostUSD, LastAt: u.LastAt,
		})
		// A row with no call to this upstream keeps null figures instead of a
		// fabricated zero.
		out.Metrics = append(out.Metrics, UpstreamDetailMetric{
			Scope: "conversation", Key: m.key,
			M5: upstreamDetailMetricWindow(u.M5), Today: upstreamDetailMetricWindow(u.Today),
		})
	}
	out.Conversations = rows
	return nil
}

func (h *Hub) buildUpstreamDetailModels(ctx context.Context, p UpstreamDetailParams, models []string, now, dayStart time.Time, out *UpstreamDetailPayload) error {
	page, hasMore := upstreamDetailPage(models, p.Limit, p.Cursor, func(m string) string { return m })
	out.HasMore = hasMore
	if hasMore {
		cursor := encodeUpstreamDetailCursor(p.Section, page[len(page)-1])
		out.NextCursor = &cursor
	}
	out.Models = make([]UpstreamDetailModel, 0, len(page))
	if len(page) == 0 {
		// No rows, no aggregate read: an empty page has no metrics to batch.
		return nil
	}
	usage, err := h.q.LiveUpstreamModels(ctx, p.UpstreamID, page, now, dayStart)
	if err != nil {
		return err
	}
	byModel := make(map[string]store.LiveUpstreamModelUsage, len(usage))
	for _, u := range usage {
		byModel[u.Model] = u
	}
	rows := make([]UpstreamDetailModel, 0, len(page))
	for _, model := range page {
		u := byModel[model]
		rows = append(rows, UpstreamDetailModel{
			Model: model, Requests: u.Requests, TotalTokens: u.TotalTokens,
			CachedInputTokens: u.CachedInputTokens, CostUSD: u.CostUSD, LastAt: u.LastAt,
		})
		out.Metrics = append(out.Metrics, UpstreamDetailMetric{
			Scope: "model", Key: model,
			M5: upstreamDetailMetricWindow(u.M5), Today: upstreamDetailMetricWindow(u.Today),
		})
	}
	out.Models = rows
	return nil
}

// upstreamDetailPage takes the first limit keys after the cursor. has_more
// reports that the section held more keys than the page, so the last page
// carries has_more false and a null next_cursor.
func upstreamDetailPage[T any](items []T, limit int, after *string, key func(T) string) ([]T, bool) {
	start := ""
	if after != nil {
		start = *after
	}
	page := make([]T, 0, limit)
	hasMore := false
	for _, item := range items {
		if key(item) <= start {
			continue
		}
		if len(page) == limit {
			hasMore = true
			break
		}
		page = append(page, item)
	}
	return page, hasMore
}

func upstreamDetailMetricWindow(w store.LiveUpstreamLatency) UpstreamDetailMetricWindow {
	return UpstreamDetailMetricWindow{
		TTFTAvgMS: w.TTFTAvgMS, TTFTP95MS: w.TTFTP95MS,
		TTFBAvgMS: w.TTFBAvgMS, TTFBP95MS: w.TTFBP95MS,
		DurationAvgMS: w.DurationAvgMS, DurationP95MS: w.DurationP95MS,
	}
}
