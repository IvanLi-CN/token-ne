package migrations

import (
	"context"
	"io/fs"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// TestRetentionScheduledTaskMigrationText pins the seeded task contract.
func TestRetentionScheduledTaskMigrationText(t *testing.T) {
	b, e := fs.ReadFile(FS, "00041_retention_scheduled_task.sql")
	if e != nil {
		t.Fatal(e)
	}
	text := string(b)
	up := strings.Split(strings.Split(text, "-- +goose Up")[1], "-- +goose Down")[0]
	down := strings.Split(text, "-- +goose Down")[1]
	for _, want := range []string{
		"insert into scheduled_tasks(key, kind, subject_id, interval_seconds, cron_expression, enabled, next_run_at)",
		"'retention.prune'",
		"null, 600",
		"'*/10 * * * *'",
		"true, now()",
		"on conflict (key) do nothing",
	} {
		if !strings.Contains(up, want) {
			t.Errorf("up migration missing %q", want)
		}
	}
	if !strings.Contains(down, "delete from scheduled_tasks where key = 'retention.prune'") {
		t.Errorf("down migration must delete the retention task key: %s", down)
	}
}

// TestRetentionScheduledTaskMigration proves 00041 seeds one global task, keeps
// operator edits on a re-run and removes the row and its runs on rollback.
func TestRetentionScheduledTaskMigration(t *testing.T) {
	base := envDatabaseURL(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	db, cleanup := scratchDatabase(t, ctx, base)
	defer cleanup()
	provider := migrationProvider(t, db)
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	var kind, cron string
	var subject *string
	var interval int
	var enabled bool
	var nextRunAt *time.Time
	if err := db.QueryRowContext(ctx, `
select kind,subject_id::text,interval_seconds,cron_expression,enabled,next_run_at
from scheduled_tasks where key='retention.prune'`).
		Scan(&kind, &subject, &interval, &cron, &enabled, &nextRunAt); err != nil {
		t.Fatalf("read seeded task: %v", err)
	}
	if kind != "retention.prune" || subject != nil || interval != 600 || cron != "*/10 * * * *" || !enabled || nextRunAt == nil {
		t.Fatalf("seeded task = kind=%q subject=%v interval=%d cron=%q enabled=%v next=%v",
			kind, subject, interval, cron, enabled, nextRunAt)
	}

	if _, err := db.ExecContext(ctx, `
insert into scheduled_task_runs(id,task_key,trigger,status) values($1,'retention.prune','manual','succeeded')`,
		uuid.NewString()); err != nil {
		t.Fatalf("insert run: %v", err)
	}

	// An operator edit must survive a migration re-run.
	if _, err := db.ExecContext(ctx, `
update scheduled_tasks set cron_expression='*/5 * * * *',enabled=false,next_run_at=null
where key='retention.prune'`); err != nil {
		t.Fatalf("edit task: %v", err)
	}
	b, err := fs.ReadFile(FS, "00041_retention_scheduled_task.sql")
	if err != nil {
		t.Fatal(err)
	}
	up := strings.Split(strings.Split(string(b), "-- +goose Up")[1], "-- +goose Down")[0]
	if _, err := db.ExecContext(ctx, up); err != nil {
		t.Fatalf("re-run seed: %v", err)
	}
	if err := db.QueryRowContext(ctx, `
select cron_expression,enabled from scheduled_tasks where key='retention.prune'`).Scan(&cron, &enabled); err != nil {
		t.Fatalf("read edited task: %v", err)
	}
	if cron != "*/5 * * * *" || enabled {
		t.Fatalf("seed overwrote operator edit: cron=%q enabled=%v", cron, enabled)
	}

	if _, err := provider.DownTo(ctx, 40); err != nil {
		t.Fatalf("rollback 00041: %v", err)
	}
	for _, query := range []string{
		"select count(*) from scheduled_tasks where key='retention.prune'",
		"select count(*) from scheduled_task_runs where task_key='retention.prune'",
	} {
		var count int
		if err := db.QueryRowContext(ctx, query).Scan(&count); err != nil {
			t.Fatalf("count after rollback: %v", err)
		}
		if count != 0 {
			t.Fatalf("rollback left %d rows for %s", count, query)
		}
	}

	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("reapply 00041: %v", err)
	}
	if err := db.QueryRowContext(ctx, `
select kind,subject_id::text,interval_seconds,cron_expression,enabled,next_run_at
from scheduled_tasks where key='retention.prune'`).
		Scan(&kind, &subject, &interval, &cron, &enabled, &nextRunAt); err != nil {
		t.Fatalf("read reapplied task: %v", err)
	}
	if kind != "retention.prune" || subject != nil || interval != 600 || cron != "*/10 * * * *" || !enabled || nextRunAt == nil {
		t.Fatalf("reapplied task = kind=%q subject=%v interval=%d cron=%q enabled=%v next=%v",
			kind, subject, interval, cron, enabled, nextRunAt)
	}
}
