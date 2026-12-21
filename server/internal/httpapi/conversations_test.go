package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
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
}

func conversationKeyOf(downstream, session string) string { return downstream + "|" + session }

func (r *conversationRepo) SaveConversationReport(_ context.Context, report store.ConversationReport) error {
	r.reports = append(r.reports, report)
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
	}
	return nil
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
	out := []store.Conversation{}
	for _, conv := range r.conversations {
		if f.Source != "" && conv.Source != f.Source {
			continue
		}
		if len(f.Statuses) > 0 && !containsString(f.Statuses, conv.Status) {
			continue
		}
		if f.Query != "" && !strings.Contains(strings.ToLower(conv.SessionKey+" "+deref(conv.Title)), strings.ToLower(f.Query)) {
			continue
		}
		out = append(out, conv)
	}
	return store.ConversationPage{Conversations: out}, nil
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
	repo := &conversationRepo{fakeRepo: base, conversations: map[string]store.Conversation{}}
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

	// An administrator cookie is not accepted for report ingestion.
	w = request(h, cfg, cookie, "POST", "/api/conversation-reports", body)
	if w.Code != 403 {
		t.Fatalf("cookie report: %d %s", w.Code, w.Body.String())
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
