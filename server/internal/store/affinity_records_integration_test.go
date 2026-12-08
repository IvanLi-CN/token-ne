package store

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/usage"
	"github.com/google/uuid"
)

// TestAffinityRequestRecordsPagingIntegration walks one conversation's recorded
// requests two rows at a time. Three of the four events share occurred_at, so a
// page boundary falls inside one timestamp: every event must appear exactly
// once, and only the tie-break on event_id lands that boundary's rows on the
// right pages.
func TestAffinityRequestRecordsPagingIntegration(t *testing.T) {
	s, keyID, _, _ := affinityIntegrationStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	suffix := uuid.NewString()[:8]
	instance, version := registerUsageSource(t, ctx, s, suffix)
	prompt := "records-" + suffix
	base := time.Now().UTC().Add(48 * time.Hour).Truncate(time.Microsecond)
	older := base.Add(-time.Minute)
	events := make([]usage.Event, 0, 4)
	for i, at := range []time.Time{base, base, base, older} {
		event := testEvent(instance, version, "records-"+suffix, nil, 10, 0, 10)
		event.RequestID = fmt.Sprintf("affinity-records-%s-%d", suffix, i)
		event.OccurredAt = at
		event.DownstreamKeyID = &keyID
		event.PromptCacheKey = &prompt
		ingestOne(t, ctx, s, instance, event)
		events = append(events, event)
	}
	// The three events of the shared timestamp, in the keyset's own order, so the
	// expectations do not depend on which ids the generator minted.
	shared := []string{events[0].EventID, events[1].EventID, events[2].EventID}
	sort.Sort(sort.Reverse(sort.StringSlice(shared)))
	ids := make([]string, 0, len(events))
	for _, event := range events {
		ids = append(ids, event.EventID)
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from usage_events where event_id=any($1::uuid[])`, ids)
	})

	seen := map[string]int{}
	cursor := ""
	pages := 0
	for {
		page, e := s.AffinityRequests(ctx, keyID, prompt, cursor, 2)
		if e != nil {
			t.Fatal(e)
		}
		pages++
		for _, record := range page.Records {
			seen[record.EventID]++
		}
		if page.NextCursor == "" {
			break
		}
		if pages > 4 {
			t.Fatalf("paging did not terminate: %v", seen)
		}
		cursor = page.NextCursor
	}
	if len(seen) != len(events) || pages != 2 {
		t.Fatalf("paged %d events over %d pages: %v", len(seen), pages, seen)
	}
	for id, count := range seen {
		if count != 1 {
			t.Fatalf("event %s returned %d times", id, count)
		}
	}

	first, e := s.AffinityRequests(ctx, keyID, prompt, "", 2)
	if e != nil {
		t.Fatal(e)
	}
	if len(first.Records) != 2 || first.NextCursor == "" ||
		first.Records[0].EventID != shared[0] || first.Records[1].EventID != shared[1] ||
		!first.Records[0].OccurredAt.Equal(base) || !first.Records[1].OccurredAt.Equal(base) {
		t.Fatalf("first page = %+v", first)
	}
	if first.Records[0].PromptCacheKey == nil || *first.Records[0].PromptCacheKey != prompt {
		t.Fatalf("record metadata = %+v", first.Records[0])
	}
	last, e := s.AffinityRequests(ctx, keyID, prompt, first.NextCursor, 2)
	if e != nil {
		t.Fatal(e)
	}
	// The second page starts inside the shared timestamp: with the event_id
	// tie-break gone from the keyset predicate this row is skipped (or the cursor
	// row repeats), so the boundary is exactly what this page rests on.
	if len(last.Records) != 2 || last.Records[0].EventID != shared[2] ||
		!last.Records[0].OccurredAt.Equal(base) ||
		last.Records[1].EventID != events[3].EventID || !last.Records[1].OccurredAt.Equal(older) ||
		last.NextCursor != "" {
		t.Fatalf("last page = %+v", last)
	}

	// The affinity key addresses the conversation: a key with no records is an
	// empty page, an unknown key is not found, and a cursor this endpoint never
	// minted is refused.
	empty, e := s.AffinityRequests(ctx, keyID, "empty-"+suffix, "", 2)
	if e != nil || empty.Records == nil || len(empty.Records) != 0 || empty.NextCursor != "" {
		t.Fatalf("empty conversation = %+v %v", empty, e)
	}
	if _, e := s.AffinityRequests(ctx, uuid.NewString(), prompt, "", 2); !errors.Is(e, ErrNotFound) {
		t.Fatalf("unknown downstream key = %v", e)
	}
	var field *FieldError
	if _, e := s.AffinityRequests(ctx, keyID, prompt, "not-a-cursor", 2); !errors.As(e, &field) || field.Path != "cursor" {
		t.Fatalf("malformed cursor = %v", e)
	}

	// The keyset index the route depends on ships with the migration.
	var definition string
	if e := s.Pool.QueryRow(ctx, `select lower(indexdef) from pg_indexes where schemaname='public' and indexname='usage_events_affinity_time'`).Scan(&definition); e != nil {
		t.Fatalf("affinity records index: %v", e)
	}
	if !strings.Contains(definition, "(downstream_key_id, prompt_cache_key, occurred_at desc, event_id desc)") {
		t.Fatalf("affinity records index = %q", definition)
	}
}
