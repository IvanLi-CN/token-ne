package migrations

import (
	"context"
	"io/fs"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// TestUpstreamModelMultiBindingMigrationText pins the binding key change, the
// indexes that replace the old uniqueness, and the guarded down migration.
func TestUpstreamModelMultiBindingMigrationText(t *testing.T) {
	b, e := fs.ReadFile(FS, "00053_upstream_model_multi_binding.sql")
	if e != nil {
		t.Fatal(e)
	}
	text := string(b)
	up := strings.Split(strings.Split(text, "-- +goose Up")[1], "-- +goose Down")[0]
	down := strings.Split(text, "-- +goose Down")[1]
	for _, want := range []string{
		"drop constraint upstream_models_pkey",
		"drop constraint upstream_models_model_id_unique",
		"add primary key (upstream_id, model_id)",
		"create index upstream_models_upstream_model_id_idx",
		"drop index if exists upstream_models_one_global_binding",
		"create index upstream_models_catalog_model_id_idx",
	} {
		if !strings.Contains(up, want) {
			t.Errorf("up migration missing %q", want)
		}
	}
	for _, want := range []string{
		"duplicate (upstream_id, upstream_model_id) bindings exist",
		"duplicate (upstream_id, catalog_model_id) bindings exist",
		"create unique index upstream_models_one_global_binding",
		"add primary key (upstream_id, upstream_model_id)",
	} {
		if !strings.Contains(down, want) {
			t.Errorf("down migration missing %q", want)
		}
	}
}

// TestUpstreamModelMultiBindingMigration proves a repeated upstream model name
// is accepted and that the down migration refuses to restore the old primary
// key while such rows exist.
func TestUpstreamModelMultiBindingMigration(t *testing.T) {
	base := envDatabaseURL(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	db, cleanup := scratchDatabase(t, ctx, base)
	defer cleanup()
	provider := migrationProvider(t, db)
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	upstreamID := uuid.NewString()
	modelA, modelB := "multi-a-"+upstreamID[:8], "multi-b-"+upstreamID[:8]
	if _, err := db.ExecContext(ctx, `
insert into upstreams(id,name,base_url,api_key_ciphertext,api_key_nonce,api_key_hint)
values($1,$2,'https://example.test',$3,$4,'hint')`,
		upstreamID, "multi-up-"+upstreamID[:8], []byte("cipher"), make([]byte, 12)); err != nil {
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
values($1,'shared-upstream-model',$2,'standard'),($1,'shared-upstream-model',$3,'standard')`, upstreamID, modelA, modelB); err != nil {
		t.Fatalf("repeated upstream model: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
insert into upstream_models(upstream_id,upstream_model_id,model_id,tier)
values($1,'another-name',$2,'standard')`, upstreamID, modelA); err == nil {
		t.Fatal("duplicate system model was accepted")
	}
	if _, err := provider.DownTo(ctx, 52); err == nil || !strings.Contains(err.Error(), "duplicate (upstream_id, upstream_model_id)") {
		t.Fatalf("down migration = %v, want duplicate binding refusal", err)
	}
	if _, err := db.ExecContext(ctx, "delete from upstream_models where upstream_id=$1", upstreamID); err != nil {
		t.Fatalf("clear repeated bindings: %v", err)
	}
	if _, err := provider.DownTo(ctx, 52); err != nil {
		t.Fatalf("clean down migration: %v", err)
	}
	if _, err := db.ExecContext(ctx, "insert into upstream_models(upstream_id,upstream_model_id,model_id,enabled) values($1,'clean-name',$2,true)", upstreamID, modelA); err != nil {
		t.Fatalf("insert after clean down: %v", err)
	}
	if _, err := db.ExecContext(ctx, "insert into upstream_models(upstream_id,upstream_model_id,model_id,enabled) values($1,'other-name',$2,true)", upstreamID, modelA); err == nil || !strings.Contains(err.Error(), "upstream_models_model_id_unique") {
		t.Fatalf("duplicate system model after clean down = %v, want upstream_models_model_id_unique", err)
	}
	if _, err := db.ExecContext(ctx, "insert into upstream_models(upstream_id,upstream_model_id,model_id,enabled) values($1,'clean-name',$2,true)", upstreamID, modelB); err == nil || !strings.Contains(err.Error(), "upstream_models_pkey") {
		t.Fatalf("duplicate upstream model after clean down = %v, want upstream_models_pkey", err)
	}
}
