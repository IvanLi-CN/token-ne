package store

import (
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/usage"
)

func TestBuildConversationUsageRowsAggregatesSameSession(t *testing.T) {
	keyID := "00000000-0000-0000-0000-000000000001"
	prompt := "0193f0c2-7b1a-7c3e-9f00-000000000006"
	modelA, modelB := "atlas-1", "atlas-2"
	totalA, totalB := int64(10), int64(20)
	inputA := int64(6)
	costA, costB := "0.100000", "0.200000"
	first := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	last := first.Add(2 * time.Minute)

	rows, keys, err := buildConversationUsageRows([]usage.AcceptedEvent{
		{
			Event: usage.Event{
				DownstreamKeyID: &keyID, PromptCacheKey: &prompt, ResolvedModel: &modelA,
				Outcome: "success", OccurredAt: first, TotalTokens: &totalA, InputTokens: &inputA,
			},
			Cost: &costA,
		},
		{
			Event: usage.Event{
				DownstreamKeyID: &keyID, PromptCacheKey: &prompt, ResolvedModel: &modelB,
				Outcome: "failure", OccurredAt: last, TotalTokens: &totalB,
			},
			Cost: &costB,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	if len(keys) != 1 || keys[0] != prompt {
		t.Fatalf("keys = %v, want [%s]", keys, prompt)
	}
	row := rows[0]
	if row.Requests != 2 || row.SuccessRequests != 1 || row.FailureRequests != 1 {
		t.Fatalf("request counters = %+v", row)
	}
	if row.CostKnownRequests != 2 || row.CostUnknownRequests != 0 {
		t.Fatalf("cost counters = %+v", row)
	}
	if row.TotalTokens != 30 || row.InputTokens != 6 {
		t.Fatalf("tokens = total %d input %d", row.TotalTokens, row.InputTokens)
	}
	if row.CostUSD == nil || *row.CostUSD != "0.300000" {
		t.Fatalf("cost = %v, want 0.300000", row.CostUSD)
	}
	if row.Model == nil || *row.Model != modelB {
		t.Fatalf("model = %v, want latest %s", row.Model, modelB)
	}
	if len(row.Models) != 2 || row.Models[0] != modelA || row.Models[1] != modelB {
		t.Fatalf("models = %v", row.Models)
	}
	if !row.FirstOccurredAt.Equal(first) || !row.LastOccurredAt.Equal(last) {
		t.Fatalf("times = %s..%s", row.FirstOccurredAt, row.LastOccurredAt)
	}
}

func TestBuildConversationUsageRowsMixedCostAndSkipsUnkeyedEvents(t *testing.T) {
	keyID := "00000000-0000-0000-0000-000000000001"
	prompt := "0193f0c2-7b1a-7c3e-9f00-000000000006"
	blank := "   "
	model := "atlas-1"
	knownCost := "0.500000"
	first := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	last := first.Add(time.Minute)
	rows, keys, err := buildConversationUsageRows([]usage.AcceptedEvent{
		{Event: usage.Event{DownstreamKeyID: &keyID, PromptCacheKey: &prompt, ResolvedModel: &model, Outcome: "success", OccurredAt: first}, Cost: &knownCost},
		{Event: usage.Event{DownstreamKeyID: &keyID, PromptCacheKey: &prompt, ResolvedModel: &model, Outcome: "failure", OccurredAt: last}},
		{Event: usage.Event{DownstreamKeyID: nil, PromptCacheKey: &prompt, Outcome: "success", OccurredAt: last}},
		{Event: usage.Event{DownstreamKeyID: &keyID, PromptCacheKey: nil, Outcome: "success", OccurredAt: last}},
		{Event: usage.Event{DownstreamKeyID: &keyID, PromptCacheKey: &blank, Outcome: "success", OccurredAt: last}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || len(keys) != 1 || keys[0] != prompt {
		t.Fatalf("rows=%d keys=%v, want one row for %s", len(rows), keys, prompt)
	}
	row := rows[0]
	if row.Requests != 2 || row.CostKnownRequests != 1 || row.CostUnknownRequests != 1 {
		t.Fatalf("counters = %+v", row)
	}
	if row.CostUSD == nil || *row.CostUSD != knownCost {
		t.Fatalf("cost = %v, want %s", row.CostUSD, knownCost)
	}
	if !row.FirstOccurredAt.Equal(first) || !row.LastOccurredAt.Equal(last) {
		t.Fatalf("times = %s..%s, want %s..%s", row.FirstOccurredAt, row.LastOccurredAt, first, last)
	}
}

func TestValidateConversationCursorSortBinding(t *testing.T) {
	last := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	cursor := encodeConversationCursor("last_activity", Conversation{
		ID: "00000000-0000-0000-0000-000000000001", LastActivityAt: &last,
	})
	if err := ValidateConversationCursor(cursor, ""); err != nil {
		t.Fatalf("default sort rejected a valid cursor: %v", err)
	}
	if err := ValidateConversationCursor(cursor, "last_activity"); err != nil {
		t.Fatalf("matching sort rejected a valid cursor: %v", err)
	}
	if err := ValidateConversationCursor(cursor, "cost"); err == nil {
		t.Fatal("mismatched sort accepted a cursor")
	}
	if err := ValidateConversationCursor("", "bogus"); err == nil {
		t.Fatal("invalid sort accepted without a cursor")
	}
}
