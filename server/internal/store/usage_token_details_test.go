package store

import (
	"context"
	"strings"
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

// Image tokens bill at their own rates, so a profile without image rates leaves
// the cost unknown even when every text rate is configured. The test also pins
// the ingest wiring from the event fields to the cost dimensions.
func TestUsagePricesImageDimensionsIndependently(t *testing.T) {
	batch := validUsageBatch()
	event := &batch.Events[0]
	textIn, textOut := int64(100), int64(50)
	imageIn, cachedImageIn, imageOut := int64(1000), int64(200), int64(300)
	input, output := int64(1300), int64(350)
	event.TextInputTokens, event.TextOutputTokens = &textIn, &textOut
	event.ImageInputTokens, event.CachedImageInputTokens, event.ImageOutputTokens = &imageIn, &cachedImageIn, &imageOut
	event.InputTokens, event.OutputTokens = &input, &output

	ingest := func(priceJSON string) (usage.Result, *usageTxFake) {
		tx := &usageTxFake{priceJSON: []byte(priceJSON)}
		result, err := NewUsageInserter(usagePoolFake{tx}).IngestUsage(context.Background(), batch)
		if err != nil || !tx.committed || tx.rolled || len(result.Inserted) != 1 {
			t.Fatalf("result=%+v err=%v committed=%v rolled=%v", result, err, tx.committed, tx.rolled)
		}
		return result, tx
	}

	priced, tx := ingest(`{"Bindings":{"gpt-5":[{"LedgerID":"ledger-1","EffectiveAt":"0001-01-01T00:00:00Z","ReleasedAt":null}]},"Ledgers":{"ledger-1":{"Input":"1","Cached":"0","CacheWrite":"0","AudioIn":"0","AudioOut":"0","Reasoning":"0","Output":"2","ImageIn":"10","CachedImageIn":"3","ImageOut":"40"}}}`)
	// 100*1 + 50*2 + 1000*10 + 200*3 + 300*40 = 22800 microdollars.
	if priced.Inserted[0].Cost == nil || *priced.Inserted[0].Cost != "0.022800" {
		t.Fatalf("image cost = %v, want 0.022800", priced.Inserted[0].Cost)
	}
	payload, ok := tx.insertArgs[0].([]byte)
	if !ok {
		t.Fatalf("insert payload type = %T, want []byte", tx.insertArgs[0])
	}
	for _, field := range []string{`"image_input_tokens":1000`, `"cached_image_input_tokens":200`, `"image_output_tokens":300`} {
		if !strings.Contains(string(payload), field) {
			t.Fatalf("insert payload is missing %s: %s", field, payload)
		}
	}

	for _, tc := range []struct {
		name string
		json string
	}{
		{"missing image rates", `{"Bindings":{"gpt-5":[{"LedgerID":"ledger-1","EffectiveAt":"0001-01-01T00:00:00Z","ReleasedAt":null}]},"Ledgers":{"ledger-1":{"Input":"1","Cached":"0","CacheWrite":"0","AudioIn":"0","AudioOut":"0","Reasoning":"0","Output":"2"}}}`},
		{"missing cached image rate", `{"Bindings":{"gpt-5":[{"LedgerID":"ledger-1","EffectiveAt":"0001-01-01T00:00:00Z","ReleasedAt":null}]},"Ledgers":{"ledger-1":{"Input":"1","Cached":"0","CacheWrite":"0","AudioIn":"0","AudioOut":"0","Reasoning":"0","Output":"2","ImageIn":"10","ImageOut":"40"}}}`},
	} {
		result, _ := ingest(tc.json)
		if cost := result.Inserted[0].Cost; cost != nil {
			t.Fatalf("%s: cost = %q, want unknown", tc.name, *cost)
		}
	}
}
