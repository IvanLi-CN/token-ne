package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/pricesnapshot"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

func TestPriceSnapshotEndpoints(t *testing.T) {
	h, fake, cfg, cookie := priceSyncTestAPI(t)
	snapshotID := uuid.NewString()
	now := time.Now().UTC()
	fake.snapshotState = store.PriceSnapshotState{
		Snapshot: &store.PriceSnapshot{
			ID: snapshotID, SourceID: store.PriceSnapshotSourceID, ContentHash: "hash-1",
			FetchedAt: now, CheckedAt: now,
			Rows: []store.PriceSnapshotRow{{SourceModelID: "openai/gpt-4o", Input: new(1.0)}},
		},
		CandidateCount: 1, Retained: 1, Reminder: true,
	}
	fake.snapshotRun = samplePriceRun()

	w := request(h, cfg, cookie, "GET", "/api/price-snapshots", "")
	if w.Code != http.StatusOK || strings.Contains(w.Body.String(), `"rows"`) {
		t.Fatalf("snapshot state: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/price-snapshots", "GET", w)

	SetPriceSnapshotRefresher(func(_ context.Context, trigger string) (pricesnapshot.FetchResult, error) {
		if trigger != "manual" {
			t.Fatalf("refresh trigger = %q", trigger)
		}
		return pricesnapshot.FetchResult{
			Snapshot: *fake.snapshotState.Snapshot, Changed: true, State: fake.snapshotState,
		}, nil
	})
	defer SetPriceSnapshotRefresher(nil)
	w = request(h, cfg, cookie, "POST", "/api/price-snapshots/refresh", "")
	if w.Code != http.StatusOK || strings.Contains(w.Body.String(), `"rows"`) ||
		strings.Contains(w.Body.String(), `"reminder":true`) {
		t.Fatalf("snapshot refresh: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/price-snapshots/refresh", "POST", w)

	w = request(h, cfg, cookie, "GET", "/api/price-snapshots/"+snapshotID+"/updates", "")
	if w.Code != http.StatusOK || fake.lastSnapshotID != snapshotID {
		t.Fatalf("snapshot updates: %d id=%s %s", w.Code, fake.lastSnapshotID, w.Body.String())
	}
	contract(t, "/api/price-snapshots/{snapshot_id}/updates", "GET", w)

	quoteID := fake.snapshotRun.Items[0].ID
	w = request(h, cfg, cookie, "POST", "/api/price-snapshots/"+snapshotID+"/apply",
		`{"quote_ids":["`+quoteID+`"]}`)
	if w.Code != http.StatusOK || fake.lastSnapshotID != snapshotID {
		t.Fatalf("snapshot apply: %d id=%s %s", w.Code, fake.lastSnapshotID, w.Body.String())
	}
	if len(fake.lastSnapshotApply.QuoteIDs) != 1 || fake.lastSnapshotApply.QuoteIDs[0] != quoteID {
		t.Fatalf("snapshot apply input = %+v", fake.lastSnapshotApply)
	}
	if fake.lastSnapshotAudit.Action != "price.snapshot.apply" ||
		fake.lastSnapshotAudit.TargetID == nil || *fake.lastSnapshotAudit.TargetID != snapshotID {
		t.Fatalf("snapshot apply audit = %+v", fake.lastSnapshotAudit)
	}
	contract(t, "/api/price-snapshots/{snapshot_id}/apply", "POST", w)

	w = request(h, cfg, cookie, "POST", "/api/price-snapshots/"+snapshotID+"/dismiss", "")
	if w.Code != http.StatusNoContent || fake.lastSnapshotID != snapshotID {
		t.Fatalf("snapshot dismiss: %d id=%s %s", w.Code, fake.lastSnapshotID, w.Body.String())
	}
	if fake.lastSnapshotAudit.Action != "price.snapshot.dismiss" ||
		fake.lastSnapshotAudit.TargetID == nil || *fake.lastSnapshotAudit.TargetID != snapshotID {
		t.Fatalf("snapshot dismiss audit = %+v", fake.lastSnapshotAudit)
	}
	contract(t, "/api/price-snapshots/{snapshot_id}/dismiss", "POST", w)
}

func TestPriceSnapshotEndpointsRequirePriceSync(t *testing.T) {
	h, fake, cfg, cookie := priceSyncTestAPI(t)
	fake.featureStates["prices.sync"] = store.FeatureState{
		Key: "prices.sync", Value: json.RawMessage(`false`), Revision: 2,
	}
	w := request(h, cfg, cookie, "GET", "/api/price-snapshots", "")
	if w.Code != http.StatusForbidden {
		t.Fatalf("snapshot state gate: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/price-snapshots", "GET", w)
}
