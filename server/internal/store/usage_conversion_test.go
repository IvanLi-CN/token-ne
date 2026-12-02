package store

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

// The conversion dimension must reach the insert payload so the column is
// actually populated; null keeps the pass-through meaning.
func TestUsageInsertCarriesConversion(t *testing.T) {
	batch := validUsageBatch()
	conversion := "openai_responses_to_chat"
	batch.Events[0].Conversion = &conversion
	tx := &usageTxFake{}
	result, err := NewUsageInserter(usagePoolFake{tx}).IngestUsage(context.Background(), batch)
	if err != nil || len(result.Inserted) != 1 {
		t.Fatalf("result=%+v err=%v", result, err)
	}
	if !strings.Contains(usageInsert, "conversion") {
		t.Fatal("insert statement must persist conversion")
	}
	var rows []map[string]any
	if err := json.Unmarshal(tx.lastInsert, &rows); err != nil || len(rows) != 1 {
		t.Fatalf("insert payload: %v %s", err, tx.lastInsert)
	}
	if rows[0]["conversion"] != conversion {
		t.Fatalf("conversion = %v, want %q", rows[0]["conversion"], conversion)
	}
}
