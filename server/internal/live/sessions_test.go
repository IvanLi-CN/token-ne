package live

import (
	"context"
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
	} {
		spec := parseSpec("live.sessions", json.RawMessage(raw))
		if spec.paramErr == nil {
			t.Fatalf("params %s accepted, want invalid_params", raw)
		}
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
