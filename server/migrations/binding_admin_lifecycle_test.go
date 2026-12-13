package migrations

import (
	"context"
	"errors"
	"io/fs"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
)

// TestBindingAdminLifecycleMigrationText pins the nullable lifecycle columns,
// the partial indexes and the reverse order of the down migration.
func TestBindingAdminLifecycleMigrationText(t *testing.T) {
	b, e := fs.ReadFile(FS, "00040_binding_admin_lifecycle.sql")
	if e != nil {
		t.Fatal(e)
	}
	text := string(b)
	up := strings.Split(strings.Split(text, "-- +goose Up")[1], "-- +goose Down")[0]
	down := strings.Split(text, "-- +goose Down")[1]
	for _, want := range []string{
		"alter table upstream_models",
		"alter table admin_users",
		"add column archived_at timestamptz",
		"add column archived_by text",
		"add column archive_reason text",
		"create index upstream_models_archived_idx",
		"create index admin_users_archived_idx",
		"where archived_at is not null",
	} {
		if !strings.Contains(up, want) {
			t.Errorf("up migration missing %q", want)
		}
	}
	if strings.Contains(up, "add column archived_at timestamptz not null") {
		t.Error("lifecycle columns must stay nullable so existing rows remain live")
	}
	for _, want := range []string{
		"drop index if exists admin_users_archived_idx",
		"drop index if exists upstream_models_archived_idx",
		"drop column if exists archive_reason",
		"drop column if exists archived_by",
		"drop column if exists archived_at",
	} {
		if !strings.Contains(down, want) {
			t.Errorf("down migration missing %q", want)
		}
	}
}

// TestBindingAdminLifecycleMigration proves 00040 applies and rolls back, keeps
// the system-model reservation, and keeps the admin username reserved while
// archived.
func TestBindingAdminLifecycleMigration(t *testing.T) {
	base := envDatabaseURL(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	db, cleanup := scratchDatabase(t, ctx, base)
	defer cleanup()
	provider := migrationProvider(t, db)
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	for _, table := range []string{"upstream_models", "admin_users"} {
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
		{"upstream_models", "upstream_models_archived_idx"},
		{"admin_users", "admin_users_archived_idx"},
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

	upstreamID := uuid.NewString()
	modelA, modelB := "lifecycle-a-"+upstreamID[:8], "lifecycle-b-"+upstreamID[:8]
	bindingName := "lifecycle-binding-" + upstreamID[:8]
	if _, err := db.ExecContext(ctx, `
insert into upstreams(id,name,base_url,api_key_ciphertext,api_key_nonce,api_key_hint)
values($1,$2,'https://example.test',$3,$4,'hint')`,
		upstreamID, "lifecycle-up-"+upstreamID[:8], []byte("cipher"), make([]byte, 12)); err != nil {
		t.Fatalf("insert upstream: %v", err)
	}
	for _, modelID := range []string{modelA, modelB} {
		if _, err := db.ExecContext(ctx, `
			with l as (insert into price_ledgers(id,name) values(gen_random_uuid(),$1) returning id),
			b as (insert into model_price_ledger_bindings(id,model_id,ledger_id,effective_at) select gen_random_uuid(),$1,l.id,'0001-01-01 00:00:00+00'::timestamptz from l),
			r as (insert into price_revisions(id,ledger_id,scope,source,locked) select gen_random_uuid(),l.id,'global','manual',false from l returning id)
			insert into models(model_id,enabled,billing_revision_id,price_ledger_id,price_ledger_bound_at)
			select $1,true,r.id,l.id,'0001-01-01 00:00:00+00'::timestamptz from r,l`, modelID); err != nil {
			t.Fatalf("insert model %s: %v", modelID, err)
		}
	}
	if _, err := db.ExecContext(ctx, `
insert into upstream_models(upstream_id,upstream_model_id,model_id,tier)
values($1,$2,$3,'standard')`, upstreamID, bindingName, modelA); err != nil {
		t.Fatalf("insert binding: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
update upstream_models set archived_at=now(),archived_by='admin',archive_reason='editor'
where upstream_id=$1 and upstream_model_id=$2`, upstreamID, bindingName); err != nil {
		t.Fatalf("archive binding: %v", err)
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
	if _, err := db.ExecContext(ctx, `
insert into upstream_models(upstream_id,upstream_model_id,model_id,tier)
values($1,$2,$3,'standard')`, upstreamID, bindingName, modelB); err != nil {
		t.Fatalf("archived binding name must not block another model: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
delete from upstream_models where upstream_id=$1 and model_id=$2`, upstreamID, modelB); err != nil {
		t.Fatalf("delete replacement binding: %v", err)
	}
	_, err := db.ExecContext(ctx, `
insert into upstream_models(upstream_id,upstream_model_id,model_id,tier)
values($1,$2,$3,'standard')`, upstreamID, "renamed-"+bindingName, modelA)
	requireUnique("archived binding keeps its model reservation", err, "upstream_models_pkey")

	adminID := uuid.NewString()
	if _, err := db.ExecContext(ctx, `
insert into admin_users(id,username,password_hash) values($1,$2,'hash')`, adminID, "lifecycle-"+adminID[:8]); err != nil {
		t.Fatalf("insert admin: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
update admin_users set archived_at=now(),archived_by='cli',archive_reason='left'
where id=$1`, adminID); err != nil {
		t.Fatalf("archive admin: %v", err)
	}
	_, err = db.ExecContext(ctx, `
insert into admin_users(id,username,password_hash) values($1,$2,'hash')`, uuid.NewString(), "lifecycle-"+adminID[:8])
	requireUnique("archived admin keeps its username", err, "admin_users_username_key")

	if _, err := provider.DownTo(ctx, 39); err != nil {
		t.Fatalf("rollback 00040: %v", err)
	}
	for _, table := range []string{"upstream_models", "admin_users"} {
		for _, column := range []string{"archived_at", "archived_by", "archive_reason"} {
			var count int
			if err := db.QueryRowContext(ctx, `
select count(*) from information_schema.columns
where table_schema='public' and table_name=$1 and column_name=$2`, table, column).Scan(&count); err != nil {
				t.Fatalf("column %s.%s after rollback: %v", table, column, err)
			}
			if count != 0 {
				t.Fatalf("%s.%s survived the rollback", table, column)
			}
		}
	}
	for _, index := range []struct{ table, name string }{
		{"upstream_models", "upstream_models_archived_idx"},
		{"admin_users", "admin_users_archived_idx"},
	} {
		var count int
		if err := db.QueryRowContext(ctx, `
select count(*) from pg_indexes where schemaname='public' and tablename=$1 and indexname=$2`, index.table, index.name).Scan(&count); err != nil {
			t.Fatalf("%s index after rollback: %v", index.table, err)
		}
		if count != 0 {
			t.Fatalf("%s survived the rollback", index.name)
		}
	}
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("reapply 00040: %v", err)
	}
}
