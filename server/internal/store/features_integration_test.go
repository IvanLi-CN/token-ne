package store

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestSetFeatureStateRoundTripIntegration(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	s, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)

	suffix := uuid.NewString()[:8]
	existingKey := "test.feature.existing." + suffix
	freshKey := "test.feature.fresh." + suffix
	keys := []string{existingKey, freshKey}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from audit_events where target_id = any($1::text[])`, keys)
		_, _ = s.Pool.Exec(cleanupCtx, `delete from feature_states where key = any($1::text[])`, keys)
	})

	if err := s.SeedFeatureState(ctx, existingKey, json.RawMessage(`false`)); err != nil {
		t.Fatal(err)
	}
	audit := func(action string) Audit {
		return Audit{Actor: "test", Action: action, TargetType: "feature", TargetID: &existingKey, Payload: json.RawMessage(`{}`)}
	}

	state, err := s.SetFeatureState(ctx, existingKey, json.RawMessage(`true`), 1, "alice", audit("feature.update"))
	if err != nil {
		t.Fatalf("update seeded feature: %v", err)
	}
	if state.Revision != 2 || string(state.Value) != "true" || state.UpdatedBy == nil || *state.UpdatedBy != "alice" {
		t.Fatalf("updated state = %+v", state)
	}

	if _, err = s.SetFeatureState(ctx, existingKey, json.RawMessage(`false`), 1, "alice", audit("feature.update")); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale revision = %v, want ErrConflict", err)
	}
	if _, err = s.SetFeatureState(ctx, existingKey, json.RawMessage(`false`), 0, "alice", audit("feature.update")); !errors.Is(err, ErrConflict) {
		t.Fatalf("create over existing row = %v, want ErrConflict", err)
	}

	freshAudit := audit("feature.create")
	freshAudit.TargetID = &freshKey
	state, err = s.SetFeatureState(ctx, freshKey, json.RawMessage(`7`), 0, "alice", freshAudit)
	if err != nil {
		t.Fatalf("create feature: %v", err)
	}
	if state.Revision != 1 || string(state.Value) != "7" {
		t.Fatalf("created state = %+v", state)
	}
}
