package migrations

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
)

// TestUpstreamArchiveMigration pins the nullable archive columns, the partial
// index and the fact that archived rows keep reserving the name and HUB key.
func TestUpstreamArchiveMigration(t *testing.T) {
	base := envDatabaseURL(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	db, cleanup := scratchDatabase(t, ctx, base)
	defer cleanup()
	provider := migrationProvider(t, db)
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	for _, column := range []string{"archived_at", "archived_by", "archive_reason"} {
		var nullable string
		if err := db.QueryRowContext(ctx, `
select is_nullable from information_schema.columns
where table_schema='public' and table_name='upstreams' and column_name=$1`, column).Scan(&nullable); err != nil {
			t.Fatalf("column %s: %v", column, err)
		}
		if nullable != "YES" {
			t.Fatalf("column %s must be nullable, got %s", column, nullable)
		}
	}

	var indexDef string
	if err := db.QueryRowContext(ctx, `
select indexdef from pg_indexes
where schemaname='public' and tablename='upstreams' and indexname='upstreams_archived_idx'`).Scan(&indexDef); err != nil {
		t.Fatalf("archived index: %v", err)
	}
	if !strings.Contains(indexDef, "WHERE (archived_at IS NOT NULL)") {
		t.Fatalf("archived index is not partial: %s", indexDef)
	}

	first, second := uuid.NewString(), uuid.NewString()
	insert := func(id, name, hubKey string) error {
		_, err := db.ExecContext(ctx, `
insert into upstreams(id,name,base_url,api_key_ciphertext,api_key_nonce,api_key_hint,source)
values($1,$2,'https://example.test',$3,$4,'hint',$5::jsonb)`,
			id, name, []byte("cipher"), make([]byte, 12), `{"type":"hub_companion","hub_key_id":"`+hubKey+`"}`)
		return err
	}
	if err := insert(first, "archive-reserved", "hub-reserved"); err != nil {
		t.Fatalf("insert first: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
update upstreams set archived_at=now(),archived_by='admin',archive_reason='duplicate'
where id=$1`, first); err != nil {
		t.Fatalf("archive: %v", err)
	}
	var archivedAt time.Time
	var archivedBy, reason string
	if err := db.QueryRowContext(ctx, `
select archived_at,archived_by,archive_reason from upstreams where id=$1`, first).
		Scan(&archivedAt, &archivedBy, &reason); err != nil {
		t.Fatalf("read archive fields: %v", err)
	}
	if archivedAt.IsZero() || archivedBy != "admin" || reason != "duplicate" {
		t.Fatalf("archive fields = %s %q %q", archivedAt, archivedBy, reason)
	}

	requireUnique := func(label string, err error, constraint string) {
		t.Helper()
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "23505" {
			t.Fatalf("%s: got %v, want SQLSTATE 23505", label, err)
		}
		if pgErr.ConstraintName != constraint {
			t.Fatalf("%s: constraint = %s, want %s", label, pgErr.ConstraintName, constraint)
		}
	}
	requireUnique("archived name stays reserved", insert(second, "archive-reserved", "hub-other"), "upstreams_name_key")
	requireUnique("archived HUB key stays reserved", insert(second, "archive-other", "hub-reserved"), "upstreams_hub_key_id_idx")

	if _, err := provider.DownTo(ctx, 34); err != nil {
		t.Fatalf("rollback 00035: %v", err)
	}
	for _, column := range []string{"archived_at", "archived_by", "archive_reason"} {
		var count int
		if err := db.QueryRowContext(ctx, `select count(*) from information_schema.columns where table_schema='public' and table_name='upstreams' and column_name=$1`, column).Scan(&count); err != nil {
			t.Fatalf("column %s after rollback: %v", column, err)
		}
		if count != 0 {
			t.Fatalf("upstreams.%s survived rollback", column)
		}
	}
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("reapply 00035: %v", err)
	}
}
