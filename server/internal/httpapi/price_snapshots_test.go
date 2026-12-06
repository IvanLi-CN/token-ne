package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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

func TestPriceSnapshotEndpointsKeepPendingReminder(t *testing.T) {
	h, fake, cfg, cookie := priceSyncTestAPI(t)
	snapshotID := uuid.NewString()
	now := time.Now().UTC()
	fake.snapshotState = store.PriceSnapshotState{
		Snapshot:       &store.PriceSnapshot{ID: snapshotID, SourceID: store.PriceSnapshotSourceID, FetchedAt: now, CheckedAt: now},
		CandidateCount: 2, Retained: 1, Reminder: true,
	}
	setSnapshotRefresher(t, pricesnapshot.FetchResult{Snapshot: *fake.snapshotState.Snapshot, Changed: false, State: fake.snapshotState})

	w := request(h, cfg, cookie, "POST", "/api/price-snapshots/refresh", "")
	if w.Code != http.StatusOK {
		t.Fatalf("unchanged refresh: %d %s", w.Code, w.Body.String())
	}
	var body struct {
		Reminder       bool `json:"reminder"`
		CandidateCount int  `json:"candidate_count"`
		Changed        bool `json:"changed"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Changed || !body.Reminder || body.CandidateCount != 2 {
		t.Fatalf("unchanged refresh body = %+v", body)
	}

	setSnapshotRefresher(t, pricesnapshot.FetchResult{Snapshot: *fake.snapshotState.Snapshot, Changed: true, State: fake.snapshotState})
	w = request(h, cfg, cookie, "POST", "/api/price-snapshots/refresh", "")
	if w.Code != http.StatusOK || strings.Contains(w.Body.String(), `"reminder":true`) {
		t.Fatalf("changed refresh: %d %s", w.Code, w.Body.String())
	}
}

func TestPriceSnapshotRefreshErrors(t *testing.T) {
	h, _, cfg, cookie := priceSyncTestAPI(t)

	SetPriceSnapshotRefresher(nil)
	if w := request(h, cfg, cookie, "POST", "/api/price-snapshots/refresh", ""); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("missing refresher: %d %s", w.Code, w.Body.String())
	}

	setSnapshotRefresherError(t, fmt.Errorf("remote: %w", pricesnapshot.ErrFetch))
	w := request(h, cfg, cookie, "POST", "/api/price-snapshots/refresh", "")
	if w.Code != http.StatusBadGateway || strings.Contains(w.Body.String(), "remote:") {
		t.Fatalf("fetch error: %d %s", w.Code, w.Body.String())
	}

	setSnapshotRefresherError(t, errors.New("db down"))
	w = request(h, cfg, cookie, "POST", "/api/price-snapshots/refresh", "")
	if w.Code != http.StatusServiceUnavailable || strings.Contains(w.Body.String(), "db down") {
		t.Fatalf("storage error: %d %s", w.Code, w.Body.String())
	}
}

func TestPriceSnapshotRoutesRequirePriceSync(t *testing.T) {
	for _, tc := range []struct {
		method, path, body string
	}{
		{"GET", "/api/price-snapshots", ""},
		{"POST", "/api/price-snapshots/refresh", ""},
		{"GET", "/api/price-snapshots/" + uuid.NewString() + "/updates", ""},
		{"POST", "/api/price-snapshots/" + uuid.NewString() + "/apply", `{"quote_ids":["q"]}`},
		{"POST", "/api/price-snapshots/" + uuid.NewString() + "/dismiss", ""},
	} {
		t.Run(tc.method+tc.path, func(t *testing.T) {
			h, fake, cfg, cookie := priceSyncTestAPI(t)
			fake.featureStates["prices.sync"] = store.FeatureState{Key: "prices.sync", Value: json.RawMessage(`false`), Revision: 2}
			w := request(h, cfg, cookie, tc.method, tc.path, tc.body)
			if w.Code != http.StatusForbidden {
				t.Fatalf("gate: %d %s", w.Code, w.Body.String())
			}
		})
	}
}

func TestPriceSnapshotRouteErrors(t *testing.T) {
	h, fake, cfg, cookie := priceSyncTestAPI(t)
	fake.snapshotRun = samplePriceRun()
	missing := uuid.NewString()

	for _, tc := range []struct {
		name, method, path, body string
		status                   int
	}{
		{"updates bad uuid", "GET", "/api/price-snapshots/not-a-uuid/updates", "", 400},
		{"dismiss bad uuid", "POST", "/api/price-snapshots/not-a-uuid/dismiss", "", 400},
		{"apply bad uuid", "POST", "/api/price-snapshots/not-a-uuid/apply", `{"quote_ids":["q"]}`, 400},
		{"apply empty", "POST", "/api/price-snapshots/" + missing + "/apply", `{"quote_ids":[]}`, 422},
		{"apply duplicate", "POST", "/api/price-snapshots/" + missing + "/apply", `{"quote_ids":["q","q"]}`, 422},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := request(h, cfg, cookie, tc.method, tc.path, tc.body)
			if w.Code != tc.status {
				t.Fatalf("%s: %d %s", tc.name, w.Code, w.Body.String())
			}
		})
	}
}

func setSnapshotRefresher(t *testing.T, result pricesnapshot.FetchResult) {
	t.Helper()
	SetPriceSnapshotRefresher(func(context.Context, string) (pricesnapshot.FetchResult, error) {
		return result, nil
	})
	t.Cleanup(func() { SetPriceSnapshotRefresher(nil) })
}

func setSnapshotRefresherError(t *testing.T, err error) {
	t.Helper()
	SetPriceSnapshotRefresher(func(context.Context, string) (pricesnapshot.FetchResult, error) {
		return pricesnapshot.FetchResult{}, err
	})
	t.Cleanup(func() { SetPriceSnapshotRefresher(nil) })
}
