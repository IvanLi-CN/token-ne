package migrations

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
)

// TestPriceLedgerBackfillKeepsFiniteInstantsAndJobVersion seeds a model and a
// queued recalculation before 00047, then checks the migrated values the Go
// layer reads: a finite binding instant and the job's captured version.
func TestPriceLedgerBackfillKeepsFiniteInstantsAndJobVersion(t *testing.T) {
	base := os.Getenv("TEST_DATABASE_URL")
	if base == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	admin, e := sql.Open("pgx", base)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { admin.Close() })
	if e = admin.PingContext(ctx); e != nil {
		t.Fatalf("connect maintenance database: %v", e)
	}
	name := "pl_backfill_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, e = admin.ExecContext(ctx, "create database "+pgx.Identifier{name}.Sanitize()); e != nil {
		var pgErr *pgconn.PgError
		if errors.As(e, &pgErr) && pgErr.Code == "42501" {
			t.Skipf("database user cannot create databases: %v", e)
		}
		t.Fatalf("create database: %v", e)
	}
	t.Cleanup(func() {
		dropCtx, dropCancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer dropCancel()
		if _, dropErr := admin.ExecContext(dropCtx, "drop database if exists "+pgx.Identifier{name}.Sanitize()+" with (force)"); dropErr != nil {
			t.Logf("drop database %s: %v", name, dropErr)
		}
	})

	dsn, e := databaseDSN(base, name)
	if e != nil {
		t.Fatal(e)
	}
	db, e := sql.Open("pgx", dsn)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { db.Close() })

	provider, e := goose.NewProvider(goose.DialectPostgres, db, FS)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = provider.UpTo(ctx, 46); e != nil {
		t.Fatalf("migrate to pre-ledger schema: %v", e)
	}

	suffix := uuid.NewString()[:8]
	modelID := "pl-backfill-" + suffix
	batchID, jobID := uuid.NewString(), uuid.NewString()
	if _, e = db.ExecContext(ctx, `
with r as (
  insert into price_revisions(id,model_id,scope,source,locked)
  values(gen_random_uuid(),$1,'global','manual',false) returning id
)
insert into models(model_id,enabled,billing_revision_id,pricing_version)
select $1,true,id,7 from r`, modelID); e != nil {
		t.Fatalf("seed model: %v", e)
	}
	if _, e = db.ExecContext(ctx, `
insert into pricing_recalc_batches(id,origin,requested_models,status) values($1,'manual',array[$2],'queued')`, batchID, modelID); e != nil {
		t.Fatalf("seed batch: %v", e)
	}
	if _, e = db.ExecContext(ctx, `
insert into pricing_recalc_jobs(id,batch_id,model_id,target_version,status) values($1,$2,$3,7,'queued')`, jobID, batchID, modelID); e != nil {
		t.Fatalf("seed job: %v", e)
	}

	if _, e = provider.Up(ctx); e != nil {
		t.Fatalf("migrate to latest schema: %v", e)
	}

	var boundFinite, bindingFinite, jobVersion int64
	if e = db.QueryRowContext(ctx, "select case when isfinite(price_ledger_bound_at) then 1 else 0 end from models where model_id=$1", modelID).Scan(&boundFinite); e != nil {
		t.Fatalf("read price_ledger_bound_at: %v", e)
	}
	if boundFinite != 1 {
		t.Fatal("migrated price_ledger_bound_at is not a finite instant")
	}
	if e = db.QueryRowContext(ctx, "select case when isfinite(effective_at) then 1 else 0 end from model_price_ledger_bindings where model_id=$1", modelID).Scan(&bindingFinite); e != nil {
		t.Fatalf("read binding: %v", e)
	}
	if bindingFinite != 1 {
		t.Fatal("migrated binding effective_at is not a finite instant")
	}
	if e = db.QueryRowContext(ctx, "select ledger_pricing_version from pricing_recalc_jobs where id=$1", jobID).Scan(&jobVersion); e != nil {
		t.Fatalf("read job: %v", e)
	}
	if jobVersion != 7 {
		t.Fatalf("migrated ledger_pricing_version = %d, want the captured 7", jobVersion)
	}
}
