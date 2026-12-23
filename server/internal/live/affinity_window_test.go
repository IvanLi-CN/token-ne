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

// The affinity topics refresh on independent phases. A 2s cache keyed by a
// wall-clock bucket lets one build at 1.9s and the other at 2.0s fall into
// different windows; the snapshot cache lifetime starts at the build instead.
func TestAffinitySnapshotStraddlesPublishWindowBoundary(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	clock := now.Add(1900 * time.Millisecond)
	f := &fakeQueries{}
	h := NewHub(Options{Queries: f, Now: func() time.Time { return clock }})
	ctx := context.Background()
	conversations, err := h.buildConversations(ctx, ConversationsParams{Limit: 50, Sort: "last_invocation"}, ActivePayload{})
	if err != nil {
		t.Fatal(err)
	}
	clock = now.Add(2 * time.Second)
	upstreams, err := h.buildUpstreams(ctx, UpstreamsParams{Window: "24h"}, ActivePayload{})
	if err != nil {
		t.Fatal(err)
	}
	if got := f.affinityCallCount(); got != 1 {
		t.Fatalf("snapshot builds across the 2s boundary = %d, want 1", got)
	}
	if got, want := upstreams.(UpstreamsPayload).CapturedAt, conversations.(ConversationsPayload).CapturedAt; !got.Equal(want) {
		t.Fatalf("captured_at across phases = %s/%s", got, want)
	}
	clock = now.Add(3900 * time.Millisecond)
	if _, err := h.buildUpstreams(ctx, UpstreamsParams{Window: "24h"}, ActivePayload{}); err != nil {
		t.Fatal(err)
	}
	if got := f.affinityCallCount(); got != 2 {
		t.Fatalf("snapshot builds after cache lifetime = %d, want 2", got)
	}
}
