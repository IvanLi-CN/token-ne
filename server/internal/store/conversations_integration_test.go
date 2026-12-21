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

func createConversationTestCore(t *testing.T, s *Store) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	instance := uuid.NewString()
	versionID := uuid.NewString()
	version := "conv-test-" + uuid.NewString()[:8]
	if _, err := s.Pool.Exec(ctx, `insert into core_versions(id,version,image_ref,protocol_version,config_schema_min,config_schema_max)
 values($1,$2,'image',1,1,2)`, versionID, version); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `insert into core_instances(id,version_id,container_name,address,state) values($1,$2,$3,$4,'running')`,
		instance, versionID, "conv-test-"+version, "127.0.0.1:1"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from usage_events where core_instance=$1`, instance)
		_, _ = s.Pool.Exec(cleanupCtx, `delete from core_instances where id=$1`, instance)
		_, _ = s.Pool.Exec(cleanupCtx, `delete from core_versions where id=$1`, versionID)
	})
	return instance
}

func TestConversationPersistenceIntegration(t *testing.T) {
	s := conversationIntegrationStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	keyID := createConversationTestKey(t, s)
	instance := createConversationTestCore(t, s)
	session := uuid.NewString()
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from conversation_reports where omp_session_id=$1::uuid`, session)
	})
	now := time.Now().UTC().Truncate(time.Second)
	suffix := uuid.NewString()[:8]
	modelA, modelB := "atlas-1-"+suffix, "atlas-2-"+suffix
	totalA, totalB := int64(10), int64(20)
	events := []usage.Event{
		{
			EventID: uuid.NewString(), RequestID: uuid.NewString(), OccurredAt: now,
			DownstreamKeyID: &keyID, PromptCacheKey: &session, ResolvedModel: &modelA,
			Outcome: "success", AttemptCount: 1, TotalTokens: &totalA,
		},
		{
			EventID: uuid.NewString(), RequestID: uuid.NewString(), OccurredAt: now.Add(time.Second),
			DownstreamKeyID: &keyID, PromptCacheKey: &session, ResolvedModel: &modelB,
			Outcome: "failure", AttemptCount: 1, TotalTokens: &totalB,
		},
	}
	batch := usage.Batch{Instance: instance, Events: events}
	result, err := s.IngestUsage(ctx, batch)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Inserted) != 2 || result.Duplicates != 0 {
		t.Fatalf("first ingest = inserted %d duplicates %d", len(result.Inserted), result.Duplicates)
	}
	row, err := s.Conversation(ctx, keyID, session)
	if err != nil {
		t.Fatal(err)
	}
	if row.Requests != 2 || row.TotalTokens != 30 || row.Model == nil || *row.Model != modelB {
		t.Fatalf("usage row = %+v", row)
	}
	if row.CostUSD != nil || row.CostUnknownRequests != 2 {
		t.Fatalf("null-cost accounting = cost %v unknown %d", row.CostUSD, row.CostUnknownRequests)
	}
	if row.FirstRequestAt == nil {
		t.Fatal("first_request_at is nil")
	}
	firstRequestAt := *row.FirstRequestAt

	page, err := s.Conversations(ctx, ConversationFilter{Statuses: []string{"active"}, Model: modelB, Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Conversations) != 1 {
		t.Fatalf("conversations = %d, want 1", len(page.Conversations))
	}
	if page.Conversations[0].ID != row.ID {
		t.Fatalf("listed conversation = %s, want %s", page.Conversations[0].ID, row.ID)
	}
	replayed, err := s.IngestUsage(ctx, batch)
	if err != nil {
		t.Fatal(err)
	}
	if len(replayed.Inserted) != 0 || replayed.Duplicates != 2 {
		t.Fatalf("replay = inserted %d duplicates %d", len(replayed.Inserted), replayed.Duplicates)
	}
	afterReplay, err := s.Conversation(ctx, keyID, session)
	if err != nil {
		t.Fatal(err)
	}
	if afterReplay.Requests != 2 || afterReplay.TotalTokens != 30 || afterReplay.FirstRequestAt == nil || !afterReplay.FirstRequestAt.Equal(firstRequestAt) {
		t.Fatalf("replayed conversation = %+v", afterReplay)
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
	instance := createConversationTestCore(t, s)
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
	result, err := s.IngestUsage(ctx, usage.Batch{Instance: instance, Events: []usage.Event{{
		EventID: uuid.NewString(), RequestID: uuid.NewString(), OccurredAt: now,
		DownstreamKeyID: &keyID, PromptCacheKey: &session,
		Outcome: "success", AttemptCount: 1, TotalTokens: &total,
	}}})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Inserted) != 1 {
		t.Fatalf("inserted = %d, want 1", len(result.Inserted))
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
