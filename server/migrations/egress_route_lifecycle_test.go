package migrations

import (
	"context"
	"io/fs"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// TestEgressRouteLifecycleMigration pins the schema facts the store and HTTP
// layers rely on: nullable lifecycle columns, the partial route-position index
// and the unconditional index restored on rollback.
func TestEgressRouteLifecycleMigration(t *testing.T) {
	b, e := fs.ReadFile(FS, "00039_egress_route_lifecycle.sql")
	if e != nil {
		t.Fatal(e)
	}
	text := string(b)
	up := strings.Split(strings.Split(text, "-- +goose Up")[1], "-- +goose Down")[0]
	down := strings.Split(text, "-- +goose Down")[1]
	for _, want := range []string{
		"alter table egress_proxies",
		"add column retired_at timestamptz",
		"add column retired_by text",
		"add column retire_reason text",
		"alter table proxy_subscriptions",
		"alter table model_route_rules",
		"add column archived_at timestamptz",
		"add column archived_by text",
		"add column archive_reason text",
		"drop index if exists model_route_rules_scope_position",
		"create unique index model_route_rules_scope_position",
		"where archived_at is null",
	} {
		if !strings.Contains(up, want) {
			t.Errorf("up migration missing %q", want)
		}
	}
	if strings.Contains(up, "add column retired_at timestamptz not null") || strings.Contains(up, "add column archived_at timestamptz not null") {
		t.Error("lifecycle columns must stay nullable so existing rows remain live")
	}
	if !strings.Contains(down, "delete from model_route_rules where archived_at is not null") {
		t.Error("down migration must drop archived rows before restoring the unconditional unique index")
	}
	if !strings.Contains(down, "create unique index model_route_rules_scope_position") {
		t.Error("down migration must restore the unconditional route-position index")
	}
}

// TestEgressRouteLifecycleMigrationDB exercises 00039 against PostgreSQL:
// the partial index permits one archived and one live rule at the same
// position, and the Down path removes archived rows before restoring the
// unconditional unique index.
func TestEgressRouteLifecycleMigrationDB(t *testing.T) {
	base := envDatabaseURL(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	db, cleanup := scratchDatabase(t, ctx, base)
	defer cleanup()
	provider := migrationProvider(t, db)
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	modelID := "route-lifecycle-" + uuid.NewString()[:8]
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
	archivedID, liveID := uuid.NewString(), uuid.NewString()
	if _, err := db.ExecContext(ctx, `
insert into model_route_rules(id,pattern,match_type,target_model_id,position,enabled,archived_at)
values($1,'archived-rule','exact',$2,1,true,now())`, archivedID, modelID); err != nil {
		t.Fatalf("insert archived rule: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
insert into model_route_rules(id,pattern,match_type,target_model_id,position,enabled)
values($1,'live-rule','exact',$2,1,true)`, liveID, modelID); err != nil {
		t.Fatalf("insert live rule at the same position: %v", err)
	}

	if _, err := provider.DownTo(ctx, 38); err != nil {
		t.Fatalf("rollback 00039: %v", err)
	}
	var archivedCount, liveCount int
	if err := db.QueryRowContext(ctx, `select count(*) from model_route_rules where id=$1`, archivedID).Scan(&archivedCount); err != nil {
		t.Fatalf("count archived rule: %v", err)
	}
	if err := db.QueryRowContext(ctx, `select count(*) from model_route_rules where id=$1`, liveID).Scan(&liveCount); err != nil {
		t.Fatalf("count live rule: %v", err)
	}
	if archivedCount != 0 || liveCount != 1 {
		t.Fatalf("rollback rules = archived %d live %d", archivedCount, liveCount)
	}
	var indexDef string
	if err := db.QueryRowContext(ctx, `select indexdef from pg_indexes where schemaname='public' and tablename='model_route_rules' and indexname='model_route_rules_scope_position'`).Scan(&indexDef); err != nil {
		t.Fatalf("rollback route index: %v", err)
	}
	if strings.Contains(indexDef, "WHERE") {
		t.Fatalf("rollback kept a partial route index: %s", indexDef)
	}
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("reapply 00039: %v", err)
	}
	if err := db.QueryRowContext(ctx, `select indexdef from pg_indexes where schemaname='public' and tablename='model_route_rules' and indexname='model_route_rules_scope_position'`).Scan(&indexDef); err != nil {
		t.Fatalf("reapply route index: %v", err)
	}
	if !strings.Contains(indexDef, "WHERE") {
		t.Fatalf("reapply did not restore the partial route index: %s", indexDef)
	}
}
