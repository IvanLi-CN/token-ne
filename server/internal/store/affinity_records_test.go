package store

import (
	"encoding/base64"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
)

// TestAffinityRecordLimitBounds pins the bounded conversation page size: an
// absent limit is the default page, and an oversized one is capped before it
// reaches the database.
func TestAffinityRecordLimitBounds(t *testing.T) {
	for _, tc := range []struct {
		name  string
		limit int
		want  int
	}{
		{"absent", 0, defaultAffinityRecordLimit},
		{"negative", -1, defaultAffinityRecordLimit},
		{"one", 1, 1},
		{"default", defaultAffinityRecordLimit, defaultAffinityRecordLimit},
		{"capped", maxAffinityRecordLimit + 900, maxAffinityRecordLimit},
	} {
		if got := affinityRecordLimit(tc.limit); got != tc.want {
			t.Fatalf("%s: affinityRecordLimit(%d) = %d, want %d", tc.name, tc.limit, got, tc.want)
		}
	}
}

// TestAffinityRequestCursorRoundTrip keeps a page resumable at a boundary
// inside one occurred_at: the cursor carries both the timestamp and the event
// id, and a cursor this endpoint never minted is refused as a field error.
func TestAffinityRequestCursorRoundTrip(t *testing.T) {
	last := RequestSummary{EventID: uuid.NewString(), OccurredAt: time.Date(2026, 12, 7, 10, 0, 0, 123456000, time.UTC)}
	decoded, e := decodeAffinityRequestCursor(affinityRequestCursor(last))
	if e != nil {
		t.Fatal(e)
	}
	if decoded == nil || !decoded.Time.Equal(last.OccurredAt) || decoded.ID != last.EventID {
		t.Fatalf("round trip = %+v", decoded)
	}
	if page, e := decodeAffinityRequestCursor(""); e != nil || page != nil {
		t.Fatalf("absent cursor = %+v %v", page, e)
	}
	badID := base64.RawURLEncoding.EncodeToString([]byte(`{"t":"2026-12-07T10:00:00Z","id":"not-a-uuid"}`))
	badTime := base64.RawURLEncoding.EncodeToString([]byte(`{"id":"` + uuid.NewString() + `"}`))
	null := base64.RawURLEncoding.EncodeToString([]byte("null"))
	for _, raw := range []string{"not base64!", badID, badTime, null, base64.RawURLEncoding.EncodeToString(make([]byte, 4096))} {
		page, e := decodeAffinityRequestCursor(raw)
		var field *FieldError
		if page != nil || !errors.As(e, &field) || field.Path != "cursor" {
			t.Fatalf("cursor %q = %+v %v, want a cursor field error", raw, page, e)
		}
	}
}
