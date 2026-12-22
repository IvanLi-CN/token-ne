package live

import (
	"context"
	"sort"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

// SessionOMP is the client metadata block of a durable conversation. It is
// present only when an OMP plugin report has been merged into the row.
type SessionOMP struct {
	SessionID        string     `json:"session_id"`
	Title            *string    `json:"title"`
	TitleSource      *string    `json:"title_source"`
	Cwd              *string    `json:"cwd"`
	ProjectLabel     *string    `json:"project_label"`
	ParentSession    *string    `json:"parent_session"`
	ForkTrigger      *string    `json:"fork_trigger"`
	AgentKind        *string    `json:"agent_kind"`
	AgentName        *string    `json:"agent_name"`
	Model            *string    `json:"model"`
	Provider         *string    `json:"provider"`
	ThinkingLevel    *string    `json:"thinking_level"`
	Status           string     `json:"status"`
	StartedAt        *time.Time `json:"started_at"`
	EndedAt          *time.Time `json:"ended_at"`
	PluginReportedAt *time.Time `json:"plugin_reported_at"`
}

// SessionCard is one durable conversation in the live.sessions payload. It is
// deliberately shaped like Conversation (the working-set card) plus the
// persistence fields, so the existing card renders both.
type SessionCard struct {
	Key                 string                 `json:"key"`
	DownstreamKeyID     *string                `json:"downstream_key_id"`
	PromptCacheKey      *string                `json:"prompt_cache_key"`
	SessionKey          string                 `json:"session_key"`
	Source              string                 `json:"source"`
	Title               *string                `json:"title"`
	TitleSource         *string                `json:"title_source"`
	Cwd                 *string                `json:"cwd"`
	ProjectLabel        *string                `json:"project_label"`
	Models              []string               `json:"models"`
	Model               *string                `json:"model"`
	Provider            *string                `json:"provider"`
	ThinkingLevel       *string                `json:"thinking_level"`
	Status              string                 `json:"status"`
	StatusInferred      bool                   `json:"status_inferred"`
	ClientName          *string                `json:"client_name"`
	ClientVersion       *string                `json:"client_version"`
	OMP                 *SessionOMP            `json:"omp"`
	Requests            int64                  `json:"requests"`
	SuccessRequests     int64                  `json:"success_requests"`
	FailureRequests     int64                  `json:"failure_requests"`
	CostKnownRequests   int64                  `json:"cost_known_requests"`
	CostUnknownRequests int64                  `json:"cost_unknown_requests"`
	TotalTokens         int64                  `json:"total_tokens"`
	InputTokens         int64                  `json:"input_tokens"`
	CachedInputTokens   int64                  `json:"cached_input_tokens"`
	CacheWriteTokens    int64                  `json:"cache_write_tokens"`
	OutputTokens        int64                  `json:"output_tokens"`
	ReasoningTokens     int64                  `json:"reasoning_tokens"`
	CostUSD             *float64               `json:"cost_usd"`
	FirstAt             *time.Time             `json:"first_at"`
	LastAt              *time.Time             `json:"last_at"`
	StartedAt           *time.Time             `json:"started_at"`
	EndedAt             *time.Time             `json:"ended_at"`
	PluginReportedAt    *time.Time             `json:"plugin_reported_at"`
	Affinity            []ConversationAffinity `json:"affinity"`
}

// SessionsPayload is the durable conversation list frame.
type SessionsPayload struct {
	CapturedAt    time.Time     `json:"captured_at"`
	Conversations []SessionCard `json:"conversations"`
	HasMore       bool          `json:"has_more"`
	NextCursor    *string       `json:"next_cursor,omitempty"`
}

func (h *Hub) buildSessions(ctx context.Context, p SessionsParams, active ActivePayload) (any, error) {
	now := h.now()
	filter := store.ConversationFilter{From: p.From, To: p.To, Sort: p.Sort, Limit: p.Limit}
	if len(p.Status) > 0 {
		filter.Statuses = append([]string(nil), p.Status...)
	}
	if p.Source != nil {
		filter.Source = *p.Source
	}
	if p.Model != nil {
		filter.Model = *p.Model
	}
	if p.Query != nil {
		filter.Query = *p.Query
	}
	if p.Cursor != nil {
		filter.Cursor = *p.Cursor
	}
	page, err := h.q.Conversations(ctx, filter)
	if err != nil {
		return nil, err
	}
	// Affinity is auxiliary. Reuse the tick's working-set snapshot for keys it
	// already covers so both topics agree on the same captured_at; durable keys
	// outside the working set fall back to one bounded query. A failed snapshot
	// or fallback degrades every card to affinity: null (unknown).
	snap := h.affinitySnapshotFor(ctx, now, active)
	affinityAvailable := snap != nil
	states := map[store.AffinityKey]store.AffinitySnapshotKey{}
	names := map[string]string{}
	if snap != nil {
		for key, state := range snap.states {
			states[key] = state
		}
		for id, name := range snap.names {
			names[id] = name
		}
		missing := make([]store.AffinityKey, 0)
		seen := map[store.AffinityKey]bool{}
		for _, c := range page.Conversations {
			key := store.AffinityKey{DownstreamKeyID: c.DownstreamKeyID, PromptCacheKey: c.SessionKey}
			if _, ok := states[key]; ok || seen[key] {
				continue
			}
			seen[key] = true
			missing = append(missing, key)
		}
		if len(missing) > 0 {
			loaded, err := h.q.AffinityStatesFor(ctx, missing)
			if err != nil {
				affinityAvailable = false
			} else {
				for key, state := range loaded {
					states[key] = state
				}
			}
		}
	}
	cards := make([]SessionCard, 0, len(page.Conversations))
	for _, c := range page.Conversations {
		models := c.Models
		if len(models) == 0 && c.Model != nil && *c.Model != "" {
			models = []string{*c.Model}
		}
		if models == nil {
			models = []string{}
		}
		first := c.FirstRequestAt
		if first == nil {
			first = c.StartedAt
		}
		last := c.LastActivityAt
		if last == nil {
			last = c.LastRequestAt
		}
		var omp *SessionOMP
		if c.Source == "omp" && c.OmpSessionID != nil {
			omp = &SessionOMP{
				SessionID: *c.OmpSessionID, Title: c.Title, TitleSource: c.TitleSource,
				Cwd: c.Cwd, ProjectLabel: c.ProjectLabel, ParentSession: c.ParentSession,
				ForkTrigger: c.ForkTrigger, AgentKind: c.AgentKind, AgentName: c.AgentName,
				Model: c.Model, Provider: c.Provider, ThinkingLevel: c.ThinkingLevel,
				Status: c.Status, StartedAt: c.StartedAt, EndedAt: c.EndedAt,
				PluginReportedAt: c.PluginReportedAt,
			}
		}
		var affinity []ConversationAffinity
		if affinityAvailable {
			state := states[store.AffinityKey{DownstreamKeyID: c.DownstreamKeyID, PromptCacheKey: c.SessionKey}]
			affinity = make([]ConversationAffinity, 0, len(models))
			sorted := append([]string(nil), models...)
			sort.Strings(sorted)
			for _, model := range sorted {
				// Durable rows carry no per-attempt affinity source, so switch
				// state is intentionally unknown instead of derived from zero values.
				affinity = append(affinity, conversationAffinity(model, state, nil, names))
			}
		}
		downstream := c.DownstreamKeyID
		prompt := c.SessionKey
		cards = append(cards, SessionCard{
			Key:             "ck:" + c.DownstreamKeyID + ":" + c.SessionKey,
			DownstreamKeyID: &downstream, PromptCacheKey: &prompt, SessionKey: c.SessionKey,
			Source: c.Source, Title: c.Title, TitleSource: c.TitleSource, Cwd: c.Cwd,
			ProjectLabel: c.ProjectLabel, Models: models, Model: c.Model, Provider: c.Provider,
			ThinkingLevel: c.ThinkingLevel, Status: c.Status, StatusInferred: omp == nil,
			ClientName: c.ClientName, ClientVersion: c.ClientVersion, OMP: omp,
			Requests: c.Requests, SuccessRequests: c.SuccessRequests, FailureRequests: c.FailureRequests,
			CostKnownRequests: c.CostKnownRequests, CostUnknownRequests: c.CostUnknownRequests,
			TotalTokens: c.TotalTokens, InputTokens: c.InputTokens, CachedInputTokens: c.CachedInputTokens,
			CacheWriteTokens: c.CacheWriteTokens, OutputTokens: c.OutputTokens, ReasoningTokens: c.ReasoningTokens,
			CostUSD: c.CostUSD, FirstAt: first, LastAt: last, StartedAt: c.StartedAt, EndedAt: c.EndedAt,
			PluginReportedAt: c.PluginReportedAt, Affinity: affinity,
		})
	}
	captured := h.affinityCapturedAt(now)
	if snap != nil {
		captured = snap.capturedAt
	}
	out := SessionsPayload{CapturedAt: captured, Conversations: cards, HasMore: page.NextCursor != ""}
	if page.NextCursor != "" {
		cursor := page.NextCursor
		out.NextCursor = &cursor
	}
	return out, nil
}
