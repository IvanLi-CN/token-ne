package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/cores"
	"github.com/google/uuid"
)

// The public gauge must keep the core's bounded overflow: dropping it would
// undercount requests the core omitted from its 200-record active window.
func TestPublicCorePeerCountsActivePlusOverflow(t *testing.T) {
	instance := uuid.NewString()
	now := time.Now().UTC().Truncate(time.Second)
	active := []map[string]any{
		{"request_id": "a", "instance_id": instance, "phase": "requesting", "started_at": now.Add(-2 * time.Second).Format(time.RFC3339Nano), "attempt_count": 1, "request_bytes": 1, "response_bytes": 0},
		{"request_id": "b", "instance_id": instance, "phase": "responding", "started_at": now.Add(-time.Second).Format(time.RFC3339Nano), "attempt_count": 2, "request_bytes": 1, "response_bytes": 2},
	}
	body, err := json.Marshal(map[string]any{
		"instance_id": instance,
		"captured_at": now.Format(time.RFC3339Nano),
		"overflow":    3,
		"active":      active,
	})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/v1/live" {
			t.Errorf("unexpected path %s", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(body)
	}))
	defer server.Close()

	peer := publicCorePeer{client: cores.NewClient("control-token")}
	observation, err := peer.Active(context.Background(), strings.TrimPrefix(server.URL, "http://"), instance)
	if err != nil {
		t.Fatal(err)
	}
	if observation.Inflight != len(active)+3 {
		t.Fatalf("inflight = %d, want %d", observation.Inflight, len(active)+3)
	}
	if !observation.CapturedAt.Equal(now) {
		t.Fatalf("captured_at = %s, want %s", observation.CapturedAt, now)
	}
}
