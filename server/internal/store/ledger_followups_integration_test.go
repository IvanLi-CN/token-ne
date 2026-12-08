package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
)

// A source fill that does not change the billing must still persist the scope
// mapping; otherwise the scope silently stops producing quotes.
func TestNoOpTimelineSavePersistsMappingIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	modelID := "mapping-noop-" + suffix
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = s.Pool.Exec(cleanup, "delete from price_ledger_source_mappings where ledger_id in (select price_ledger_id from models where model_id=$1)", modelID)
		_, _ = s.Pool.Exec(cleanup, "delete from model_price_ledger_bindings where model_id=$1", modelID)
		_, _ = s.Pool.Exec(cleanup, "delete from models where model_id=$1", modelID)
	})
	m := testModel(t, ctx, s, modelID, Billing{Input: price(2), Output: price(8)})
	timeline, err := s.PriceTimeline(ctx, modelID, nil)
	if err != nil {
		t.Fatal(err)
	}
	segments := make([]TimelineSegmentInput, len(timeline.Segments))
	for i, segment := range timeline.Segments {
		segments[i] = TimelineSegmentInput{
			ValidFrom: segment.ValidFrom,
			ValidTo:   segment.ValidTo,
			Locked:    segment.Locked,
			Billing:   segment.Billing,
		}
	}
	if _, err := s.SavePriceTimeline(ctx, modelID, nil, timeline.Version, segments, "same timeline", false, false,
		&SourceMappingInput{SourceID: "builtin", SourceModelID: "gpt-4o-mini"}, priceAudit()); err != nil {
		t.Fatal(err)
	}
	mappings, err := s.SourceMappings(ctx, *m.PriceLedgerID)
	if err != nil {
		t.Fatal(err)
	}
	if len(mappings) != 1 || mappings[0].SourceModelID != "gpt-4o-mini" {
		t.Fatalf("mappings = %+v, want the no-op save's mapping", mappings)
	}
}

// The ledger lock covers upstream overrides even when the override itself was
// saved unlocked; deleting it must require the explicit confirmation.
func TestOverrideDeleteRequiresLedgerUnlockIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	modelID := "override-lock-" + suffix
	upstreamID := addUpstream(t, ctx, s, "override-lock-up-"+suffix)
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = s.Pool.Exec(cleanup, "delete from model_prices where model_id=$1", modelID)
		_, _ = s.Pool.Exec(cleanup, "delete from model_price_ledger_bindings where model_id=$1", modelID)
		_, _ = s.Pool.Exec(cleanup, "delete from models where model_id=$1", modelID)
		_, _ = s.Pool.Exec(cleanup, "delete from upstreams where id=$1", upstreamID)
	})
	m := testModel(t, ctx, s, modelID, Billing{Input: price(2), Output: price(8)})
	if _, err := s.SaveUpstreamPrice(ctx, modelID, upstreamID, Billing{Input: price(4), Output: price(9)}, false, false, priceAudit()); err != nil {
		t.Fatal(err)
	}
	if err := s.SetLedgerLock(ctx, *m.PriceLedgerID, true, priceAudit()); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteUpstreamPrice(ctx, modelID, upstreamID, false, priceAudit()); !errors.Is(err, ErrPriceLedgerLocked) {
		t.Fatalf("delete under ledger lock = %v, want ErrPriceLedgerLocked", err)
	}
	if err := s.SetLedgerLock(ctx, *m.PriceLedgerID, false, priceAudit()); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteUpstreamPrice(ctx, modelID, upstreamID, false, priceAudit()); err != nil {
		t.Fatalf("delete after unlock: %v", err)
	}
}

// A create that names an existing ledger must use it directly instead of
// minting a model-ID ledger and rebinding away from it.
func TestCreateWithLedgerSkipsInitialLedgerIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	ledger, err := s.CreateLedger(ctx, CreateLedgerInput{Name: "create-shared-" + suffix}, priceAudit())
	if err != nil {
		t.Fatal(err)
	}
	modelID := "create-ledger-" + suffix
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = s.Pool.Exec(cleanup, "delete from model_price_ledger_bindings where model_id=$1", modelID)
		_, _ = s.Pool.Exec(cleanup, "delete from models where model_id=$1", modelID)
		_, _ = s.Pool.Exec(cleanup, "delete from price_ledgers where id=$1", ledger.ID)
	})
	m, err := s.SaveModelWithLedger(ctx, Model{ID: modelID, Enabled: true}, true, &ledger.ID, priceAudit())
	if err != nil {
		t.Fatal(err)
	}
	if m.PriceLedgerID == nil || *m.PriceLedgerID != ledger.ID {
		t.Fatalf("model ledger = %v, want %s", m.PriceLedgerID, ledger.ID)
	}
	var orphan int
	if err := s.Pool.QueryRow(ctx, `select count(*) from price_ledgers where name=$1`, modelID).Scan(&orphan); err != nil {
		t.Fatal(err)
	}
	if orphan != 0 {
		t.Fatalf("create minted %d model-ID ledgers, want none", orphan)
	}
	var bindings int
	if err := s.Pool.QueryRow(ctx, `select count(*) from model_price_ledger_bindings where model_id=$1`, modelID).Scan(&bindings); err != nil {
		t.Fatal(err)
	}
	if bindings != 1 {
		t.Fatalf("bindings = %d, want exactly one", bindings)
	}
}

// Locking an archived ledger must not silently succeed.
func TestLockArchivedLedgerRejectedIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	ledger, err := s.CreateLedger(ctx, CreateLedgerInput{Name: "archived-lock-" + suffix}, priceAudit())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = s.Pool.Exec(cleanup, "delete from price_ledgers where id=$1", ledger.ID)
	})
	if err := s.ArchiveLedger(ctx, ledger.ID, "test", priceAudit()); err != nil {
		t.Fatal(err)
	}
	if err := s.SetLedgerLock(ctx, ledger.ID, true, priceAudit()); !errors.Is(err, ErrLedgerArchived) {
		t.Fatalf("lock archived ledger = %v, want ErrLedgerArchived", err)
	}
}
