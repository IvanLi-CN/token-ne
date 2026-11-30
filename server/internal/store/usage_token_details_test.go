package store

import (
	"context"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/usage"
)

// Detail counters above the reported totals no longer reject the event or grow
// the total: the text dimensions arrive explicitly, so the counter shape a
// provider uses stops mattering to the cost.
func TestUsageBillsExplicitTextDimensions(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*usage.Event)
	}{
		{"subset shape", func(e *usage.Event) {
			input, text, cached, output, textOut := int64(1000), int64(800), int64(200), int64(500), int64(300)
			e.InputTokens, e.TextInputTokens, e.CachedInputTokens = &input, &text, &cached
			e.OutputTokens, e.TextOutputTokens = &output, &textOut
		}},
		{"details above the total", func(e *usage.Event) {
			input, text, write, output, textOut := int64(100), int64(250), int64(100), int64(50), int64(50)
			e.InputTokens, e.TextInputTokens, e.CacheWriteTokens = &input, &text, &write
			e.OutputTokens, e.TextOutputTokens = &output, &textOut
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			batch := validUsageBatch()
			tc.mutate(&batch.Events[0])
			result := ingestFixture(t, batch)
			// The fixture profile prices every dimension at zero, so a priced
			// event is exactly a zero cost: nil would mean the text dimension was
			// still derived and rejected.
			if result.Inserted[0].Cost == nil || *result.Inserted[0].Cost != "0.000000" {
				t.Fatalf("cost = %v, want a priced event", result.Inserted[0].Cost)
			}
		})
	}
}

// A usage row without an explicit text dimension is still stored, but its cost
// stays unknown: the control plane never guesses the dimension by subtraction.
func TestUsageWithoutTextDimensionsStoresUnknownCost(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*usage.Event)
	}{
		{"missing text input", func(e *usage.Event) { e.TextInputTokens = nil }},
		{"missing text output", func(e *usage.Event) { e.TextOutputTokens = nil }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			batch := validUsageBatch()
			tc.mutate(&batch.Events[0])
			result := ingestFixture(t, batch)
			if result.Inserted[0].Cost != nil {
				t.Fatalf("cost = %q, want unknown", *result.Inserted[0].Cost)
			}
		})
	}
}

func ingestFixture(t *testing.T, batch usage.Batch) usage.Result {
	t.Helper()
	tx := &usageTxFake{}
	result, err := NewUsageInserter(usagePoolFake{tx}).IngestUsage(context.Background(), batch)
	if err != nil || !tx.committed || tx.rolled || len(result.Inserted) != 1 {
		t.Fatalf("result=%+v err=%v committed=%v rolled=%v", result, err, tx.committed, tx.rolled)
	}
	return result
}
