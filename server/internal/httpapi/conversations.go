package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/IvanLi-CN/token-ne/server/internal/usage"
)

const (
	conversationReportBodyLimit = 64 << 10
	conversationReportPerMinute = 120
)

type conversationRepository interface {
	SaveConversationReport(context.Context, store.ConversationReport) error
	Conversations(context.Context, store.ConversationFilter) (store.ConversationPage, error)
	Conversation(context.Context, string, string) (store.Conversation, error)
}

// conversationReportLinkageRepository is optional so lightweight test stores
// and older implementations still serve details; the production store exposes
// staged reports for the explicit unlinked state.
type conversationReportLinkageRepository interface {
	StagedConversationReport(context.Context, string) (bool, error)
	StagedConversationReports(context.Context, []string) (map[string]bool, error)
}

// conversationAffinityRepository is the optional read surface used to attach
// the per-model effective affinity target to each conversation card. When the
// store does not implement it, affinity stays null (unknown), never fabricated.
type conversationAffinityRepository interface {
	AffinityStatesFor(context.Context, []store.AffinityKey) (map[store.AffinityKey]store.AffinitySnapshotKey, error)
	Upstreams(context.Context) ([]store.Upstream, error)
}

type reportWindow struct {
	start time.Time
	count int
}

func (a *API) allowConversationReport(keyID string, now time.Time) bool {
	a.reportMu.Lock()
	defer a.reportMu.Unlock()
	if a.reports == nil {
		a.reports = map[string]reportWindow{}
	}
	for id, window := range a.reports {
		if now.Sub(window.start) >= time.Minute {
			delete(a.reports, id)
		}
	}
	w := a.reports[keyID]
	if w.start.IsZero() || now.Sub(w.start) >= time.Minute {
		w = reportWindow{start: now}
	}
	if w.count >= conversationReportPerMinute {
		a.reports[keyID] = w
		return false
	}
	w.count++
	a.reports[keyID] = w
	return true
}

func registerConversations(m *http.ServeMux, a *API) {
	if _, ok := a.repo.(conversationRepository); !ok {
		registerUnavailable(m, a,
			"GET /api/conversations",
			"GET /api/conversations/{downstream_key_id}/{session_key}")
		m.HandleFunc("POST /api/conversation-reports", a.access("conversations:write", func(w http.ResponseWriter, r *http.Request) {
			if _, ok := systemPrincipal(r); !ok {
				fail(w, r, 403, "forbidden", "system API key required", nil)
				return
			}
			fail(w, r, 503, "storage_unavailable", "storage operation unavailable", nil)
		}))
		return
	}
	m.HandleFunc("GET /api/conversations", a.protect(a.listConversations))
	m.HandleFunc("GET /api/conversations/{downstream_key_id}/{session_key}", a.protect(a.getConversation))
	m.HandleFunc("POST /api/conversation-reports", a.access("conversations:write", a.reportConversation))
}

func (a *API) conversations() conversationRepository {
	return a.repo.(conversationRepository)
}

var conversationContentFields = map[string]bool{
	"prompt": true, "prompts": true, "response": true, "responses": true,
	"content": true, "contents": true, "body": true, "messages": true,
	"text": true, "tooloutput": true, "filecontent": true,
	"requestbody": true, "responsebody": true, "completion": true,
}

func normalizeMetadataKey(key string) string {
	var b strings.Builder
	for _, r := range key {
		if r == '_' || r == '-' || unicode.IsSpace(r) {
			continue
		}
		b.WriteRune(unicode.ToLower(r))
	}
	return b.String()
}

func reportString(raw map[string]json.RawMessage, key string, max int) (*string, error) {
	value, ok := raw[key]
	if !ok || string(value) == "null" {
		return nil, nil
	}
	var s string
	if err := json.Unmarshal(value, &s); err != nil {
		return nil, &store.FieldError{Path: key, Reason: "must be a string"}
	}
	s = strings.TrimSpace(s)
	if len([]rune(s)) > max {
		return nil, &store.FieldError{Path: key, Reason: "is too long"}
	}
	if hasControl(s) {
		return nil, &store.FieldError{Path: key, Reason: "must not contain control characters"}
	}
	if s == "" {
		return nil, nil
	}
	return &s, nil
}

func hasControl(s string) bool {
	return strings.ContainsFunc(s, unicode.IsControl)
}

func validateMetadataContent(value any, path string) *store.FieldError {
	switch typed := value.(type) {
	case map[string]any:
		for key, child := range typed {
			if conversationContentFields[normalizeMetadataKey(key)] {
				return &store.FieldError{Path: path + "." + key, Reason: "content fields are not accepted; reports are metadata only"}
			}
			if field := validateMetadataContent(child, path+"."+key); field != nil {
				return field
			}
		}
	case []any:
		for i, child := range typed {
			if field := validateMetadataContent(child, fmt.Sprintf("%s[%d]", path, i)); field != nil {
				return field
			}
		}
	}
	return nil
}

// validateJSONNoDuplicateKeys rejects duplicate object keys before the body is
// collapsed into maps. Otherwise a later benign duplicate could hide an earlier
// content field from the privacy check while the raw bytes still get stored.
func validateJSONNoDuplicateKeys(data []byte) error {
	return walkJSONNoDuplicateKeys(json.NewDecoder(bytes.NewReader(data)), "body")
}

func walkJSONNoDuplicateKeys(dec *json.Decoder, path string) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	delim, ok := tok.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		seen := make(map[string]struct{})
		for dec.More() {
			keyTok, err := dec.Token()
			if err != nil {
				return err
			}
			key, ok := keyTok.(string)
			if !ok {
				return &store.FieldError{Path: path, Reason: "must be a JSON object"}
			}
			if _, duplicate := seen[key]; duplicate {
				return &store.FieldError{Path: path + "." + key, Reason: "must not contain duplicate keys"}
			}
			seen[key] = struct{}{}
			if err := walkJSONNoDuplicateKeys(dec, path+"."+key); err != nil {
				return err
			}
		}
		_, err = dec.Token()
		return err
	case '[':
		for i := 0; dec.More(); i++ {
			if err := walkJSONNoDuplicateKeys(dec, fmt.Sprintf("%s[%d]", path, i)); err != nil {
				return err
			}
		}
		_, err = dec.Token()
		return err
	default:
		return &store.FieldError{Path: path, Reason: "must be a JSON object"}
	}
}

func reportTime(raw map[string]json.RawMessage, key string) (*time.Time, error) {
	value, ok := raw[key]
	if !ok || string(value) == "null" {
		return nil, nil
	}
	var t time.Time
	if err := json.Unmarshal(value, &t); err != nil {
		return nil, &store.FieldError{Path: key, Reason: "must be an RFC3339 timestamp"}
	}
	u := t.UTC()
	return &u, nil
}

func reportEnum(raw map[string]json.RawMessage, key string, allowed ...string) (*string, error) {
	s, err := reportString(raw, key, 64)
	if err != nil || s == nil {
		return s, err
	}
	for _, a := range allowed {
		if *s == a {
			return s, nil
		}
	}
	return nil, &store.FieldError{Path: key, Reason: "must be one of " + strings.Join(allowed, ", ")}
}

func decodeConversationReport(r *http.Request) (store.ConversationReport, error) {
	var out store.ConversationReport
	body, err := io.ReadAll(http.MaxBytesReader(nil, r.Body, conversationReportBodyLimit))
	if err != nil {
		return out, err
	}
	var raw map[string]json.RawMessage
	if err = validateJSONNoDuplicateKeys(body); err != nil {
		return out, err
	}
	if err = json.Unmarshal(body, &raw); err != nil {
		var typeErr *json.UnmarshalTypeError
		if errors.As(err, &typeErr) {
			return out, &store.FieldError{Path: "body", Reason: "must be a JSON object"}
		}
		return out, err
	}
	if raw == nil {
		return out, &store.FieldError{Path: "body", Reason: "must be a JSON object"}
	}
	for key := range raw {
		if conversationContentFields[normalizeMetadataKey(key)] {
			return out, &store.FieldError{Path: key, Reason: "content fields are not accepted; reports are metadata only"}
		}
	}
	idRaw, ok := raw["omp_session_id"]
	if !ok {
		return out, &store.FieldError{Path: "omp_session_id", Reason: "is required"}
	}
	if err = json.Unmarshal(idRaw, &out.OmpSessionID); err != nil {
		return out, &store.FieldError{Path: "omp_session_id", Reason: "must be a string"}
	}
	out.OmpSessionID = strings.TrimSpace(out.OmpSessionID)
	if !usage.CanonicalUUID(out.OmpSessionID, false) {
		return out, &store.FieldError{Path: "omp_session_id", Reason: "must be a canonical UUID"}
	}
	if out.ClientName, err = reportString(raw, "client_name", 128); err != nil {
		return out, err
	}
	if out.ClientVersion, err = reportString(raw, "client_version", 128); err != nil {
		return out, err
	}
	if out.Title, err = reportString(raw, "title", 512); err != nil {
		return out, err
	}
	if out.TitleSource, err = reportEnum(raw, "title_source", "user", "auto"); err != nil {
		return out, err
	}
	if out.Cwd, err = reportString(raw, "cwd", 1024); err != nil {
		return out, err
	}
	if out.ProjectLabel, err = reportString(raw, "project_label", 256); err != nil {
		return out, err
	}
	if out.ParentSession, err = reportString(raw, "parent_session", 256); err != nil {
		return out, err
	}
	if out.ForkTrigger, err = reportString(raw, "fork_trigger", 256); err != nil {
		return out, err
	}
	if out.AgentKind, err = reportEnum(raw, "agent_kind", "main", "sub"); err != nil {
		return out, err
	}
	if out.AgentName, err = reportString(raw, "agent_name", 128); err != nil {
		return out, err
	}
	if out.Model, err = reportString(raw, "model", 256); err != nil {
		return out, err
	}
	if out.Provider, err = reportString(raw, "provider", 256); err != nil {
		return out, err
	}
	if out.ThinkingLevel, err = reportString(raw, "thinking_level", 64); err != nil {
		return out, err
	}
	status, err := reportEnum(raw, "status", "active", "idle", "ended")
	if err != nil {
		return out, err
	}
	if status != nil {
		out.Status = *status
	} else {
		out.Status = "active"
	}
	if out.StartedAt, err = reportTime(raw, "started_at"); err != nil {
		return out, err
	}
	if out.LastActivityAt, err = reportTime(raw, "last_activity_at"); err != nil {
		return out, err
	}
	if out.EndedAt, err = reportTime(raw, "ended_at"); err != nil {
		return out, err
	}
	if meta, ok := raw["metadata"]; ok && string(meta) != "null" {
		var obj map[string]any
		if err = json.Unmarshal(meta, &obj); err != nil || obj == nil {
			return out, &store.FieldError{Path: "metadata", Reason: "must be a JSON object"}
		}
		if field := validateMetadataContent(obj, "metadata"); field != nil {
			return out, field
		}
		out.Metadata = append(json.RawMessage(nil), meta...)
	} else {
		out.Metadata = json.RawMessage("{}")
	}
	return out, nil
}

func (a *API) reportConversation(w http.ResponseWriter, r *http.Request) {
	key, ok := systemPrincipal(r)
	if !ok {
		fail(w, r, 403, "forbidden", "system API key required", nil)
		return
	}
	if !a.allowConversationReport(key.ID, time.Now().UTC()) {
		w.Header().Set("Retry-After", "60")
		fail(w, r, 429, "rate_limited", "too many conversation reports", nil)
		return
	}
	report, err := decodeConversationReport(r)
	if err != nil {
		var field *store.FieldError
		if errors.As(err, &field) {
			fail(w, r, 422, "validation_failed", "invalid conversation report", detail(field.Path, field.Reason))
			return
		}
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			fail(w, r, 413, "payload_too_large", "conversation report exceeds the size limit", nil)
			return
		}
		fail(w, r, 400, "malformed_request", "conversation report is not valid JSON", nil)
		return
	}
	if err := a.conversations().SaveConversationReport(r.Context(), report); err != nil {
		storageError(w, r, err, "")
		return
	}
	writeJSON(w, 202, map[string]any{"accepted": true})
}

func conversationFilterFromQuery(r *http.Request) (store.ConversationFilter, *store.FieldError) {
	q := r.URL.Query()
	f := store.ConversationFilter{Sort: "last_activity", Limit: 20}
	if raw := q.Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || (n != 20 && n != 50 && n != 100) {
			return f, &store.FieldError{Path: "limit", Reason: "must be 20, 50 or 100"}
		}
		f.Limit = n
	}
	switch sort := q.Get("sort"); sort {
	case "":
	case "last_activity", "cost", "tokens", "created_at":
		f.Sort = sort
	default:
		return f, &store.FieldError{Path: "sort", Reason: "must be last_activity, cost, tokens or created_at"}
	}
	if raw := strings.TrimSpace(q.Get("status")); raw != "" {
		for _, item := range strings.Split(raw, ",") {
			item = strings.TrimSpace(item)
			switch item {
			case "active", "idle", "ended", "unknown":
				f.Statuses = append(f.Statuses, item)
			default:
				return f, &store.FieldError{Path: "status", Reason: "must be active, idle, ended or unknown"}
			}
		}
	}
	if raw := strings.TrimSpace(q.Get("source")); raw != "" {
		if raw != "gateway" && raw != "omp" {
			return f, &store.FieldError{Path: "source", Reason: "must be gateway or omp"}
		}
		f.Source = raw
	}
	f.Model = strings.TrimSpace(q.Get("model"))
	if hasControl(f.Model) {
		return f, &store.FieldError{Path: "model", Reason: "must not contain control characters"}
	}
	f.Query = strings.TrimSpace(q.Get("q"))
	if hasControl(f.Query) {
		return f, &store.FieldError{Path: "q", Reason: "must not contain control characters"}
	}
	for _, item := range []struct {
		key string
		dst **time.Time
	}{
		{"from", &f.From}, {"to", &f.To},
	} {
		if raw := strings.TrimSpace(q.Get(item.key)); raw != "" {
			t, err := time.Parse(time.RFC3339, raw)
			if err != nil {
				return f, &store.FieldError{Path: item.key, Reason: "must be an RFC3339 timestamp"}
			}
			u := t.UTC()
			*item.dst = &u
		}
	}
	f.Cursor = q.Get("cursor")
	return f, nil
}

type conversationAffinityView struct {
	Model                 string  `json:"model"`
	EffectiveUpstreamID   *string `json:"effective_upstream_id"`
	EffectiveUpstreamName *string `json:"effective_upstream_name"`
	Source                string  `json:"source"`
	Generation            *int64  `json:"generation"`
}

type conversationOMPView struct {
	SessionID        string          `json:"session_id"`
	Title            *string         `json:"title"`
	TitleSource      *string         `json:"title_source"`
	Cwd              *string         `json:"cwd"`
	ProjectLabel     *string         `json:"project_label"`
	ParentSession    *string         `json:"parent_session"`
	ForkTrigger      *string         `json:"fork_trigger"`
	AgentKind        *string         `json:"agent_kind"`
	AgentName        *string         `json:"agent_name"`
	Model            *string         `json:"model"`
	Provider         *string         `json:"provider"`
	ThinkingLevel    *string         `json:"thinking_level"`
	Status           string          `json:"status"`
	StartedAt        *time.Time      `json:"started_at"`
	EndedAt          *time.Time      `json:"ended_at"`
	PluginReportedAt *time.Time      `json:"plugin_reported_at"`
	Metadata         json.RawMessage `json:"metadata"`
}

type conversationView struct {
	Key                 string                     `json:"key"`
	DownstreamKeyID     string                     `json:"downstream_key_id"`
	PromptCacheKey      string                     `json:"prompt_cache_key"`
	SessionKey          string                     `json:"session_key"`
	Source              string                     `json:"source"`
	Title               *string                    `json:"title"`
	TitleSource         *string                    `json:"title_source"`
	Cwd                 *string                    `json:"cwd"`
	ProjectLabel        *string                    `json:"project_label"`
	Models              []string                   `json:"models"`
	Model               *string                    `json:"model"`
	Provider            *string                    `json:"provider"`
	ThinkingLevel       *string                    `json:"thinking_level"`
	Status              string                     `json:"status"`
	StatusInferred      bool                       `json:"status_inferred"`
	ClientName          *string                    `json:"client_name"`
	ClientVersion       *string                    `json:"client_version"`
	OMP                 *conversationOMPView       `json:"omp"`
	Requests            int64                      `json:"requests"`
	SuccessRequests     int64                      `json:"success_requests"`
	FailureRequests     int64                      `json:"failure_requests"`
	CostKnownRequests   int64                      `json:"cost_known_requests"`
	CostUnknownRequests int64                      `json:"cost_unknown_requests"`
	TotalTokens         int64                      `json:"total_tokens"`
	InputTokens         int64                      `json:"input_tokens"`
	CachedInputTokens   int64                      `json:"cached_input_tokens"`
	CacheWriteTokens    int64                      `json:"cache_write_tokens"`
	OutputTokens        int64                      `json:"output_tokens"`
	ReasoningTokens     int64                      `json:"reasoning_tokens"`
	CostUSD             *float64                   `json:"cost_usd"`
	FirstAt             *time.Time                 `json:"first_at"`
	LastAt              *time.Time                 `json:"last_at"`
	StartedAt           *time.Time                 `json:"started_at"`
	EndedAt             *time.Time                 `json:"ended_at"`
	PluginReportedAt    *time.Time                 `json:"plugin_reported_at"`
	Metadata            json.RawMessage            `json:"metadata"`
	MetadataLinkage     string                     `json:"metadata_linkage,omitempty"`
	Affinity            []conversationAffinityView `json:"affinity"`
}

func conversationViewOf(c store.Conversation) conversationView {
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
	var omp *conversationOMPView
	metadataLinkage := "none"
	if c.Source == "omp" && c.OmpSessionID != nil {
		metadataLinkage = "linked"
		omp = &conversationOMPView{
			SessionID: *c.OmpSessionID, Title: c.Title, TitleSource: c.TitleSource,
			Cwd: c.Cwd, ProjectLabel: c.ProjectLabel, ParentSession: c.ParentSession,
			ForkTrigger: c.ForkTrigger, AgentKind: c.AgentKind, AgentName: c.AgentName,
			Model: c.Model, Provider: c.Provider, ThinkingLevel: c.ThinkingLevel,
			Status: c.Status, StartedAt: c.StartedAt, EndedAt: c.EndedAt,
			PluginReportedAt: c.PluginReportedAt, Metadata: c.Metadata,
		}
	}
	return conversationView{
		Key:             "ck:" + c.DownstreamKeyID + ":" + c.SessionKey,
		DownstreamKeyID: c.DownstreamKeyID, PromptCacheKey: c.SessionKey, SessionKey: c.SessionKey,
		Source: c.Source, Title: c.Title, TitleSource: c.TitleSource, Cwd: c.Cwd,
		ProjectLabel: c.ProjectLabel, Models: models, Model: c.Model, Provider: c.Provider,
		ThinkingLevel: c.ThinkingLevel, Status: c.Status, StatusInferred: omp == nil,
		ClientName: c.ClientName, ClientVersion: c.ClientVersion, OMP: omp,
		Requests: c.Requests, SuccessRequests: c.SuccessRequests, FailureRequests: c.FailureRequests,
		CostKnownRequests: c.CostKnownRequests, CostUnknownRequests: c.CostUnknownRequests,
		TotalTokens: c.TotalTokens, InputTokens: c.InputTokens, CachedInputTokens: c.CachedInputTokens,
		CacheWriteTokens: c.CacheWriteTokens, OutputTokens: c.OutputTokens, ReasoningTokens: c.ReasoningTokens,
		CostUSD: c.CostUSD, FirstAt: first, LastAt: last, StartedAt: c.StartedAt, EndedAt: c.EndedAt,
		PluginReportedAt: c.PluginReportedAt, Metadata: c.Metadata, MetadataLinkage: metadataLinkage,
	}
}

func (a *API) conversationAffinities(ctx context.Context, list []store.Conversation) map[int][]conversationAffinityView {
	repo, ok := a.repo.(conversationAffinityRepository)
	if !ok || len(list) == 0 {
		return nil
	}
	keys := make([]store.AffinityKey, 0, len(list))
	for _, c := range list {
		keys = append(keys, store.AffinityKey{DownstreamKeyID: c.DownstreamKeyID, PromptCacheKey: c.SessionKey})
	}
	states, err := repo.AffinityStatesFor(ctx, keys)
	if err != nil {
		return nil
	}
	upstreams, err := repo.Upstreams(ctx)
	if err != nil {
		return nil
	}
	names := map[string]string{}
	for _, u := range upstreams {
		names[u.ID] = u.Name
	}
	out := make(map[int][]conversationAffinityView, len(list))
	for i, c := range list {
		models := c.Models
		if len(models) == 0 && c.Model != nil && *c.Model != "" {
			models = []string{*c.Model}
		}
		if len(models) == 0 {
			out[i] = []conversationAffinityView{}
			continue
		}
		state := states[store.AffinityKey{DownstreamKeyID: c.DownstreamKeyID, PromptCacheKey: c.SessionKey}]
		rows := make([]conversationAffinityView, 0, len(models))
		for _, model := range models {
			row := conversationAffinityView{Model: model, Source: "fresh"}
			var exact *store.AffinityBinding
			for j := range state.Exacts {
				b := &state.Exacts[j]
				if b.ResolvedModelID == model && (exact == nil || b.Generation > exact.Generation) {
					exact = b
				}
			}
			if exact == nil {
				for j := range state.Exacts {
					b := &state.Exacts[j]
					if b.RequestedModel == model && (exact == nil || b.Generation > exact.Generation) {
						exact = b
					}
				}
			}
			switch {
			case exact != nil:
				id := exact.UpstreamID
				row.EffectiveUpstreamID = &id
				if name, ok := names[id]; ok {
					row.EffectiveUpstreamName = &name
				}
				row.Source = "exact"
				if exact.Source == "manual_seed" {
					row.Source = "manual_seed"
				}
				generation := exact.Generation
				row.Generation = &generation
			case state.Fallback != nil && state.Fallback.UpstreamID != "":
				id := state.Fallback.UpstreamID
				row.EffectiveUpstreamID = &id
				if name, ok := names[id]; ok {
					row.EffectiveUpstreamName = &name
				}
				row.Source = "fallback"
			}
			rows = append(rows, row)
		}
		out[i] = rows
	}
	return out
}

func (a *API) listConversations(w http.ResponseWriter, r *http.Request) {
	filter, field := conversationFilterFromQuery(r)
	if field != nil {
		fail(w, r, 422, "validation_failed", "invalid conversation filter", detail(field.Path, field.Reason))
		return
	}
	page, err := a.conversations().Conversations(r.Context(), filter)
	if err != nil {
		var f *store.FieldError
		if errors.As(err, &f) {
			fail(w, r, 422, "validation_failed", "invalid conversation query", detail(f.Path, f.Reason))
			return
		}
		storageError(w, r, err, "")
		return
	}
	views := make([]conversationView, 0, len(page.Conversations))
	for _, c := range page.Conversations {
		views = append(views, conversationViewOf(c))
	}
	candidates := make([]string, 0)
	for i := range views {
		if views[i].MetadataLinkage == "none" && usage.CanonicalUUID(views[i].SessionKey, false) {
			candidates = append(candidates, views[i].SessionKey)
		}
	}
	if len(candidates) > 0 {
		if repo, ok := a.repo.(conversationReportLinkageRepository); ok {
			staged, err := repo.StagedConversationReports(r.Context(), candidates)
			if err != nil {
				storageError(w, r, err, "")
				return
			}
			for i := range views {
				if views[i].MetadataLinkage == "none" && staged[strings.ToLower(views[i].SessionKey)] {
					views[i].MetadataLinkage = "unlinked"
				}
			}
		}
	}
	affinities := a.conversationAffinities(r.Context(), page.Conversations)
	for i := range views {
		if affinities == nil {
			views[i].Affinity = nil
		} else if rows, ok := affinities[i]; ok {
			views[i].Affinity = rows
		} else {
			views[i].Affinity = []conversationAffinityView{}
		}
	}
	out := map[string]any{
		"captured_at":   time.Now().UTC(),
		"conversations": views,
		"has_more":      page.NextCursor != "",
	}
	if page.NextCursor != "" {
		out["next_cursor"] = page.NextCursor
	}
	writeJSON(w, 200, out)
}

func (a *API) getConversation(w http.ResponseWriter, r *http.Request) {
	downstream := strings.TrimSpace(r.PathValue("downstream_key_id"))
	if !usage.CanonicalUUID(downstream, false) {
		fail(w, r, 422, "validation_failed", "invalid downstream key id", detail("downstream_key_id", "must be a canonical UUID"))
		return
	}
	rawKey := strings.TrimSpace(r.PathValue("session_key"))
	normalized := usage.NormalizePromptCacheKey(&rawKey)
	if normalized == nil || *normalized == "" {
		fail(w, r, 422, "validation_failed", "invalid session key", detail("session_key", "must contain 1 to 256 characters without NUL"))
		return
	}
	c, err := a.conversations().Conversation(r.Context(), downstream, *normalized)
	if err != nil {
		storageError(w, r, err, "")
		return
	}
	view := conversationViewOf(c)
	if view.MetadataLinkage == "none" && usage.CanonicalUUID(c.SessionKey, false) {
		if repo, ok := a.repo.(conversationReportLinkageRepository); ok {
			staged, err := repo.StagedConversationReport(r.Context(), c.SessionKey)
			if err != nil {
				storageError(w, r, err, "")
				return
			}
			if staged {
				view.MetadataLinkage = "unlinked"
			}
		}
	}
	affinities := a.conversationAffinities(r.Context(), []store.Conversation{c})
	if affinities == nil {
		view.Affinity = nil
	} else if rows, ok := affinities[0]; ok {
		view.Affinity = rows
	} else {
		view.Affinity = []conversationAffinityView{}
	}
	writeJSON(w, 200, view)
}
