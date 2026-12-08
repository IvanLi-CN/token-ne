package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/pricesource"
	"github.com/google/uuid"
)

func quoteAudit(action string) Audit {
	return Audit{Actor: "price-quote-ledger-test", Action: action, TargetType: "price_sync_run", Payload: []byte(`{}`)}
}

func findLedgerQuote(t *testing.T, run PriceSyncRun, ledgerID string, upstreamID *string) PriceQuote {
	t.Helper()
	for _, q := range run.Items {
		if q.LedgerID != ledgerID {
			continue
		}
		if (q.UpstreamID == nil) != (upstreamID == nil) {
			continue
		}
		if q.UpstreamID != nil && *q.UpstreamID != *upstreamID {
			continue
		}
		return q
	}
	t.Fatalf("no quote for ledger %s upstream=%v in run %s", ledgerID, upstreamID, run.ID)
	return PriceQuote{}
}

// One mapping produces one quote per ledger scope, applying it reprices the
// shared ledger and enqueues one job per bound model, and the mapping identity,
// timeline version and ledger lock all participate in the baseline.
func TestPriceQuoteLedgerScopeApplyIntegration(t *testing.T) {
	ctx, s := priceTestStore(t)
	suffix := uuid.NewString()[:8]
	first := "quote-first-" + suffix
	second := "quote-second-" + suffix
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		for _, step := range []struct {
			sql  string
			args []any
		}{
			{"delete from price_sync_runs where source_id='builtin'", nil},
			{"delete from audit_events where actor=$1", []any{"price-quote-ledger-test"}},
			{"delete from pricing_recalc_batches where requested_models && $1::text[]", []any{[]string{first, second}}},
			{"delete from model_price_ledger_bindings where model_id=any($1::text[])", []any{[]string{first, second}}},
			{"delete from models where model_id=any($1::text[])", []any{[]string{first, second}}},
		} {
			if _, err := s.Pool.Exec(cleanup, step.sql, step.args...); err != nil {
				t.Logf("cleanup %q: %v", step.sql, err)
			}
		}
	})

	created := testModel(t, ctx, s, first, Billing{Input: price(1), Output: price(2)})
	if created.PriceLedgerID == nil {
		t.Fatal("created model has no ledger")
	}
	ledgerID := *created.PriceLedgerID
	testModel(t, ctx, s, second, Billing{})
	if _, err := s.BindModelToLedger(ctx, second, ledgerID, quoteAudit("model.price_ledger.bind")); err != nil {
		t.Fatal(err)
	}
	if err := s.SetSourceMapping(ctx, ledgerID, nil, pricesource.BuiltinID, "openai/gpt-4o-2024-11-20", quoteAudit("price_ledger.source_mapping.set")); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = s.Pool.Exec(cleanup, "delete from price_ledger_source_mappings where ledger_id=$1", ledgerID)
	})

	run, err := s.SyncPriceSource(ctx, pricesource.BuiltinID, quoteAudit("price.quote_fetch"))
	if err != nil {
		t.Fatal(err)
	}
	quote := findLedgerQuote(t, run, ledgerID, nil)
	if quote.MatchMethod != "explicit" || quote.Status != "safe" || quote.Proposed == nil {
		t.Fatalf("quote = %+v, want an explicit safe quote", quote)
	}

	// Changing the mapping invalidates the generated baseline.
	if err := s.SetSourceMapping(ctx, ledgerID, nil, pricesource.BuiltinID, "openai/gpt-4o-2024-08-06", quoteAudit("price_ledger.source_mapping.set")); err != nil {
		t.Fatal(err)
	}
	before, err := s.LedgerTimeline(ctx, ledgerID, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.ApplyPriceSyncRun(ctx, run.ID, PriceSyncApplyInput{QuoteIDs: []string{quote.ID}}, quoteAudit("price.quote_apply")); !errors.Is(err, ErrStalePriceQuote) {
		t.Fatalf("mapping change apply = %v, want ErrStalePriceQuote", err)
	}
	unchanged, err := s.LedgerTimeline(ctx, ledgerID, nil)
	if err != nil {
		t.Fatal(err)
	}
	if unchanged.Version != before.Version {
		t.Fatalf("stale apply published version %d -> %d", before.Version, unchanged.Version)
	}

	// A fresh sync uses the new mapping and produces a valid quote.
	run, err = s.SyncPriceSource(ctx, pricesource.BuiltinID, quoteAudit("price.quote_fetch"))
	if err != nil {
		t.Fatal(err)
	}
	quote = findLedgerQuote(t, run, ledgerID, nil)

	// The ledger lock requires force_locked.
	if err := s.SetLedgerLock(ctx, ledgerID, true, quoteAudit("price_ledger.lock")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ApplyPriceSyncRun(ctx, run.ID, PriceSyncApplyInput{QuoteIDs: []string{quote.ID}}, quoteAudit("price.quote_apply")); !errors.Is(err, ErrPriceLedgerLocked) {
		t.Fatalf("locked apply = %v, want ErrPriceLedgerLocked", err)
	}
	if err := s.SetLedgerLock(ctx, ledgerID, false, quoteAudit("price_ledger.unlock")); err != nil {
		t.Fatal(err)
	}

	applied, err := s.ApplyPriceSyncRun(ctx, run.ID, PriceSyncApplyInput{QuoteIDs: []string{quote.ID}}, quoteAudit("price.quote_apply"))
	if err != nil {
		t.Fatalf("apply quote: %v", err)
	}
	if len(applied.AppliedQuoteIDs) == 0 || applied.AppliedQuoteIDs[0] != quote.ID {
		t.Fatalf("applied quote ids = %+v", applied.AppliedQuoteIDs)
	}

	timeline, err := s.LedgerTimeline(ctx, ledgerID, nil)
	if err != nil {
		t.Fatal(err)
	}
	if timeline.Current == nil || !sameBilling(timeline.Current.Billing, *quote.Proposed) {
		t.Fatalf("timeline current = %+v, want the quoted %+v", timeline.Current, *quote.Proposed)
	}
	var jobs int
	if err := s.Pool.QueryRow(ctx, `select count(*)
from pricing_recalc_jobs j
join pricing_recalc_batches b on b.id=j.batch_id
where b.origin='auto' and j.model_id=any($1::text[])`, []string{first, second}).Scan(&jobs); err != nil {
		t.Fatal(err)
	}
	if jobs != 2 {
		t.Fatalf("recalc jobs = %d, want one per bound model (2)", jobs)
	}

	// The applied baseline is consumed; re-applying it is stale.
	if _, err := s.ApplyPriceSyncRun(ctx, run.ID, PriceSyncApplyInput{QuoteIDs: []string{quote.ID}}, quoteAudit("price.quote_apply")); !errors.Is(err, ErrStalePriceQuote) {
		t.Fatalf("re-apply = %v, want ErrStalePriceQuote", err)
	}
}
