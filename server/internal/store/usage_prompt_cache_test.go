package store

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

// The optional prompt cache key must reach the insert payload. It is metadata
// only: the SQL statement carries the column and the JSON row keeps the value.
func TestUsageInsertCarriesPromptCacheKey(t *testing.T) {
	batch := validUsageBatch()
	key := "cache-key-1"
	batch.Events[0].PromptCacheKey = &key
	tx := &usageTxFake{}
	result, err := NewUsageInserter(usagePoolFake{tx}).IngestUsage(context.Background(), batch)
	if err != nil || len(result.Inserted) != 1 {
		t.Fatalf("result=%+v err=%v", result, err)
	}
	if !strings.Contains(usageInsert, "prompt_cache_key") {
		t.Fatal("insert statement must persist prompt_cache_key")
	}
	var rows []map[string]any
	if err := json.Unmarshal(tx.lastInsert, &rows); err != nil || len(rows) != 1 {
		t.Fatalf("insert payload: %v %s", err, tx.lastInsert)
	}
	if rows[0]["prompt_cache_key"] != key {
		t.Fatalf("prompt_cache_key = %v, want %q", rows[0]["prompt_cache_key"], key)
	}
}
