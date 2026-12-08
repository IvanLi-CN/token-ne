package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
)

// Two models bound to one ledger must both read the ledger's global timeline.
// Before the fix the segment rows were attached through a timeline-id map that
// kept only the last bound model's object, so every other model reported a
// pricing gap and null prices.
func TestSharedLedgerServesEveryBoundModelIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	first := "shared-a-" + suffix
	second := "shared-b-" + suffix
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = s.Pool.Exec(cleanupCtx, "delete from model_price_ledger_bindings where model_id=any($1::text[])", []string{first, second})
		_, _ = s.Pool.Exec(cleanupCtx, "delete from models where model_id=any($1::text[])", []string{first, second})
	})

	created := testModel(t, ctx, s, first, Billing{Input: price(3), Output: price(15)})
	if created.PriceLedgerID == nil || *created.PriceLedgerID == "" {
		t.Fatal("created model has no price ledger")
	}
	ledgerID := *created.PriceLedgerID
	testModel(t, ctx, s, second, Billing{})
	audit := Audit{Actor: "test", Action: "model.price_ledger.bind", TargetType: "model", TargetID: &second, Payload: []byte(`{}`)}
	if _, err := s.BindModelToLedger(ctx, second, ledgerID, audit); err != nil {
		t.Fatalf("bind second model: %v", err)
	}
	var intervals, open int
	if err := s.Pool.QueryRow(ctx, `select count(*), count(*) filter (where released_at is null)
from model_price_ledger_bindings where model_id=$1`, second).Scan(&intervals, &open); err != nil {
		t.Fatal(err)
	}
	if intervals != 2 || open != 1 {
		t.Fatalf("bindings = %d rows, %d open, want 2 rows and exactly one open interval", intervals, open)
	}

	models, err := s.Models(ctx)
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string]Model{}
	for _, m := range models {
		byID[m.ID] = m
	}
	for _, id := range []string{first, second} {
		m, ok := byID[id]
		if !ok {
			t.Fatalf("model %s missing from listing", id)
		}
		if m.PricingGap {
			t.Fatalf("model %s reports a pricing gap despite a priced shared ledger", id)
		}
		if m.Billing.Input == nil || *m.Billing.Input != 3 || m.Billing.Output == nil || *m.Billing.Output != 15 {
			t.Fatalf("model %s billing = %+v, want input 3 / output 15", id, m.Billing)
		}
		if m.CurrentPrice == nil || m.CurrentPrice.PriceRevisionID == "" {
			t.Fatalf("model %s current price = %+v, want the shared revision", id, m.CurrentPrice)
		}
	}
}

// Migrated models carry a "-infinity" lower bound. Ingestion must decode that
// PostgreSQL sentinel instead of failing the whole batch, which is what a plain
// time.Time JSON decode does.
func TestIngestDecodesUnboundedBindingIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	modelID := "unbounded-" + suffix
	instance, version := registerUsageSource(t, ctx, s, suffix)
	cleanPriceState(t, ctx, s, []string{modelID}, nil, instance, version)

	testModel(t, ctx, s, modelID, Billing{Input: price(2), Output: price(8)})
	if _, err := s.Pool.Exec(ctx, "update model_price_ledger_bindings set effective_at='-infinity' where model_id=$1 and released_at is null", modelID); err != nil {
		t.Fatal(err)
	}
	e := testEvent(instance, version, modelID, nil, 1_000_000, 0, 500_000)
	ingestOne(t, ctx, s, instance, e)
	cost, revision, _, _ := storedEvent(t, ctx, s, e.EventID)
	if cost == nil || revision == nil {
		t.Fatalf("event cost = %v revision = %v, want a price from the unbounded binding", cost, revision)
	}
}

// Archiving a ledger with live bound models must name them so the caller can
// unbind the right rows.
func TestArchiveLedgerReportsBlockersIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	modelID := "ledger-blocker-" + uuid.NewString()[:8]
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = s.Pool.Exec(cleanup, "delete from audit_events where target_id=$1", modelID)
		_, _ = s.Pool.Exec(cleanup, "delete from model_price_ledger_bindings where model_id=$1", modelID)
		_, _ = s.Pool.Exec(cleanup, "delete from models where model_id=$1", modelID)
	})
	created := testModel(t, ctx, s, modelID, Billing{Input: price(1), Output: price(2)})
	if created.PriceLedgerID == nil {
		t.Fatal("created model has no ledger")
	}
	err := s.ArchiveLedger(ctx, *created.PriceLedgerID, "", Audit{Actor: "test", Action: "price_ledger.archive", TargetType: "price_ledger", Payload: []byte(`{}`)})
	var blockers *LedgerBlockers
	if !errors.As(err, &blockers) {
		t.Fatalf("archive = %v, want *LedgerBlockers", err)
	}
	if len(blockers.Models) != 1 || blockers.Models[0] != modelID {
		t.Fatalf("blockers = %+v, want [%s]", blockers.Models, modelID)
	}
}
