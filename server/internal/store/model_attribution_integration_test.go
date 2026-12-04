package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestModelAttributionCorrectionIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)
	modelA, modelB, modelC := "attr-a-"+suffix, "attr-b-"+suffix, "attr-c-"+suffix
	cleanPriceState(t, ctx, s, []string{modelA, modelB, modelC}, nil, instance, version)
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = s.Pool.Exec(cleanupCtx, "delete from usage_model_attribution_corrections where actor=$1", "test-correction")
		_, _ = s.Pool.Exec(cleanupCtx, "delete from audit_events where actor=$1", "test-correction")
	})
	testModel(t, ctx, s, modelA, Billing{Input: price(1), Output: price(2)})
	testModel(t, ctx, s, modelB, Billing{Input: price(10), Output: price(20)})
	testModel(t, ctx, s, modelC, Billing{Input: price(100), Output: price(200)})

	event := testEvent(instance, version, modelA, nil, 1000, 0, 1000)
	event.OccurredAt = time.Now().UTC()
	ingestOne(t, ctx, s, instance, event)

	preview, err := s.PreviewModelAttributionCorrection(ctx, []string{event.EventID}, modelB)
	if err != nil {
		t.Fatal(err)
	}
	if preview.Selected != 1 || preview.Updated != 1 || preview.NoOp != 0 || preview.UnknownCost != 0 {
		t.Fatalf("preview = %+v", preview)
	}
	audit := Audit{Actor: "test-correction", Action: "usage.model_attribution.correct", TargetType: "usage_model_attribution_correction", Payload: []byte(`{}`)}
	first, err := s.ApplyModelAttributionCorrection(ctx, audit, []string{event.EventID}, modelB, "wrong binding")
	if err != nil {
		t.Fatal(err)
	}
	if first.Status != "applied" || first.EventCount != 1 || first.Selected != 1 {
		t.Fatalf("first batch = %+v", first)
	}
	assertCorrectionEvent(t, ctx, s, event.EventID, modelB, true)

	detail, err := s.ModelAttributionCorrection(ctx, first.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(detail.Items) != 1 || detail.Items[0].OldModel == nil || *detail.Items[0].OldModel != modelA || detail.Items[0].NewModel != modelB {
		t.Fatalf("detail items = %+v", detail.Items)
	}
	list, err := s.ModelAttributionCorrections(ctx, ModelAttributionCorrectionFilter{Actor: new("test-correction"), Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].ID != first.ID || list[0].Items != nil {
		t.Fatalf("list = %+v", list)
	}

	second, err := s.ApplyModelAttributionCorrection(ctx, audit, []string{event.EventID}, modelC, "second correction")
	if err != nil {
		t.Fatal(err)
	}
	var conflict *CorrectionConflictError
	if _, err := s.UndoModelAttributionCorrection(ctx, first.ID, uuid.NewString(), audit); !errors.As(err, &conflict) {
		t.Fatalf("undo first = %v, want conflict", err)
	}
	if _, err := s.UndoModelAttributionCorrection(ctx, second.ID, uuid.NewString(), audit); err != nil {
		t.Fatal(err)
	}
	assertCorrectionEvent(t, ctx, s, event.EventID, modelB, true)
	if _, err := s.UndoModelAttributionCorrection(ctx, first.ID, uuid.NewString(), audit); err != nil {
		t.Fatal(err)
	}
	assertCorrectionEvent(t, ctx, s, event.EventID, modelA, true)

	third, err := s.ApplyModelAttributionCorrection(ctx, audit, []string{event.EventID}, modelB, "prune case")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, "delete from usage_events where event_id=$1", event.EventID); err != nil {
		t.Fatal(err)
	}
	var pruned *CorrectionEventPrunedError
	if _, err := s.UndoModelAttributionCorrection(ctx, third.ID, uuid.NewString(), audit); !errors.As(err, &pruned) {
		t.Fatalf("undo pruned = %v, want pruned", err)
	}
}

func assertCorrectionEvent(t *testing.T, ctx context.Context, s *Store, eventID, model string, wantCost bool) {
	t.Helper()
	var resolved *string
	var cost *string
	if err := s.Pool.QueryRow(ctx, "select resolved_model,cost_usd::text from usage_events where event_id=$1", eventID).Scan(&resolved, &cost); err != nil {
		t.Fatal(err)
	}
	if resolved == nil || *resolved != model {
		t.Fatalf("resolved_model = %v, want %s", resolved, model)
	}
	if wantCost != (cost != nil) {
		t.Fatalf("cost = %v, want present=%v", cost, wantCost)
	}
}
