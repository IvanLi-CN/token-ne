package migrations

import (
	"context"
	"io/fs"
	"strings"
	"testing"
	"time"
)

// TestAffinityRequestRecordsMigration proves 00046 ships the keyset index the
// conversation record route pages on: the four columns in the order the read
// compares them, surviving a rollback and a reapply, and re-running the file is
// a no-op.
func TestAffinityRequestRecordsMigration(t *testing.T) {
	base := envDatabaseURL(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	db, cleanup := scratchDatabase(t, ctx, base)
	defer cleanup()
	provider := migrationProvider(t, db)
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	indexDefinition := func() string {
		t.Helper()
		var definition string
		if err := db.QueryRowContext(ctx, `
select indexdef from pg_indexes
where schemaname='public' and tablename='usage_events' and indexname='usage_events_affinity_time'`).Scan(&definition); err != nil {
			t.Fatalf("affinity records index: %v", err)
		}
		return definition
	}
	if definition := indexDefinition(); !strings.Contains(definition, "(downstream_key_id, prompt_cache_key, occurred_at DESC, event_id DESC)") {
		t.Fatalf("index definition = %q", definition)
	}

	b, err := fs.ReadFile(FS, "00046_affinity_request_records.sql")
	if err != nil {
		t.Fatal(err)
	}
	up := strings.Split(strings.Split(string(b), "-- +goose Up")[1], "-- +goose Down")[0]
	if _, err := db.ExecContext(ctx, up); err != nil {
		t.Fatalf("re-run index: %v", err)
	}
	if definition := indexDefinition(); !strings.Contains(definition, "(downstream_key_id, prompt_cache_key, occurred_at DESC, event_id DESC)") {
		t.Fatalf("re-run index definition = %q", definition)
	}

	if _, err := provider.DownTo(ctx, 42); err != nil {
		t.Fatalf("rollback 00046: %v", err)
	}
	var count int
	if err := db.QueryRowContext(ctx, `select count(*) from pg_indexes where schemaname='public' and indexname='usage_events_affinity_time'`).Scan(&count); err != nil {
		t.Fatalf("count after rollback: %v", err)
	}
	if count != 0 {
		t.Fatal("index survived rollback")
	}

	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("reapply 00046: %v", err)
	}
	if definition := indexDefinition(); !strings.Contains(definition, "(downstream_key_id, prompt_cache_key, occurred_at DESC, event_id DESC)") {
		t.Fatalf("reapplied index definition = %q", definition)
	}
}
