package httpapi

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

func TestCorrectionInputValidation(t *testing.T) {
	validID := uuid.NewString()
	cases := []struct {
		name string
		in   correctionRequest
		ok   bool
	}{
		{"valid", correctionRequest{EventIDs: []string{validID}, ModelID: "gpt-4o", Reason: "wrong binding"}, true},
		{"empty events", correctionRequest{EventIDs: nil, ModelID: "gpt-4o", Reason: "x"}, false},
		{"too many events", correctionRequest{EventIDs: make([]string, 1001), ModelID: "gpt-4o", Reason: "x"}, false},
		{"duplicate events", correctionRequest{EventIDs: []string{validID, validID}, ModelID: "gpt-4o", Reason: "x"}, false},
		{"invalid event", correctionRequest{EventIDs: []string{"not-a-uuid"}, ModelID: "gpt-4o", Reason: "x"}, false},
		{"empty model", correctionRequest{EventIDs: []string{validID}, ModelID: " ", Reason: "x"}, false},
		{"empty reason", correctionRequest{EventIDs: []string{validID}, ModelID: "gpt-4o", Reason: " "}, false},
		{"long reason", correctionRequest{EventIDs: []string{validID}, ModelID: "gpt-4o", Reason: strings.Repeat("a", 501)}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest("POST", "/", nil)
			if got := correctionInput(rec, req, &tc.in, true); got != tc.ok {
				t.Fatalf("correctionInput = %v, want %v", got, tc.ok)
			}
			if !tc.ok && rec.Code != 422 {
				t.Fatalf("status = %d, want 422", rec.Code)
			}
		})
	}
}

func TestCorrectionPreviewAllowsMissingReason(t *testing.T) {
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/", nil)
	in := correctionRequest{EventIDs: []string{uuid.NewString()}, ModelID: "gpt-4o"}
	if !correctionInput(rec, req, &in, false) {
		t.Fatalf("preview without reason should pass validation: %d", rec.Code)
	}
}

func TestCorrectionErrorMapping(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		status int
		code   string
	}{
		{"field", &store.FieldError{Path: "model_id", Reason: "missing", Kind: store.ErrReference}, 422, "validation_failed"},
		{"conflict", &store.CorrectionConflictError{EventIDs: []string{uuid.NewString()}}, 409, "correction_conflict"},
		{"pruned", &store.CorrectionEventPrunedError{EventIDs: []string{uuid.NewString()}}, 409, "event_pruned"},
		{"already undone", store.ErrCorrectionAlreadyUndone, 409, "correction_already_undone"},
		{"no op", store.ErrCorrectionNoOp, 422, "validation_failed"},
		{"not found", store.ErrNotFound, 404, "not_found"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest("POST", "/", nil)
			correctionError(rec, req, tc.err)
			if rec.Code != tc.status {
				t.Fatalf("status = %d, want %d", rec.Code, tc.status)
			}
			var payload struct {
				Error struct {
					Code string `json:"code"`
				} `json:"error"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
				t.Fatal(err)
			}
			if payload.Error.Code != tc.code {
				t.Fatalf("code = %q, want %q", payload.Error.Code, tc.code)
			}
		})
	}
}
