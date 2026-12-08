package migrations

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
)

func TestPriceHistoryGuard(t *testing.T) {
	base := envDatabaseURL(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	db, cleanup := scratchDatabase(t, ctx, base)
	defer cleanup()
	provider := migrationProvider(t, db)
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	for _, tc := range []struct {
		name   string
		action string
	}{
		{"price_timeline_segments_price_revision_fk", "r"},
		{"price_timeline_segments_timeline_version_fk", "r"},
		{"price_timeline_versions_timeline_fk", "r"},
		{"pricing_recalc_segments_price_revision_fk", "r"},
		{"usage_events_price_revision_fk", "r"},
	} {
		var got string
		if err := db.QueryRowContext(ctx, "select confdeltype from pg_constraint where conname=$1", tc.name).Scan(&got); err != nil {
			t.Fatalf("constraint %s: %v", tc.name, err)
		}
		if got != tc.action {
			t.Fatalf("constraint %s delete action = %q, want %q", tc.name, got, tc.action)
		}
	}

	var validated bool
	if err := db.QueryRowContext(ctx, "select convalidated from pg_constraint where conname='usage_events_price_revision_fk'").Scan(&validated); err != nil {
		t.Fatalf("usage FK validation state: %v", err)
	}
	if validated {
		t.Fatal("usage_events_price_revision_fk must start NOT VALID")
	}

	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err = conn.ExecContext(ctx, "select set_config('token_ne.test_allow_price_history_delete','off',false)"); err != nil {
		t.Fatalf("disable test delete bypass: %v", err)
	}

	revisionID, timelineID, segmentID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	modelID := "guard-" + uuid.NewString()[:8]
	ledgerID := uuid.NewString()
	mustExec := func(query string, args ...any) {
		t.Helper()
		if _, err := conn.ExecContext(ctx, query, args...); err != nil {
			t.Fatalf("exec %q: %v", query, err)
		}
	}
	mustExec(`insert into price_ledgers(id,name) values($1,$2)`, ledgerID, modelID)
	mustExec(`insert into price_revisions(id,ledger_id,source,locked,scope) values($1,$2,'manual',false,'global')`, revisionID, ledgerID)
	mustExec(`insert into price_timelines(id,ledger_id,upstream_id,scope,current_version) values($1,$2,null,'global',1)`, timelineID, ledgerID)
	mustExec(`insert into price_timeline_versions(timeline_id,version) values($1,1)`, timelineID)
	mustExec(`insert into price_timeline_segments(id,timeline_id,version,valid_from,price_revision_id) values($1,$2,1,now(),$3)`, segmentID, timelineID, revisionID)

	for _, tc := range []struct {
		name  string
		query string
		args  []any
	}{
		{"price_revisions", "delete from price_revisions where id=$1", []any{revisionID}},
		{"price_timelines", "delete from price_timelines where id=$1", []any{timelineID}},
		{"price_timeline_versions", "delete from price_timeline_versions where timeline_id=$1", []any{timelineID}},
		{"price_timeline_segments", "delete from price_timeline_segments where id=$1", []any{segmentID}},
	} {
		_, err := conn.ExecContext(ctx, tc.query, tc.args...)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "P0001" {
			t.Fatalf("%s delete error = %v, want SQLSTATE P0001", tc.name, err)
		}
	}

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = tx.ExecContext(ctx, "select set_config('token_ne.test_allow_price_history_delete','on',true)"); err != nil {
		t.Fatalf("enable test delete bypass: %v", err)
	}
	_, err = tx.ExecContext(ctx, "delete from price_revisions where id=$1", revisionID)
	var pgErr *pgconn.PgError
	// PostgreSQL 19 reports RESTRICT violations as 23001; older versions use
	// 23503. Both prove the foreign key blocked the delete.
	if !errors.As(err, &pgErr) || (pgErr.Code != "23503" && pgErr.Code != "23001") {
		t.Fatalf("referenced revision delete error = %v, want SQLSTATE 23503 or 23001", err)
	}
	if err = tx.Rollback(); err != nil {
		t.Fatalf("rollback blocked delete: %v", err)
	}

	tx, err = conn.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = tx.ExecContext(ctx, "select set_config('token_ne.test_allow_price_history_delete','on',true)"); err != nil {
		t.Fatalf("enable test cleanup bypass: %v", err)
	}
	for _, step := range []struct {
		query string
		args  []any
	}{
		{"delete from price_timeline_segments where id=$1", []any{segmentID}},
		{"delete from price_timeline_versions where timeline_id=$1", []any{timelineID}},
		{"delete from price_timelines where id=$1", []any{timelineID}},
		{"delete from price_revisions where id=$1", []any{revisionID}},
	} {
		if _, err = tx.ExecContext(ctx, step.query, step.args...); err != nil {
			t.Fatalf("cleanup %q: %v", step.query, err)
		}
	}
	if err = tx.Commit(); err != nil {
		t.Fatalf("commit cleanup: %v", err)
	}

	if _, err := provider.DownTo(ctx, 35); err != nil {
		t.Fatalf("rollback 00036: %v", err)
	}
	var cascade string
	if err := db.QueryRowContext(ctx, `select confdeltype from pg_constraint where conname='price_timeline_segments_price_revision_id_fkey'`).Scan(&cascade); err != nil {
		t.Fatalf("cascade FK after rollback: %v", err)
	}
	if cascade != "c" {
		t.Fatalf("rollback did not restore cascade: %s", cascade)
	}
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("reapply 00036: %v", err)
	}
	var restrict string
	if err := db.QueryRowContext(ctx, `select confdeltype from pg_constraint where conname='price_timeline_segments_price_revision_fk'`).Scan(&restrict); err != nil {
		t.Fatalf("restrict FK after reapply: %v", err)
	}
	if restrict != "r" {
		t.Fatalf("reapply did not restore restrict: %s", restrict)
	}
}
