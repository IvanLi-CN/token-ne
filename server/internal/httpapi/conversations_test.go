package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/config"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

type conversationRepo struct {
	*fakeRepo
	conversations map[string]store.Conversation
	reports       []store.ConversationReport
	staged        map[string]bool
	affinity      map[store.AffinityKey]store.AffinitySnapshotKey
	lastFilter    store.ConversationFilter
}

func conversationKeyOf(downstream, session string) string { return downstream + "|" + session }

func (r *conversationRepo) SaveConversationReport(_ context.Context, report store.ConversationReport) error {
	r.reports = append(r.reports, report)
	matched := false
	for key, conv := range r.conversations {
		if conv.SessionKey != report.OmpSessionID {
			continue
		}
		conv.Source = "omp"
		sessionID := report.OmpSessionID
		conv.OmpSessionID = &sessionID
		conv.Title = report.Title
		conv.TitleSource = report.TitleSource
		conv.Cwd = report.Cwd
		conv.ProjectLabel = report.ProjectLabel
		conv.Model = report.Model
		conv.Provider = report.Provider
		conv.ThinkingLevel = report.ThinkingLevel
		conv.Status = report.Status
		conv.EndedAt = report.EndedAt
		if report.Model != nil && !containsString(conv.Models, *report.Model) {
			conv.Models = append(append([]string{}, conv.Models...), *report.Model)
		}
		conv.Metadata = report.Metadata
		now := time.Now().UTC()
		conv.PluginReportedAt = &now
		r.conversations[key] = conv
		matched = true
	}
	if r.staged == nil {
		r.staged = map[string]bool{}
	}
	if matched {
		delete(r.staged, report.OmpSessionID)
	} else {
		r.staged[report.OmpSessionID] = true
	}
	return nil
}

func (r *conversationRepo) StagedConversationReport(_ context.Context, ompSessionID string) (bool, error) {
	return r.staged[strings.ToLower(ompSessionID)], nil
}

func (r *conversationRepo) StagedConversationReports(_ context.Context, ompSessionIDs []string) (map[string]bool, error) {
	out := make(map[string]bool, len(ompSessionIDs))
	for _, id := range ompSessionIDs {
		if r.staged[strings.ToLower(id)] {
			out[strings.ToLower(id)] = true
		}
	}
	return out, nil
}

func (r *conversationRepo) AffinityStatesFor(_ context.Context, keys []store.AffinityKey) (map[store.AffinityKey]store.AffinitySnapshotKey, error) {
	if r.affinity == nil {
		return nil, errors.New("affinity unavailable")
	}
	out := make(map[store.AffinityKey]store.AffinitySnapshotKey, len(keys))
	for _, key := range keys {
		if state, ok := r.affinity[key]; ok {
			out[key] = state
		} else {
			out[key] = store.AffinitySnapshotKey{AffinityKey: key}
		}
	}
	return out, nil
}

func containsString(list []string, want string) bool {
	for _, item := range list {
		if item == want {
			return true
		}
	}
	return false
}

func (r *conversationRepo) Conversations(_ context.Context, f store.ConversationFilter) (store.ConversationPage, error) {
	r.lastFilter = f
	if f.Cursor != "" && f.Cursor != "next-cursor" {
		return store.ConversationPage{}, &store.FieldError{Path: "cursor", Reason: "must be a cursor returned by this endpoint"}
	}
	out := []store.Conversation{}
	for _, conv := range r.conversations {
		if f.From != nil && (conv.LastActivityAt == nil || conv.LastActivityAt.Before(*f.From)) {
			continue
		}
		if f.To != nil && (conv.LastActivityAt == nil || !conv.LastActivityAt.Before(*f.To)) {
			continue
		}
		if f.Source != "" && conv.Source != f.Source {
			continue
		}
		if len(f.Statuses) > 0 && !containsString(f.Statuses, conv.Status) {
			continue
		}
		if f.Model != "" && !containsString(conv.Models, f.Model) && (conv.Model == nil || *conv.Model != f.Model) {
			continue
		}
		if f.Query != "" && !strings.Contains(strings.ToLower(conv.SessionKey+" "+deref(conv.Title)+" "+deref(conv.Cwd)+" "+deref(conv.ProjectLabel)), strings.ToLower(f.Query)) {
			continue
		}
		out = append(out, conv)
	}
	sort.Slice(out, func(i, j int) bool {
		switch f.Sort {
		case "cost":
			return (out[i].CostUSD != nil && (out[j].CostUSD == nil || *out[i].CostUSD > *out[j].CostUSD)) || (out[i].CostUSD == nil && out[j].CostUSD == nil && out[i].ID > out[j].ID)
		case "tokens":
			return out[i].TotalTokens > out[j].TotalTokens || (out[i].TotalTokens == out[j].TotalTokens && out[i].ID > out[j].ID)
		case "created_at":
			return out[i].CreatedAt.After(out[j].CreatedAt)
		default:
			if out[i].LastActivityAt == nil || out[j].LastActivityAt == nil {
				return out[i].ID > out[j].ID
			}
			if out[i].LastActivityAt.Equal(*out[j].LastActivityAt) {
				return out[i].ID > out[j].ID
			}
			return out[i].LastActivityAt.After(*out[j].LastActivityAt)
		}
	})
	limit := f.Limit
	if limit <= 0 {
		limit = 20
	}
	page := store.ConversationPage{Conversations: out}
	if len(out) > limit {
		page.Conversations = out[:limit]
		page.NextCursor = "next-cursor"
	}
	return page, nil
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func (r *conversationRepo) Conversation(_ context.Context, downstream, session string) (store.Conversation, error) {
	conv, ok := r.conversations[conversationKeyOf(downstream, session)]
	if !ok {
		return store.Conversation{}, store.ErrNotFound
	}
	return conv, nil
}

func newConversationHarness(t *testing.T) (http.Handler, config.Config, *http.Cookie, *conversationRepo) {
	t.Helper()
	cfg := config.Config{
		PublicOrigin: "https://admin.example", SessionSecret: strings.Repeat("s", 32),
		MasterKey: make([]byte, 32), LocalLoginEnabled: true, SessionTTLHours: 720,
	}
	base := &fakeRepo{
		admin:     store.Admin{ID: uuid.NewString(), Username: "admin", SessionVersion: 1},
		models:    map[string]store.Model{},
		upstreams: map[string]store.Upstream{},
		keys:      map[string]store.Key{},
		audits:    []store.Audit{},
	}
	repo := &conversationRepo{fakeRepo: base, conversations: map[string]store.Conversation{}, staged: map[string]bool{}}
	token, _ := auth.EncodeSession([]byte(cfg.SessionSecret), auth.Session{AdminID: base.admin.ID, Expires: time.Now().Add(time.Hour).Unix(), Version: 1})
	return NewRouter(cfg, repo), cfg, &http.Cookie{Name: auth.CookieName, Value: token}, repo
}

func TestConversationReportRequiresScopedSystemKeyAndRejectsContent(t *testing.T) {
	h, cfg, cookie, repo := newConversationHarness(t)

	// Create a System API Key with conversations:write through the admin surface.
	w := request(h, cfg, cookie, "POST", "/api/system-api-keys", `{"name":"OMP reporter","scopes":["conversations:write"]}`)
	if w.Code != 201 {
		t.Fatalf("create system key: %d %s", w.Code, w.Body.String())
	}
	var key store.SystemAPIKey
	if err := json.Unmarshal(w.Body.Bytes(), &key); err != nil {
		t.Fatal(err)
	}

	session := "0193f0c2-7b1a-7c3e-9f00-000000000006"
	body := `{"omp_session_id":"` + session + `","client_name":"omp","status":"active","title":"Fix login","cwd":"token-ne","model":"claude-sonnet","metadata":{"context_used":1200}}`
	r := httptest.NewRequest("POST", "/api/conversation-reports", strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+key.Plaintext)
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 202 {
		t.Fatalf("report: %d %s", w.Code, w.Body.String())
	}
	if len(repo.reports) != 1 || repo.reports[0].OmpSessionID != session {
		t.Fatalf("report not stored: %+v", repo.reports)
	}

	// A prompt field is refused instead of being stored.
	bad := `{"omp_session_id":"` + session + `","prompt":"secret"}`
	r = httptest.NewRequest("POST", "/api/conversation-reports", strings.NewReader(bad))
	r.Header.Set("Authorization", "Bearer "+key.Plaintext)
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 422 || !strings.Contains(w.Body.String(), "metadata only") {
		t.Fatalf("content field: %d %s", w.Code, w.Body.String())
	}

	// Nested content fields under metadata are refused as well.
	nested := `{"omp_session_id":"` + session + `","metadata":{"prompt":"secret"}}`
	r = httptest.NewRequest("POST", "/api/conversation-reports", strings.NewReader(nested))
	r.Header.Set("Authorization", "Bearer "+key.Plaintext)
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 422 || !strings.Contains(w.Body.String(), "metadata.prompt") {
		t.Fatalf("nested content field: %d %s", w.Code, w.Body.String())
	}

	// Duplicate object keys must not hide an earlier content field from the
	// privacy check while the raw metadata bytes are stored.
	duplicate := `{"omp_session_id":"` + session + `","metadata":{"note":{"prompt":"secret"},"note":{}}}`
	r = httptest.NewRequest("POST", "/api/conversation-reports", strings.NewReader(duplicate))
	r.Header.Set("Authorization", "Bearer "+key.Plaintext)
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 422 || !strings.Contains(w.Body.String(), "duplicate keys") {
		t.Fatalf("duplicate metadata key: %d %s", w.Code, w.Body.String())
	}
	for _, metadata := range []string{`{"responseBody":"secret"}`, `{"toolOutput":"secret"}`, `{"prompt ":"secret"}`} {
		body := `{"omp_session_id":"` + session + `","metadata":` + metadata + `}`
		r = httptest.NewRequest("POST", "/api/conversation-reports", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+key.Plaintext)
		r.Header.Set("Content-Type", "application/json")
		w = httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 422 || !strings.Contains(w.Body.String(), "metadata only") {
			t.Fatalf("normalized metadata content field %s: %d %s", metadata, w.Code, w.Body.String())
		}
	}
	for _, field := range []string{"response_body", "tool-output", "responseBody", "tool_output"} {
		body := `{"omp_session_id":"` + session + `","` + field + `":"secret"}`
		r = httptest.NewRequest("POST", "/api/conversation-reports", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+key.Plaintext)
		r.Header.Set("Content-Type", "application/json")
		w = httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 422 || !strings.Contains(w.Body.String(), "metadata only") {
			t.Fatalf("normalized top-level content field %s: %d %s", field, w.Code, w.Body.String())
		}
	}

	// Oversized reports are rejected before anything is stored.
	stored := len(repo.reports)
	oversized := `{"omp_session_id":"` + session + `","title":"` + strings.Repeat("x", conversationReportBodyLimit) + `"}`
	r = httptest.NewRequest("POST", "/api/conversation-reports", strings.NewReader(oversized))
	r.Header.Set("Authorization", "Bearer "+key.Plaintext)
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 413 || !strings.Contains(w.Body.String(), "payload_too_large") {
		t.Fatalf("oversized report: %d %s", w.Code, w.Body.String())
	}
	if len(repo.reports) != stored {
		t.Fatalf("oversized report was stored: %d -> %d", stored, len(repo.reports))
	}

	// System API Keys cannot read conversation endpoints.
	r = httptest.NewRequest("GET", "/api/conversations", nil)
	r.Header.Set("Authorization", "Bearer "+key.Plaintext)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 401 {
		t.Fatalf("system key read conversations: %d %s", w.Code, w.Body.String())
	}

	// An administrator cookie is not accepted for report ingestion.
	w = request(h, cfg, cookie, "POST", "/api/conversation-reports", body)
	if w.Code != 403 {
		t.Fatalf("cookie report: %d %s", w.Code, w.Body.String())
	}

	// A system key with a different scope is refused.
	otherKey := mustCreateKey(t, h, cfg, cookie, "upstreams:read")
	r = httptest.NewRequest("POST", "/api/conversation-reports", strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+otherKey)
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatalf("wrong scope report: %d %s", w.Code, w.Body.String())
	}

	// Malformed JSON is 400; content fields are rejected case-insensitively.
	malformed := `{bad`
	r = httptest.NewRequest("POST", "/api/conversation-reports", strings.NewReader(malformed))
	r.Header.Set("Authorization", "Bearer "+key.Plaintext)
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 400 || !strings.Contains(w.Body.String(), "malformed_request") {
		t.Fatalf("malformed report: %d %s", w.Code, w.Body.String())
	}
	mixedCase := `{"omp_session_id":"` + session + `","Prompt":"secret"}`
	r = httptest.NewRequest("POST", "/api/conversation-reports", strings.NewReader(mixedCase))
	r.Header.Set("Authorization", "Bearer "+key.Plaintext)
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 422 || !strings.Contains(w.Body.String(), "metadata only") {
		t.Fatalf("mixed-case content field: %d %s", w.Code, w.Body.String())
	}
}

func TestConversationReportRateLimitWindow(t *testing.T) {
	a := &API{reports: map[string]reportWindow{}}
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	for i := range conversationReportPerMinute {
		if !a.allowConversationReport("key-1", now) {
			t.Fatalf("request %d rejected before the limit", i+1)
		}
	}
	if a.allowConversationReport("key-1", now) {
		t.Fatal("request over the limit accepted")
	}
	if !a.allowConversationReport("key-1", now.Add(61*time.Second)) {
		t.Fatal("request rejected after the window reset")
	}
}

func TestConversationReportRateLimitHTTP(t *testing.T) {
	h, cfg, cookie, repo := newConversationHarness(t)
	key := mustCreateKey(t, h, cfg, cookie, "conversations:write")
	session := "0193f0c2-7b1a-7c3e-9f00-000000000006"
	body := `{"omp_session_id":"` + session + `","status":"active"}`
	post := func() *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/api/conversation-reports", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+key)
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	for i := range conversationReportPerMinute {
		if w := post(); w.Code != 202 {
			t.Fatalf("request %d: %d %s", i+1, w.Code, w.Body.String())
		}
	}
	stored := len(repo.reports)
	w := post()
	if w.Code != 429 || w.Header().Get("Retry-After") != "60" {
		t.Fatalf("over-limit report: %d retry-after=%q body=%s", w.Code, w.Header().Get("Retry-After"), w.Body.String())
	}
	if len(repo.reports) != stored {
		t.Fatalf("rate-limited report was stored: %d -> %d", stored, len(repo.reports))
	}
}

func TestConversationListAndDetail(t *testing.T) {
	h, cfg, cookie, repo := newConversationHarness(t)
	downstream := uuid.NewString()
	session := "0193f0c2-7b1a-7c3e-9f00-000000000006"
	first := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	last := first.Add(5 * time.Minute)
	repo.conversations[conversationKeyOf(downstream, session)] = store.Conversation{
		ID: uuid.NewString(), DownstreamKeyID: downstream, SessionKey: session,
		Source: "gateway", Models: []string{"atlas-1"}, Model: stringPtr("atlas-1"),
		Status: "active", StartedAt: &first, FirstRequestAt: &first,
		LastActivityAt: &last, LastRequestAt: &last,
		Requests: 2, SuccessRequests: 1, FailureRequests: 1,
		TotalTokens: 300, InputTokens: 200, OutputTokens: 100,
		CostKnownRequests: 1, CostUnknownRequests: 1,
		Metadata: json.RawMessage(`{}`), CreatedAt: first, UpdatedAt: last,
	}

	w := request(h, cfg, cookie, "GET", "/api/conversations?limit=20", "")
	if w.Code != 200 {
		t.Fatalf("list: %d %s", w.Code, w.Body.String())
	}
	for _, want := range []string{`"session_key":"` + session + `"`, `"requests":2`, `"status":"active"`, `"status_inferred":true`, `"affinity":null`} {
		if !strings.Contains(w.Body.String(), want) {
			t.Fatalf("list missing %s: %s", want, w.Body.String())
		}
	}

	w = request(h, cfg, cookie, "GET", "/api/conversations/"+downstream+"/"+session, "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"session_key":"`+session+`"`) {
		t.Fatalf("detail: %d %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"metadata_linkage":"none"`) {
		t.Fatalf("detail missing none linkage: %s", w.Body.String())
	}

	// A staged report for the same OMP session id surfaces the unlinked state.
	repo.staged[session] = true
	w = request(h, cfg, cookie, "GET", "/api/conversations?limit=20", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"metadata_linkage":"unlinked"`) {
		t.Fatalf("unlinked list: %d %s", w.Code, w.Body.String())
	}
	w = request(h, cfg, cookie, "GET", "/api/conversations/"+downstream+"/"+session, "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"metadata_linkage":"unlinked"`) {
		t.Fatalf("unlinked detail: %d %s", w.Code, w.Body.String())
	}
	delete(repo.staged, session)

	// After a plugin report the row merges the metadata and is marked omp.
	r := httptest.NewRequest("POST", "/api/conversation-reports", strings.NewReader(`{"omp_session_id":"`+session+`","title":"Fix login","status":"active"}`))
	r.Header.Set("Authorization", "Bearer "+mustCreateKey(t, h, cfg, cookie, "conversations:write"))
	r.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 202 {
		t.Fatalf("report merge: %d %s", w.Code, w.Body.String())
	}
	w = request(h, cfg, cookie, "GET", "/api/conversations/"+downstream+"/"+session, "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"source":"omp"`) || !strings.Contains(w.Body.String(), `"title":"Fix login"`) {
		t.Fatalf("merged detail: %d %s", w.Code, w.Body.String())
	}

	w = request(h, cfg, cookie, "GET", "/api/conversations/"+downstream+"/missing-session", "")
	if w.Code != 404 {
		t.Fatalf("unknown detail: %d %s", w.Code, w.Body.String())
	}
}

func TestConversationListFiltersPaginationAndAffinity(t *testing.T) {
	h, cfg, cookie, repo := newConversationHarness(t)
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	upstream := store.Upstream{ID: uuid.NewString(), Name: "Primary"}
	repo.upstreams[upstream.ID] = upstream
	downstream := uuid.NewString()
	session := "0193f0c2-7b1a-7c3e-9f00-000000000006"
	model := "atlas-1"
	title := "Fix login"
	repo.conversations[conversationKeyOf(downstream, session)] = store.Conversation{
		ID: uuid.NewString(), DownstreamKeyID: downstream, SessionKey: session,
		Source: "omp", Models: []string{model}, Model: &model, Title: &title,
		Status: "active", LastActivityAt: &now, CreatedAt: now, UpdatedAt: now,
		Requests: 1, SuccessRequests: 1, Metadata: json.RawMessage(`{}`),
	}
	repo.affinity = map[store.AffinityKey]store.AffinitySnapshotKey{}
	repo.affinity[store.AffinityKey{DownstreamKeyID: downstream, PromptCacheKey: session}] = store.AffinitySnapshotKey{
		AffinityKey: store.AffinityKey{DownstreamKeyID: downstream, PromptCacheKey: session},
		Exacts: []store.AffinityBinding{
			{ResolvedModelID: model, RequestedModel: model, UpstreamID: "old", Source: "exact", Generation: 1},
			{ResolvedModelID: model, RequestedModel: model, UpstreamID: upstream.ID, Source: "exact", Generation: 2},
		},
	}
	// 20 more rows force a second page under the default limit.
	for i := range 20 {
		id := uuid.NewString()
		at := now.Add(-time.Duration(i+1) * time.Minute)
		repo.conversations[conversationKeyOf(downstream, id)] = store.Conversation{
			ID: uuid.NewString(), DownstreamKeyID: downstream, SessionKey: id,
			Source: "gateway", Status: "idle", LastActivityAt: &at, CreatedAt: at, UpdatedAt: at,
			Metadata: json.RawMessage(`{}`),
		}
	}

	w := request(h, cfg, cookie, "GET", "/api/conversations?source=omp&status=active&model=atlas-1&q=fix", "")
	if w.Code != 200 {
		t.Fatalf("filtered list: %d %s", w.Code, w.Body.String())
	}
	var filtered struct {
		Conversations []struct {
			Source   string `json:"source"`
			Affinity []struct {
				Source              string  `json:"source"`
				EffectiveUpstreamID *string `json:"effective_upstream_id"`
			} `json:"affinity"`
		} `json:"conversations"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &filtered); err != nil {
		t.Fatal(err)
	}
	if len(filtered.Conversations) != 1 || filtered.Conversations[0].Source != "omp" {
		t.Fatalf("filtered conversations = %+v", filtered.Conversations)
	}
	if len(filtered.Conversations[0].Affinity) != 1 || filtered.Conversations[0].Affinity[0].Source != "exact" || filtered.Conversations[0].Affinity[0].EffectiveUpstreamID == nil || *filtered.Conversations[0].Affinity[0].EffectiveUpstreamID != upstream.ID {
		t.Fatalf("affinity = %+v", filtered.Conversations[0].Affinity)
	}

	w = request(h, cfg, cookie, "GET", "/api/conversations?limit=20", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"has_more":true`) || !strings.Contains(w.Body.String(), `"next_cursor":"next-cursor"`) {
		t.Fatalf("pagination: %d %s", w.Code, w.Body.String())
	}
	w = request(h, cfg, cookie, "GET", "/api/conversations?limit=20&cursor=next-cursor", "")
	if w.Code != 200 {
		t.Fatalf("second page: %d %s", w.Code, w.Body.String())
	}
	if repo.lastFilter.Cursor != "next-cursor" {
		t.Fatalf("second page cursor = %q, want next-cursor", repo.lastFilter.Cursor)
	}
	w = request(h, cfg, cookie, "GET", "/api/conversations?limit=20&cursor=bad-cursor", "")
	if w.Code != 422 {
		t.Fatalf("invalid cursor: %d %s", w.Code, w.Body.String())
	}
	w = request(h, cfg, cookie, "GET", "/api/conversations?sort=bad", "")
	if w.Code != 422 {
		t.Fatalf("invalid sort: %d %s", w.Code, w.Body.String())
	}
}

func mustCreateKey(t *testing.T, h http.Handler, cfg config.Config, cookie *http.Cookie, scope string) string {
	t.Helper()
	w := request(h, cfg, cookie, "POST", "/api/system-api-keys", `{"name":"key","scopes":["`+scope+`"]}`)
	if w.Code != 201 {
		t.Fatalf("create key: %d %s", w.Code, w.Body.String())
	}
	var key store.SystemAPIKey
	if err := json.Unmarshal(w.Body.Bytes(), &key); err != nil {
		t.Fatal(err)
	}
	return key.Plaintext
}
