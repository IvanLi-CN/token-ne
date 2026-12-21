package store

import (
	"bytes"
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/google/uuid"
)

func conversationIntegrationStore(t *testing.T) *Store {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	s, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s
}

func createConversationTestKey(t *testing.T, s *Store) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	keyID := uuid.NewString()
	_, err := s.SaveKey(ctx, Key{
		ID: keyID, Name: "conv-" + keyID[:8], Prefix: "conv", Enabled: true,
		Allowed: []string{"*"}, MaxInflight: 64, Hash: bytes.Repeat([]byte{0x5a}, 32),
	}, true, Audit{Actor: "test", Action: "key.create", Payload: []byte(`{}`)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from conversations where downstream_key_id=$1`, keyID)
		_, _ = s.Pool.Exec(cleanupCtx, `delete from downstream_api_keys where id=$1`, keyID)
	})
	return keyID
}

func TestConversationPersistenceIntegration(t *testing.T) {
	s := conversationIntegrationStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	keyID := createConversationTestKey(t, s)
	session := uuid.NewString()
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from conversation_reports where omp_session_id=$1::uuid`, session)
	})
	now := time.Now().UTC().Truncate(time.Second)
	modelA, modelB := "atlas-1", "atlas-2"
	costA, costB := "0.100000", "0.200000"
	totalA, totalB := int64(10), int64(20)
	events := []usage.AcceptedEvent{
		{
			Event: usage.Event{
				DownstreamKeyID: &keyID, PromptCacheKey: &session, ResolvedModel: &modelA,
				Outcome: "success", OccurredAt: now, TotalTokens: &totalA,
			},
			Cost: &costA,
		},
		{
			Event: usage.Event{
				DownstreamKeyID: &keyID, PromptCacheKey: &session, ResolvedModel: &modelB,
				Outcome: "failure", OccurredAt: now.Add(time.Second), TotalTokens: &totalB,
			},
			Cost: &costB,
		},
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := upsertConversationsTx(ctx, tx, events); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	page, err := s.Conversations(ctx, ConversationFilter{Statuses: []string{"active"}, Model: modelB, Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Conversations) != 1 {
		t.Fatalf("conversations = %d, want 1", len(page.Conversations))
	}
	row := page.Conversations[0]
	if row.Requests != 2 || row.TotalTokens != 30 || row.Model == nil || *row.Model != modelB {
		t.Fatalf("usage row = %+v", row)
	}

	title := "Fix login"
	if err := s.SaveConversationReport(ctx, ConversationReport{
		OmpSessionID: strings.ToUpper(session), ClientName: strPtr("omp"), ClientVersion: strPtr("0.1.0"),
		Title: &title, TitleSource: strPtr("user"), Status: "active",
	}); err != nil {
		t.Fatal(err)
	}
	merged, err := s.Conversation(ctx, keyID, session)
	if err != nil {
		t.Fatal(err)
	}
	if merged.Source != "omp" || merged.Title == nil || *merged.Title != title || merged.PluginReportedAt == nil {
		t.Fatalf("merged conversation = %+v", merged)
	}
	if merged.OmpSessionID == nil || *merged.OmpSessionID != session {
		t.Fatalf("omp session id = %v, want canonical %s", merged.OmpSessionID, session)
	}
	if staged, err := s.StagedConversationReports(ctx, []string{"not-a-uuid"}); err != nil || len(staged) != 0 {
		t.Fatalf("non-UUID staged lookup = %v, %v", staged, err)
	}
}

func TestConversationReportBeforeUsageIntegration(t *testing.T) {
	s := conversationIntegrationStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	keyID := createConversationTestKey(t, s)
	session := uuid.NewString()
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from conversation_reports where omp_session_id=$1::uuid`, session)
	})
	title := "Early report"
	if err := s.SaveConversationReport(ctx, ConversationReport{
		OmpSessionID: session, ClientName: strPtr("omp"), ClientVersion: strPtr("0.1.0"),
		Title: &title, TitleSource: strPtr("user"), Status: "active",
	}); err != nil {
		t.Fatal(err)
	}
	staged, err := s.StagedConversationReport(ctx, session)
	if err != nil || !staged {
		t.Fatalf("staged before usage = %v, %v", staged, err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	total := int64(5)
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := upsertConversationsTx(ctx, tx, []usage.AcceptedEvent{{
		Event: usage.Event{
			DownstreamKeyID: &keyID, PromptCacheKey: &session,
			Outcome: "success", OccurredAt: now, TotalTokens: &total,
		},
	}}); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	row, err := s.Conversation(ctx, keyID, session)
	if err != nil {
		t.Fatal(err)
	}
	if row.Source != "omp" || row.Title == nil || *row.Title != title || row.PluginReportedAt == nil {
		t.Fatalf("report-before-usage merge = %+v", row)
	}
}

func strPtr(v string) *string { return &v }
