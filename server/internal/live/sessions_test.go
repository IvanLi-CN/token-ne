package live

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

func TestSessionsTopicReturnsDurableConversationsWithOMPMetadata(t *testing.T) {
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	last := now.Add(-time.Minute)
	session := "0193f0c2-7b1a-7c3e-9f00-000000000006"
	title := "Fix login"
	cwd := "token-ne"
	model := "atlas-1"
	ompSession := session
	q := &fakeQueries{
		upstreams: []store.Upstream{{ID: "up-1", Name: "Primary"}},
		conversations: []store.Conversation{{
			ID: "conv-1", DownstreamKeyID: "key-1", SessionKey: session,
			Source: "omp", Title: &title, Cwd: &cwd, OmpSessionID: &ompSession,
			Models: []string{model}, Model: &model, Status: "active",
			Requests: 2, SuccessRequests: 2, TotalTokens: 120,
			LastActivityAt: &last, CreatedAt: now, UpdatedAt: now,
			Metadata: json.RawMessage(`{"context_used":1200}`),
		}},
	}
	h := NewHub(Options{Queries: q, Now: func() time.Time { return now }})
	payload, uerr := h.build(context.Background(), parseSpec("live.sessions", json.RawMessage(`{"limit":20,"sort":"last_activity"}`)), ActivePayload{})
	if uerr != nil {
		t.Fatalf("live.sessions unavailable: %+v", uerr)
	}
	var out SessionsPayload
	if err := json.Unmarshal(payload, &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Conversations) != 1 {
		t.Fatalf("conversations = %d, want 1", len(out.Conversations))
	}
	card := out.Conversations[0]
	if card.Source != "omp" || card.Status != "active" || card.StatusInferred {
		t.Fatalf("card metadata = %+v", card)
	}
	if card.Title == nil || *card.Title != title || card.OMP == nil || card.OMP.SessionID != session {
		t.Fatalf("omp block missing: %+v", card)
	}
	if card.Affinity == nil || len(card.Affinity) != 1 || card.Affinity[0].Source != "fresh" {
		t.Fatalf("affinity = %+v", card.Affinity)
	}
	if q.conversationFilter.Sort != "last_activity" || q.conversationFilter.Limit != 20 {
		t.Fatalf("filter = %+v", q.conversationFilter)
	}
}

func TestSessionsTopicRejectsInvalidParams(t *testing.T) {
	for _, raw := range []string{
		`{"limit":10}`,
		`{"sort":"last_invocation"}`,
		`{"status":["bogus"]}`,
		`{"source":"other"}`,
		`{"cursor":"not-a-cursor"}`,
		`{"sort":"cost","cursor":"` + validSessionCursor() + `"}`,
		`{"model":"x\u0000"}`,
		`{"q":"x\u0000"}`,
	} {
		spec := parseSpec("live.sessions", json.RawMessage(raw))
		if spec.paramErr == nil {
			t.Fatalf("params %s accepted, want invalid_params", raw)
		}
	}
}

func validSessionCursor() string {
	raw := `{"s":"last_activity","v":"2026-12-21T10:00:00Z","id":"0193f0c2-7b1a-7c3e-9f00-000000000006"}`
	return base64.RawURLEncoding.EncodeToString([]byte(raw))
}

func sessionCursor(sort, value string) string {
	raw := `{"s":"` + sort + `","v":"` + value + `","id":"0193f0c2-7b1a-7c3e-9f00-000000000006"}`
	return base64.RawURLEncoding.EncodeToString([]byte(raw))
}

func TestSessionsTopicAcceptsCursorAndTrimsFilters(t *testing.T) {
	cursor := validSessionCursor()
	spec := parseSpec("live.sessions", json.RawMessage(`{"limit":20,"sort":"last_activity","model":" atlas-1 ","q":" fix ","cursor":"`+cursor+`"}`))
	if spec.paramErr != nil {
		t.Fatalf("valid params rejected: %+v", spec.paramErr)
	}
	p, ok := spec.value.(SessionsParams)
	if !ok {
		t.Fatalf("params type = %T", spec.value)
	}
	if p.Model == nil || *p.Model != "atlas-1" || p.Query == nil || *p.Query != "fix" {
		t.Fatalf("filters not trimmed: %+v", p)
	}
	if p.Cursor == nil || *p.Cursor != cursor {
		t.Fatalf("cursor = %v, want %s", p.Cursor, cursor)
	}
}

func TestSessionsTopicNormalizesOptionalFiltersAndStatusOrder(t *testing.T) {
	empty := parseSpec("live.sessions", json.RawMessage(`{"source":" ","model":" ","q":" ","cursor":" ","status":[" ",""]}`))
	if empty.paramErr != nil {
		t.Fatalf("empty optional filters rejected: %+v", empty.paramErr)
	}
	p, ok := empty.value.(SessionsParams)
	if !ok {
		t.Fatalf("params type = %T", empty.value)
	}
	if p.Source != nil || p.Model != nil || p.Query != nil || p.Cursor != nil || p.Status != nil {
		t.Fatalf("empty optional filters not normalized: %+v", p)
	}
	first := parseSpec("live.sessions", json.RawMessage(`{"status":["idle","active","active"]}`))
	second := parseSpec("live.sessions", json.RawMessage(`{"status":["active","idle"]}`))
	if first.paramErr != nil || second.paramErr != nil {
		t.Fatalf("status params rejected: %+v %+v", first.paramErr, second.paramErr)
	}
	if string(first.canonical) != string(second.canonical) {
		t.Fatalf("equivalent status filters have different canonical keys: %s vs %s", first.canonical, second.canonical)
	}
	mixed := parseSpec("live.sessions", json.RawMessage(`{"status":[" idle ","","active"]}`))
	if mixed.paramErr != nil {
		t.Fatalf("status with blanks rejected: %+v", mixed.paramErr)
	}
	if string(mixed.canonical) != string(first.canonical) {
		t.Fatalf("blank status changed canonical key: %s vs %s", mixed.canonical, first.canonical)
	}
}

func TestSessionsTopicForwardsFiltersCursorAndBuildsPage(t *testing.T) {
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	last := now.Add(-time.Minute)
	session := "0193f0c2-7b1a-7c3e-9f00-000000000006"
	cursor := sessionCursor("cost", "0.5")
	q := &fakeQueries{
		conversationNextCursor: "next-page",
		conversations: []store.Conversation{{
			ID: "conv-1", DownstreamKeyID: "key-1", SessionKey: session,
			Source: "gateway", Status: "active", LastActivityAt: &last,
			CreatedAt: now, UpdatedAt: now, Metadata: json.RawMessage(`{}`),
		}},
	}
	h := NewHub(Options{Queries: q, Now: func() time.Time { return now }})
	raw := json.RawMessage(`{"limit":50,"sort":"cost","status":["idle","active","idle"],"source":" omp ","model":" atlas-1 ","q":" fix ","from":"2026-12-21T09:00:00Z","to":"2026-12-21T10:00:00Z","cursor":"` + cursor + `"}`)
	payload, uerr := h.build(context.Background(), parseSpec("live.sessions", raw), ActivePayload{})
	if uerr != nil {
		t.Fatalf("live.sessions unavailable: %+v", uerr)
	}
	f := q.conversationFilter
	if f.Limit != 50 || f.Sort != "cost" || f.Source != "omp" || f.Model != "atlas-1" || f.Query != "fix" || f.Cursor != cursor {
		t.Fatalf("filter not forwarded: %+v", f)
	}
	if len(f.Statuses) != 2 || f.Statuses[0] != "active" || f.Statuses[1] != "idle" {
		t.Fatalf("statuses = %v, want [active idle]", f.Statuses)
	}
	if f.From == nil || !f.From.Equal(time.Date(2026, 12, 21, 9, 0, 0, 0, time.UTC)) || f.To == nil || !f.To.Equal(now) {
		t.Fatalf("range = %v..%v", f.From, f.To)
	}
	var out SessionsPayload
	if err := json.Unmarshal(payload, &out); err != nil {
		t.Fatal(err)
	}
	if !out.CapturedAt.Equal(now) {
		t.Fatalf("captured_at = %s, want %s", out.CapturedAt, now)
	}
	if !out.HasMore || out.NextCursor == nil || *out.NextCursor != "next-page" {
		t.Fatalf("pagination = has_more %v next_cursor %v", out.HasMore, out.NextCursor)
	}
}

func TestSessionsTopicOmitsEmptyStatusFilter(t *testing.T) {
	q := &fakeQueries{}
	h := NewHub(Options{Queries: q, Now: func() time.Time { return time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC) }})
	if _, uerr := h.build(context.Background(), parseSpec("live.sessions", json.RawMessage(`{}`)), ActivePayload{}); uerr != nil {
		t.Fatalf("live.sessions unavailable: %+v", uerr)
	}
	if len(q.conversationFilter.Statuses) != 0 {
		t.Fatalf("empty status produced filter %v", q.conversationFilter.Statuses)
	}
}

func TestSessionsTopicDegradesAffinityToUnknown(t *testing.T) {
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	last := now.Add(-time.Minute)
	session := "0193f0c2-7b1a-7c3e-9f00-000000000006"
	model := "atlas-1"
	q := &fakeQueries{
		affinityErr: errors.New("affinity read failed"),
		conversations: []store.Conversation{{
			ID: "conv-1", DownstreamKeyID: "key-1", SessionKey: session,
			Source: "gateway", Models: []string{model}, Model: &model, Status: "active",
			Requests: 1, SuccessRequests: 1, LastActivityAt: &last,
			CreatedAt: now, UpdatedAt: now, Metadata: json.RawMessage(`{}`),
		}},
	}
	h := NewHub(Options{Queries: q, Now: func() time.Time { return now }})
	payload, uerr := h.build(context.Background(), parseSpec("live.sessions", json.RawMessage(`{"limit":20}`)), ActivePayload{})
	if uerr != nil {
		t.Fatalf("live.sessions unavailable: %+v", uerr)
	}
	var out SessionsPayload
	if err := json.Unmarshal(payload, &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Conversations) != 1 {
		t.Fatalf("conversations = %d, want 1", len(out.Conversations))
	}
	if out.Conversations[0].Affinity != nil {
		t.Fatalf("affinity = %+v, want null on affinity read failure", out.Conversations[0].Affinity)
	}
}

func TestSessionsTopicSharesWorkingSetAffinitySnapshot(t *testing.T) {
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	last := now.Add(-time.Minute)
	downstream, session, model, upstreamID := "key-1", "0193f0c2-7b1a-7c3e-9f00-000000000006", "atlas-1", "up-1"
	prompt := session
	q := &fakeQueries{
		upstreams: []store.Upstream{{ID: upstreamID, Name: "Primary"}},
		events: []store.LiveEvent{{
			RequestSummary: store.RequestSummary{
				EventID: "ev-1", RequestID: "req-1", OccurredAt: now.Add(-time.Second), Outcome: "success",
				PromptCacheKey: &prompt, DownstreamKeyID: &downstream, ResolvedModel: &model, UpstreamID: &upstreamID,
			},
		}},
		affinity: map[store.AffinityKey]store.AffinitySnapshotKey{
			{DownstreamKeyID: downstream, PromptCacheKey: session}: {
				Epoch: 1,
				Exacts: []store.AffinityBinding{{
					ResolvedModelID: model, RequestedModel: model, UpstreamID: upstreamID, Source: "automatic", Generation: 1,
				}},
			},
		},
		conversations: []store.Conversation{{
			ID: "conv-1", DownstreamKeyID: downstream, SessionKey: session, Source: "gateway",
			Models: []string{model}, Model: &model, Status: "active", Requests: 1, SuccessRequests: 1,
			LastActivityAt: &last, CreatedAt: now, UpdatedAt: now, Metadata: json.RawMessage(`{}`),
		}},
	}
	h := NewHub(Options{Queries: q, Now: func() time.Time { return now }})
	if _, uerr := h.build(context.Background(), parseSpec("live.conversations", json.RawMessage(`{"limit":20}`)), ActivePayload{}); uerr != nil {
		t.Fatalf("live.conversations unavailable: %+v", uerr)
	}
	payload, uerr := h.build(context.Background(), parseSpec("live.sessions", json.RawMessage(`{"limit":20}`)), ActivePayload{})
	if uerr != nil {
		t.Fatalf("live.sessions unavailable: %+v", uerr)
	}
	var sessions SessionsPayload
	if err := json.Unmarshal(payload, &sessions); err != nil {
		t.Fatal(err)
	}
	if len(sessions.Conversations) != 1 {
		t.Fatalf("sessions = %d, want 1", len(sessions.Conversations))
	}
	if sessions.CapturedAt != h.affinityCapturedAt(now) {
		t.Fatalf("captured_at = %s, want %s", sessions.CapturedAt, h.affinityCapturedAt(now))
	}
	if q.affinityCallCount() != 1 {
		t.Fatalf("affinity calls = %d, want 1 shared snapshot", q.affinityCallCount())
	}
	affinity := sessions.Conversations[0].Affinity
	if len(affinity) != 1 || affinity[0].Source != "exact" || affinity[0].EffectiveUpstreamID == nil || *affinity[0].EffectiveUpstreamID != upstreamID {
		t.Fatalf("sessions affinity = %+v", affinity)
	}
}

func TestSessionsTopicPublishesSnapshotLiveAndUnavailable(t *testing.T) {
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	last := now.Add(-time.Minute)
	session := "0193f0c2-7b1a-7c3e-9f00-000000000006"
	q := &fakeQueries{conversations: []store.Conversation{{
		ID: "conv-1", DownstreamKeyID: "key-1", SessionKey: session,
		Source: "gateway", Status: "active", LastActivityAt: &last,
		CreatedAt: now, UpdatedAt: now, Metadata: json.RawMessage(`{}`),
	}}}
	h := NewHub(Options{Queries: q, Now: func() time.Time { return now }})
	spec := parseSpec("live.sessions", json.RawMessage(`{"limit":20,"sort":"last_activity"}`))
	st, uerr := h.ensureTopic(context.Background(), spec)
	if uerr != nil {
		t.Fatalf("initial topic: %+v", uerr)
	}
	if !st.built || len(st.payload) == 0 {
		t.Fatal("initial snapshot payload was not built")
	}

	q.mu.Lock()
	q.conversations = append(q.conversations, store.Conversation{
		ID: "conv-2", DownstreamKeyID: "key-1", SessionKey: "0193f0c2-7b1a-7c3e-9f00-000000000007",
		Source: "gateway", Status: "active", LastActivityAt: &last,
		CreatedAt: now, UpdatedAt: now, Metadata: json.RawMessage(`{}`),
	})
	q.mu.Unlock()
	payload, uerr := h.build(context.Background(), spec, ActivePayload{})
	if uerr != nil {
		t.Fatalf("incremental build: %+v", uerr)
	}
	h.publish(st, payload, nil, now)
	if last := st.ring[len(st.ring)-1]; last.typ != "live" {
		t.Fatalf("incremental frame = %+v", last)
	}

	q.mu.Lock()
	q.err = errors.New("db down")
	q.mu.Unlock()
	_, uerr = h.build(context.Background(), spec, ActivePayload{})
	if uerr == nil {
		t.Fatal("build succeeded with store error")
	}
	h.publish(st, nil, uerr, now)
	if last := st.ring[len(st.ring)-1]; last.typ != "unavailable" || last.code == "" {
		t.Fatalf("unavailable frame = %+v", last)
	}

	q.mu.Lock()
	q.err = nil
	q.mu.Unlock()
	payload, uerr = h.build(context.Background(), spec, ActivePayload{})
	if uerr != nil {
		t.Fatalf("recovery build: %+v", uerr)
	}
	h.publish(st, payload, nil, now)
	if last := st.ring[len(st.ring)-1]; last.typ != "snapshot" {
		t.Fatalf("recovery frame = %+v", last)
	}
}
