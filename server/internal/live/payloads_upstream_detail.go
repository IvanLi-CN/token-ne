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
// page. Membership comes from the selected Live statistics window and every
// counter counts only calls that actually landed on the page's upstream.
type UpstreamDetailConversation struct {
	Key                     string     `json:"key"`
	DownstreamKeyID         *string    `json:"downstream_key_id"`
	PromptCacheKey          *string    `json:"prompt_cache_key"`
	Models                  []string   `json:"models"`
	Requests                int64      `json:"requests"`
	SuccessRequests         int64      `json:"success_requests"`
	FailureRequests         int64      `json:"failure_requests"`
	TotalTokens             int64      `json:"total_tokens"`
	CachedInputTokens       int64      `json:"cached_input_tokens"`
	CachedInputTokensPaired int64      `json:"cached_input_tokens_paired"`
	InputTokensPaired       int64      `json:"input_tokens_paired"`
	CostUSD                 *float64   `json:"cost_usd"`
	CostKnownRequests       int64      `json:"cost_known_requests"`
	FirstAt                 *time.Time `json:"first_at,omitempty"`
	LastAt                  *time.Time `json:"last_at"`
}

// UpstreamDetailModel is one model row of an upstream detail page.
type UpstreamDetailModel struct {
	Model                   string     `json:"model"`
	Requests                int64      `json:"requests"`
	TotalTokens             int64      `json:"total_tokens"`
	CachedInputTokens       int64      `json:"cached_input_tokens"`
	CachedInputTokensPaired int64      `json:"cached_input_tokens_paired"`
	InputTokensPaired       int64      `json:"input_tokens_paired"`
	CostUSD                 *float64   `json:"cost_usd"`
	CostKnownRequests       int64      `json:"cost_known_requests"`
	LastAt                  *time.Time `json:"last_at"`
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
// scope and key. M5 is fixed to the last five minutes; Window follows the
// selected Live statistics window.
type UpstreamDetailMetric struct {
	Scope  string                     `json:"scope"`
	Key    string                     `json:"key"`
	M5     UpstreamDetailMetricWindow `json:"m5"`
	Window UpstreamDetailMetricWindow `json:"window"`
}

// UpstreamDetailPayload is one page of an upstream detail page. Only the
// requested section carries rows; metrics covers that page's rows in one batch
// and drops from its end into Truncated when the frame budget is exceeded.
type UpstreamDetailPayload struct {
	CapturedAt      time.Time                    `json:"captured_at"`
	UpstreamID      string                       `json:"upstream_id"`
	Section         string                       `json:"section"`
	Window          string                       `json:"window"`
	Limit           int                          `json:"limit"`
	NextCursor      *string                      `json:"next_cursor"`
	HasMore         bool                         `json:"has_more"`
	Truncated       int                          `json:"truncated"`
	WindowTruncated bool                         `json:"window_truncated"`
	Conversations   []UpstreamDetailConversation `json:"conversations,omitempty"`
	Models          []UpstreamDetailModel        `json:"models,omitempty"`
	Metrics         []UpstreamDetailMetric       `json:"metrics"`
}

// upstreamDetailCursor is the opaque per-section page cursor: the section it
// belongs to and the last key of the previous page.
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

func conversationDisplayKey(downstream, prompt string) string {
	return "ck:" + downstream + ":" + prompt
}

// upstreamDetailMember is one working-set conversation that targets the
// requested upstream. It is unioned with the selected-window rows so a bound
// conversation with no terminal call in the window may still appear with zero
// counters (REQ-LIVE-028 allows this) while the window still drives membership.
type upstreamDetailMember struct {
	key        string
	downstream string
	prompt     string
	models     []string
}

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

const maxUpstreamDetailMembers = 2000

// upstreamDetailFrameHeadroom keeps the topic envelope and the SSE framing
// inside the hub's single-frame budget.
const upstreamDetailFrameHeadroom = 4096

// buildUpstreamDetail renders one page of the upstream detail page with the
// metrics of that page's rows batched in one query. Membership and row totals
// follow the selected window and are anchored to the requested upstream.
func (h *Hub) buildUpstreamDetail(ctx context.Context, p UpstreamDetailParams, active ActivePayload) (any, error) {
	now := h.buildTime(ctx)
	r := resolveWindow(p.Window, now)
	snap := h.affinitySnapshotFor(ctx, now, active)
	if snap == nil {
		return nil, errors.New("tick affinity snapshot is unavailable")
	}
	captured := h.affinityCapturedAt(now)
	captured = snap.capturedAt
	snapshotMembers, snapshotModels := upstreamDetailMembership(snap, p.UpstreamID)
	out := UpstreamDetailPayload{
		CapturedAt: captured, UpstreamID: p.UpstreamID, Section: p.Section,
		Window: r.Name, Limit: p.Limit, Metrics: []UpstreamDetailMetric{},
		WindowTruncated: snap.truncated,
	}
	if p.Section == "models" {
		if err := h.buildUpstreamDetailModels(ctx, p, r, now, snapshotModels, &out); err != nil {
			return nil, err
		}
	} else if err := h.buildUpstreamDetailConversations(ctx, p, r, now, snapshotMembers, &out); err != nil {
		return nil, err
	}
	batch := out.Metrics
	budget := h.opts.MaxFrameBytes - upstreamDetailFrameHeadroom
	if budget < 0 {
		budget = 0
	}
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

func (h *Hub) buildUpstreamDetailConversations(ctx context.Context, p UpstreamDetailParams, r windowRange, now time.Time, snapshot []upstreamDetailMember, out *UpstreamDetailPayload) error {
	rows, moreWindow, err := h.q.LiveUpstreamConversationPage(ctx, p.UpstreamID, r.From, r.To, now, "", "", maxUpstreamDetailMembers)
	if err != nil {
		return err
	}
	out.WindowTruncated = out.WindowTruncated || moreWindow
	byKey := make(map[string]store.UpstreamConversationRow, len(rows))
	for _, row := range rows {
		if row.DownstreamKeyID == "" {
			continue
		}
		rawPrompt := row.PromptCacheKey
		prompt, ok := normalizedPromptKey(&rawPrompt)
		if !ok {
			continue
		}
		row.PromptCacheKey = prompt
		displayKey := conversationDisplayKey(row.DownstreamKeyID, prompt)
		if existing, ok := byKey[displayKey]; ok {
			existing = mergeUpstreamConversationRow(existing, row)
			byKey[displayKey] = existing
		} else {
			byKey[displayKey] = row
		}
	}
	memberByKey := make(map[string]upstreamDetailMember, len(snapshot)+len(rows))
	for _, member := range snapshot {
		memberByKey[member.key] = member
	}
	for key, row := range byKey {
		member := memberByKey[key]
		member.key, member.downstream, member.prompt = key, row.DownstreamKeyID, row.PromptCacheKey
		if len(member.models) == 0 {
			member.models = row.Models
		}
		memberByKey[key] = member
	}
	members := make([]upstreamDetailMember, 0, len(memberByKey))
	for _, member := range memberByKey {
		members = append(members, member)
	}
	sort.Slice(members, func(i, j int) bool { return members[i].key < members[j].key })
	start := 0
	if p.Cursor != nil {
		start = sort.Search(len(members), func(i int) bool { return members[i].key > *p.Cursor })
	}
	end := start + p.Limit
	if end > len(members) {
		end = len(members)
	}
	page := members[start:end]
	out.HasMore = end < len(members)
	if out.HasMore && len(page) > 0 {
		cursor := encodeUpstreamDetailCursor(p.Section, page[len(page)-1].key)
		out.NextCursor = &cursor
	}
	out.Conversations = make([]UpstreamDetailConversation, 0, len(page))
	keys := make([]store.AffinityKey, 0, len(page))
	keyByDisplay := make(map[string]store.AffinityKey, len(page))
	for _, member := range page {
		downstream, prompt := member.downstream, member.prompt
		row, ok := byKey[member.key]
		models := member.models
		if len(models) == 0 && ok {
			models = row.Models
		}
		if models == nil {
			models = []string{}
		}
		conversation := UpstreamDetailConversation{
			Key: member.key, DownstreamKeyID: &downstream, PromptCacheKey: &prompt, Models: models,
		}
		if ok {
			conversation.Requests = row.Requests
			conversation.SuccessRequests = row.SuccessRequests
			conversation.FailureRequests = row.FailureRequests
			conversation.TotalTokens = row.TotalTokens
			conversation.CachedInputTokens = row.CachedInputTokens
			conversation.CachedInputTokensPaired = row.CachedInputTokensPaired
			conversation.InputTokensPaired = row.InputTokensPaired
			conversation.CostUSD = row.CostUSD
			conversation.CostKnownRequests = row.CostKnownRequests
			conversation.FirstAt = row.FirstOccurredAt
			conversation.LastAt = row.LastOccurredAt
		}
		out.Conversations = append(out.Conversations, conversation)
		key := store.AffinityKey{DownstreamKeyID: downstream, PromptCacheKey: prompt}
		keys = append(keys, key)
		keyByDisplay[member.key] = key
	}
	if len(page) == 0 {
		return nil
	}
	latency, err := h.q.LiveUpstreamConversationLatency(ctx, p.UpstreamID, keys, r.From, r.To, now)
	if err != nil {
		return err
	}
	for _, row := range out.Conversations {
		key := keyByDisplay[row.Key]
		pair := latency[key]
		out.Metrics = append(out.Metrics, UpstreamDetailMetric{
			Scope: "conversation", Key: row.Key,
			M5: upstreamDetailMetricWindow(pair.M5), Window: upstreamDetailMetricWindow(pair.Window),
		})
	}
	return nil
}

func mergeUpstreamConversationRow(a, b store.UpstreamConversationRow) store.UpstreamConversationRow {
	a.Models = mergeStrings(a.Models, b.Models)
	a.Requests += b.Requests
	a.SuccessRequests += b.SuccessRequests
	a.FailureRequests += b.FailureRequests
	a.TotalTokens += b.TotalTokens
	a.CachedInputTokens += b.CachedInputTokens
	a.CachedInputTokensPaired += b.CachedInputTokensPaired
	a.InputTokensPaired += b.InputTokensPaired
	a.CostKnownRequests += b.CostKnownRequests
	if b.CostUSD != nil {
		if a.CostUSD == nil {
			a.CostUSD = new(float64)
		}
		*a.CostUSD += *b.CostUSD
	}
	a.FirstOccurredAt = earlierTime(a.FirstOccurredAt, b.FirstOccurredAt)
	a.LastOccurredAt = laterTime(a.LastOccurredAt, b.LastOccurredAt)
	return a
}

func mergeStrings(a, b []string) []string {
	if len(b) == 0 {
		return a
	}
	set := make(map[string]struct{}, len(a)+len(b))
	for _, value := range a {
		set[value] = struct{}{}
	}
	for _, value := range b {
		set[value] = struct{}{}
	}
	out := make([]string, 0, len(set))
	for value := range set {
		out = append(out, value)
	}
	sort.Strings(out)
	return out
}

func earlierTime(a, b *time.Time) *time.Time {
	if a == nil || (b != nil && b.Before(*a)) {
		return b
	}
	return a
}

func laterTime(a, b *time.Time) *time.Time {
	if a == nil || (b != nil && b.After(*a)) {
		return b
	}
	return a
}

func (h *Hub) buildUpstreamDetailModels(ctx context.Context, p UpstreamDetailParams, r windowRange, now time.Time, snapshotModels []string, out *UpstreamDetailPayload) error {
	rows, moreWindow, err := h.q.LiveUpstreamModelPage(ctx, p.UpstreamID, r.From, r.To, now, "", maxUpstreamDetailMembers)
	if err != nil {
		return err
	}
	out.WindowTruncated = out.WindowTruncated || moreWindow
	byModel := make(map[string]store.UpstreamModelRow, len(rows))
	modelSet := make(map[string]struct{}, len(snapshotModels)+len(rows))
	for _, model := range snapshotModels {
		modelSet[model] = struct{}{}
	}
	for _, row := range rows {
		byModel[row.Model] = row
		modelSet[row.Model] = struct{}{}
	}
	models := make([]string, 0, len(modelSet))
	for model := range modelSet {
		models = append(models, model)
	}
	sort.Strings(models)
	start := 0
	if p.Cursor != nil {
		start = sort.SearchStrings(models, *p.Cursor)
		if start < len(models) && models[start] == *p.Cursor {
			start++
		}
	}
	end := start + p.Limit
	if end > len(models) {
		end = len(models)
	}
	page := models[start:end]
	out.HasMore = end < len(models)
	if out.HasMore && len(page) > 0 {
		cursor := encodeUpstreamDetailCursor(p.Section, page[len(page)-1])
		out.NextCursor = &cursor
	}
	out.Models = make([]UpstreamDetailModel, 0, len(page))
	for _, model := range page {
		row, ok := byModel[model]
		entry := UpstreamDetailModel{Model: model}
		if ok {
			entry.Requests = row.Requests
			entry.TotalTokens = row.TotalTokens
			entry.CachedInputTokens = row.CachedInputTokens
			entry.CachedInputTokensPaired = row.CachedInputTokensPaired
			entry.InputTokensPaired = row.InputTokensPaired
			entry.CostUSD = row.CostUSD
			entry.CostKnownRequests = row.CostKnownRequests
			entry.LastAt = row.LastOccurredAt
		}
		out.Models = append(out.Models, entry)
	}
	if len(page) == 0 {
		return nil
	}
	latency, err := h.q.LiveUpstreamModelLatency(ctx, p.UpstreamID, page, r.From, r.To, now)
	if err != nil {
		return err
	}
	for _, row := range out.Models {
		pair := latency[row.Model]
		out.Metrics = append(out.Metrics, UpstreamDetailMetric{
			Scope: "model", Key: row.Model,
			M5: upstreamDetailMetricWindow(pair.M5), Window: upstreamDetailMetricWindow(pair.Window),
		})
	}
	return nil
}

func upstreamDetailMetricWindow(w store.LiveUpstreamLatency) UpstreamDetailMetricWindow {
	return UpstreamDetailMetricWindow{
		TTFTAvgMS: w.TTFTAvgMS, TTFTP95MS: w.TTFTP95MS,
		TTFBAvgMS: w.TTFBAvgMS, TTFBP95MS: w.TTFBP95MS,
		DurationAvgMS: w.DurationAvgMS, DurationP95MS: w.DurationP95MS,
	}
}
