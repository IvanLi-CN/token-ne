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

// TestModelKeyArchiveMigration pins the nullable archive columns, the partial
// indexes and the fact that archived rows keep reserving the model ID and the
// downstream key hash.
func TestModelKeyArchiveMigration(t *testing.T) {
	base := envDatabaseURL(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	db, cleanup := scratchDatabase(t, ctx, base)
	defer cleanup()
	provider := migrationProvider(t, db)
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	for _, table := range []string{"models", "downstream_api_keys"} {
		for _, column := range []string{"archived_at", "archived_by", "archive_reason"} {
			var nullable string
			if err := db.QueryRowContext(ctx, `
select is_nullable from information_schema.columns
where table_schema='public' and table_name=$1 and column_name=$2`, table, column).Scan(&nullable); err != nil {
				t.Fatalf("%s.%s: %v", table, column, err)
			}
			if nullable != "YES" {
				t.Fatalf("%s.%s must be nullable, got %s", table, column, nullable)
			}
		}
	}

	for _, index := range []struct{ table, name string }{
		{"models", "models_archived_idx"},
		{"downstream_api_keys", "downstream_api_keys_archived_idx"},
	} {
		var indexDef string
		if err := db.QueryRowContext(ctx, `
select indexdef from pg_indexes
where schemaname='public' and tablename=$1 and indexname=$2`, index.table, index.name).Scan(&indexDef); err != nil {
			t.Fatalf("%s index: %v", index.table, err)
		}
		if !strings.Contains(indexDef, "WHERE (archived_at IS NOT NULL)") {
			t.Fatalf("%s index is not partial: %s", index.table, indexDef)
		}
	}

	modelID := "archive-model-" + uuid.NewString()[:8]
	ledgerID := uuid.NewString()
	if _, err := db.ExecContext(ctx, `insert into price_ledgers(id,name) values($1,$2)`, ledgerID, modelID); err != nil {
		t.Fatalf("insert ledger: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
insert into model_price_ledger_bindings(id,model_id,ledger_id,effective_at)
values(gen_random_uuid(),$1,$2,'0001-01-01 00:00:00+00'::timestamptz)`, modelID, ledgerID); err != nil {
		t.Fatalf("insert ledger binding: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
insert into models(model_id,enabled,price_ledger_id,price_ledger_bound_at)
values($1,true,$2,'0001-01-01 00:00:00+00'::timestamptz)`, modelID, ledgerID); err != nil {
		t.Fatalf("insert model: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
update models set archived_at=now(),archived_by='admin',archive_reason='duplicate'
where model_id=$1`, modelID); err != nil {
		t.Fatalf("archive model: %v", err)
	}
	var archivedAt time.Time
	var archivedBy, reason string
	if err := db.QueryRowContext(ctx, `
select archived_at,archived_by,archive_reason from models where model_id=$1`, modelID).
		Scan(&archivedAt, &archivedBy, &reason); err != nil {
		t.Fatalf("read model archive fields: %v", err)
	}
	if archivedAt.IsZero() || archivedBy != "admin" || reason != "duplicate" {
		t.Fatalf("model archive fields = %s %q %q", archivedAt, archivedBy, reason)
	}

	hash := make([]byte, 32)
	hash[0] = 0x42
	keyID := uuid.NewString()
	if _, err := db.ExecContext(ctx, `insert into downstream_api_keys(id,name,key_prefix,key_sha256) values($1,'archived','tn-', $2)`, keyID, hash); err != nil {
		t.Fatalf("insert key: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
update downstream_api_keys set archived_at=now(),archived_by='admin',archive_reason='rotated'
where id=$1`, keyID); err != nil {
		t.Fatalf("archive key: %v", err)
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
	_, err := db.ExecContext(ctx, `
insert into models(model_id,enabled,price_ledger_id,price_ledger_bound_at)
values($1,true,$2,'0001-01-01 00:00:00+00'::timestamptz)`, modelID, ledgerID)
	requireUnique("archived model ID stays reserved", err, "models_pkey")

	_, err = db.ExecContext(ctx, `insert into downstream_api_keys(id,name,key_prefix,key_sha256) values($1,'other','tn-', $2)`, uuid.NewString(), hash)
	requireUnique("archived key hash stays reserved", err, "downstream_api_keys_key_sha256_key")

	if _, err := provider.DownTo(ctx, 37); err != nil {
		t.Fatalf("rollback 00038: %v", err)
	}
	for _, table := range []string{"models", "downstream_api_keys"} {
		for _, column := range []string{"archived_at", "archived_by", "archive_reason"} {
			var count int
			if err := db.QueryRowContext(ctx, `select count(*) from information_schema.columns where table_schema='public' and table_name=$1 and column_name=$2`, table, column).Scan(&count); err != nil {
				t.Fatalf("column %s.%s after rollback: %v", table, column, err)
			}
			if count != 0 {
				t.Fatalf("%s.%s survived rollback", table, column)
			}
		}
	}
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("reapply 00038: %v", err)
	}
}
