package live

import (
	"context"
	"testing"
	"time"
)

// TestAffinitySnapshotRebuildsEachWindow pins the publish-window boundary: every
// topic of one window shares one snapshot, and the next window must build a
// fresh one. A frozen clock cannot tell "per window" from "permanently cached"
// or from the per-hub-tick key this PR replaced, and both regressions would
// leave the cards' targets and captured_at frozen in production.
func TestAffinitySnapshotRebuildsEachWindow(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	clock := now
	f := &fakeQueries{}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return clock }})
	ctx := context.Background()
	if _, err := h.buildConversations(ctx, ConversationsParams{Limit: 50, Sort: "last_invocation"}, ActivePayload{}); err != nil {
		t.Fatal(err)
	}
	clock = now.Add(250 * time.Millisecond) // a new hub tick, still one window
	if _, err := h.buildUpstreams(ctx, UpstreamsParams{Window: "24h"}, ActivePayload{}); err != nil {
		t.Fatal(err)
	}
	if got := f.affinityCallCount(); got != 1 {
		t.Fatalf("snapshot builds inside one window = %d, want 1", got)
	}
	clock = now.Add(5 * time.Second) // the next publish window
	if _, err := h.buildUpstreams(ctx, UpstreamsParams{Window: "24h"}, ActivePayload{}); err != nil {
		t.Fatal(err)
	}
	if got := f.affinityCallCount(); got != 2 {
		t.Fatalf("snapshot builds across the window boundary = %d, want 2", got)
	}
}
