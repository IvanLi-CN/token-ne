package cores

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// A full 200-record active snapshot is bounded but legitimately larger than
// the old 64 KiB response cap. Active must accept it instead of treating a
// valid core answer as a protocol error.
func TestActiveAcceptsLargeSnapshot(t *testing.T) {
	instance := uuid.NewString()
	now := time.Now().UTC().Truncate(time.Millisecond)
	records := make([]ActiveRecord, 200)
	for i := range records {
		model := fmt.Sprintf("model-%d-%s", i, strings.Repeat("x", 100))
		upstream := uuid.NewString()
		records[i] = ActiveRecord{
			RequestID: fmt.Sprintf("req_%03d_%s", i, strings.Repeat("r", 40)), InstanceID: instance,
			DownstreamKeyID: new(string), PromptCacheKey: nil, RequestedModel: &model, ResolvedModel: &model,
			UpstreamID: &upstream, UpstreamModel: &model, Phase: "responding", StartedAt: now.Add(-time.Second),
			TTFTMS: intPtr(10), AttemptCount: 1, RequestBytes: 100, ResponseBytes: 200,
		}
	}
	body, err := json.Marshal(LiveActive{InstanceID: instance, CapturedAt: now, Active: records})
	if err != nil {
		t.Fatal(err)
	}
	if len(body) <= 65536 {
		t.Fatalf("fixture is only %d bytes; it does not cover the old cap", len(body))
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/v1/live" || r.Header.Get(InstanceHeader) != instance {
			http.Error(w, "bad request", 400)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(body)
	}))
	defer server.Close()

	active, err := NewClient("token").Active(t.Context(), server.Listener.Addr().String(), instance)
	if err != nil {
		t.Fatal(err)
	}
	if len(active.Active) != 200 {
		t.Fatalf("read %d records, want 200", len(active.Active))
	}
}

func TestActiveRejectsInvalidPhase(t *testing.T) {
	instance := uuid.NewString()
	now := time.Now().UTC()
	body, _ := json.Marshal(LiveActive{InstanceID: instance, CapturedAt: now, Active: []ActiveRecord{{
		RequestID: "req", InstanceID: instance, Phase: "streaming", StartedAt: now,
	}}})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(body)
	}))
	defer server.Close()
	if _, err := NewClient("token").Active(t.Context(), server.Listener.Addr().String(), instance); err == nil {
		t.Fatal("invalid phase must be rejected")
	}
}

// A core reports ttft_ms:null until the first semantic token. Null must survive
// the client decode and re-marshal as unknown, while a real zero stays zero.
func TestActiveRoundTripsUnknownTTFT(t *testing.T) {
	instance := uuid.NewString()
	now := time.Now().UTC().Truncate(time.Second)
	body := fmt.Sprintf(`{"instance_id":%q,"captured_at":%q,"active":[
{"request_id":"req_unknown","instance_id":%q,"phase":"requesting","started_at":%q,"ttft_ms":null,"attempt_count":1},
{"request_id":"req_zero","instance_id":%q,"phase":"responding","started_at":%q,"ttft_ms":0,"attempt_count":1}
]}`, instance, now.Format(time.RFC3339), instance, now.Format(time.RFC3339), instance, now.Format(time.RFC3339))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(body))
	}))
	defer server.Close()

	active, err := NewClient("token").Active(t.Context(), server.Listener.Addr().String(), instance)
	if err != nil {
		t.Fatal(err)
	}
	if active.Active[0].TTFTMS != nil {
		t.Fatalf("null ttft decoded as %v, want unknown", *active.Active[0].TTFTMS)
	}
	if active.Active[1].TTFTMS == nil || *active.Active[1].TTFTMS != 0 {
		t.Fatalf("zero ttft decoded as %v, want 0", active.Active[1].TTFTMS)
	}
	encoded, err := json.Marshal(active)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(encoded), `"ttft_ms":null`) || !strings.Contains(string(encoded), `"ttft_ms":0`) {
		t.Fatalf("re-encoded snapshot lost null/zero: %s", encoded)
	}
}

func intPtr(v int) *int { return &v }
