package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

type ledgerStub struct {
	ledger           store.Ledger
	ledgers          []store.Ledger
	mappings         []store.SourceMapping
	timeline         store.PriceTimeline
	archiveErr       error
	restoreErr       error
	lockErr          error
	ledgerErr        error
	setMappingCalled bool
}

func (s *ledgerStub) Ledgers(context.Context, bool) ([]store.Ledger, error) {
	return s.ledgers, nil
}
func (s *ledgerStub) Ledger(context.Context, string) (store.Ledger, error) {
	return s.ledger, s.ledgerErr
}
func (s *ledgerStub) LedgerScopes(context.Context, string) ([]store.LedgerScopeSummary, error) {
	return nil, nil
}
func (s *ledgerStub) CreateLedger(context.Context, store.CreateLedgerInput, store.Audit) (store.Ledger, error) {
	return s.ledger, nil
}
func (s *ledgerStub) RenameLedger(context.Context, string, string, store.Audit) error { return nil }
func (s *ledgerStub) ArchiveLedger(context.Context, string, string, store.Audit) error {
	return s.archiveErr
}
func (s *ledgerStub) RestoreLedger(context.Context, string, store.Audit) error {
	return s.restoreErr
}
func (s *ledgerStub) SetLedgerLock(context.Context, string, bool, store.Audit) error {
	return s.lockErr
}
func (s *ledgerStub) SourceMappings(context.Context, string) ([]store.SourceMapping, error) {
	return s.mappings, nil
}
func (s *ledgerStub) SetSourceMapping(context.Context, string, *string, string, string, store.Audit) error {
	s.setMappingCalled = true
	return nil
}
func (s *ledgerStub) DeleteSourceMapping(context.Context, string, *string, store.Audit) error {
	return nil
}
func (s *ledgerStub) LedgerTimeline(context.Context, string, *string) (store.PriceTimeline, error) {
	return s.timeline, nil
}

func ledgerCall(method, path, body, ledgerID string) *http.Request {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	if ledgerID != "" {
		r.SetPathValue("ledger_id", ledgerID)
	}
	return r.WithContext(context.WithValue(r.Context(), adminKey, store.Admin{Username: "tester"}))
}

func ledgerErrorBody(t *testing.T, w *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var out struct {
		Error map[string]any `json:"error"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode error body: %v (%s)", err, w.Body.String())
	}
	return out.Error
}

func TestPriceLedgerRestoreReturnsLedger(t *testing.T) {
	id := "11111111-1111-4111-8111-111111111111"
	api := priceLedgerAPI{repo: &ledgerStub{ledger: store.Ledger{ID: id, Name: "restored"}}}
	w := httptest.NewRecorder()
	api.restore(w, ledgerCall(http.MethodPost, "/api/price-ledgers/"+id+"/restore", "", id))
	if w.Code != http.StatusOK {
		t.Fatalf("restore status = %d, want 200", w.Code)
	}
	var got store.Ledger
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.ID != id {
		t.Fatalf("restore body = %s", w.Body.String())
	}
}

func TestPriceLedgerArchiveReportsBlockers(t *testing.T) {
	id := "22222222-2222-4222-8222-222222222222"
	api := priceLedgerAPI{repo: &ledgerStub{archiveErr: &store.LedgerBlockers{Models: []string{"m1", "m2"}}}}
	w := httptest.NewRecorder()
	api.archive(w, ledgerCall(http.MethodDelete, "/api/price-ledgers/"+id, "", id))
	if w.Code != http.StatusConflict {
		t.Fatalf("archive status = %d, want 409", w.Code)
	}
	body := ledgerErrorBody(t, w)
	if body["code"] != "price_ledger_blocked" {
		t.Fatalf("archive code = %v", body["code"])
	}
	if !strings.Contains(w.Body.String(), "m1,m2") {
		t.Fatalf("archive body does not list blockers: %s", w.Body.String())
	}
}

func TestPriceLedgerMappingMissingLedger(t *testing.T) {
	id := "33333333-3333-4333-8333-333333333333"
	stub := &ledgerStub{ledgerErr: store.ErrNotFound}
	api := priceLedgerAPI{repo: stub}
	w := httptest.NewRecorder()
	api.putMapping(w, ledgerCall(http.MethodPut, "/api/price-ledgers/"+id+"/source-mapping",
		`{"source_id":"builtin","source_model_id":"gpt-4o-mini"}`, id))
	if w.Code != http.StatusNotFound {
		t.Fatalf("mapping status = %d, want 404", w.Code)
	}
	if stub.setMappingCalled {
		t.Fatal("missing ledger still wrote a mapping")
	}
}

func TestPriceLedgerLockArchivedRejected(t *testing.T) {
	id := "44444444-4444-4444-8444-444444444444"
	api := priceLedgerAPI{repo: &ledgerStub{lockErr: store.ErrLedgerArchived}}
	w := httptest.NewRecorder()
	api.lock(w, ledgerCall(http.MethodPost, "/api/price-ledgers/"+id+"/lock", "", id))
	if w.Code != http.StatusConflict {
		t.Fatalf("lock status = %d, want 409", w.Code)
	}
	if code := ledgerErrorBody(t, w)["code"]; code != "price_ledger_archived" {
		t.Fatalf("lock code = %v", code)
	}
}

func TestPriceLedgerNameCountsRunes(t *testing.T) {
	name := strings.Repeat("价", 256)
	body, err := json.Marshal(map[string]string{"name": name})
	if err != nil {
		t.Fatal(err)
	}
	api := priceLedgerAPI{repo: &ledgerStub{ledger: store.Ledger{ID: "55555555-5555-4555-8555-555555555555", Name: name}}}
	w := httptest.NewRecorder()
	api.create(w, ledgerCall(http.MethodPost, "/api/price-ledgers", string(body), ""))
	if w.Code != http.StatusCreated {
		t.Fatalf("256-rune name status = %d, want 201 (%s)", w.Code, w.Body.String())
	}

	tooLong, err := json.Marshal(map[string]string{"name": name + "价"})
	if err != nil {
		t.Fatal(err)
	}
	w = httptest.NewRecorder()
	api.create(w, ledgerCall(http.MethodPost, "/api/price-ledgers", string(tooLong), ""))
	if w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("257-rune name status = %d, want 422", w.Code)
	}
	if !bytes.Contains(w.Body.Bytes(), []byte("validation_failed")) {
		t.Fatalf("257-rune body = %s", w.Body.String())
	}
}
