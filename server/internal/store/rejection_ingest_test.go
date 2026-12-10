package store

import (
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/usage"
)

func TestBuildRejectionRowsDeduplicatesConflictKeys(t *testing.T) {
	at := time.Date(2026, 12, 9, 12, 0, 1, 0, time.UTC)
	rows := buildRejectionRows([]usage.Rejection{
		{OccurredAt: at, RequestID: "req", Reason: "model_not_found", HTTPStatus: 404, Count: 2, Sampled: false},
		{OccurredAt: at, RequestID: "req", Reason: "model_not_found", HTTPStatus: 404, Count: 3, Sampled: true},
	})
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	if rows[0].Count != 3 || !rows[0].Sampled {
		t.Fatalf("merged row = %+v", rows[0])
	}
}

func TestBuildRejectionRowsNormalizesEquivalentInstants(t *testing.T) {
	at := time.Date(2026, 12, 9, 12, 0, 1, 0, time.UTC)
	sameInstant := at.In(time.FixedZone("UTC+08", 8*60*60))
	rows := buildRejectionRows([]usage.Rejection{
		{OccurredAt: at, RequestID: "req", Reason: "model_not_found", HTTPStatus: 404, Count: 2},
		{OccurredAt: sameInstant, RequestID: "req", Reason: "model_not_found", HTTPStatus: 404, Count: 3},
	})
	if len(rows) != 1 || rows[0].Count != 3 {
		t.Fatalf("rows = %+v, want one merged row", rows)
	}
}
