package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/businesstime"
	"github.com/google/uuid"
)

func TestScheduledTaskCronPersistenceIntegration(t *testing.T) {
	f := newEgressFixture(t)
	id := uuid.NewString()
	name := "sched-" + id[:8]
	sub := ProxySubscription{
		ID: id, Name: name, URLCiphertext: []byte("cipher"), URLNonce: make([]byte, 12),
		URLFingerprint: []byte(id)[:16], IntervalSeconds: 3600, Enabled: true,
	}
	// Fingerprint must be 32 bytes; use a stable padded value rather than the
	// 16-byte UUID slice above.
	fingerprint := make([]byte, 32)
	copy(fingerprint, id)
	sub.URLFingerprint = fingerprint
	saved, err := f.store.SaveProxySubscription(f.ctx, sub, true, f.audit)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = f.store.RetireProxySubscription(cleanup, saved.ID, nil, f.audit)
		_ = f.store.PurgeProxySubscription(cleanup, saved.ID, nil, f.audit)
	})
	key := ProxySubscriptionTaskKey()
	var taskCount int
	if err := f.store.Pool.QueryRow(f.ctx, "select count(*) from scheduled_tasks where kind=$1", "proxy.subscription.refresh").Scan(&taskCount); err != nil {
		t.Fatal(err)
	}
	if taskCount != 1 {
		t.Fatalf("subscription refresh task rows = %d, want 1", taskCount)
	}
	task, err := f.store.ScheduledTask(f.ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	restoreScheduledTask(t, f, key, task)
	if task.Key != key || task.NextRunAt == nil {
		t.Fatalf("global task: %+v", task)
	}
	updated, err := f.store.UpdateScheduledTaskSchedule(f.ctx, key, "0 3 * * *", "UTC", f.audit)
	if err != nil {
		t.Fatal(err)
	}
	if updated.CronExpression != "0 3 * * *" || updated.IntervalSeconds != 86400 || updated.NextRunAt == nil {
		t.Fatalf("updated task: %+v", updated)
	}
	claimed, ok, err := f.store.ClaimScheduledTask(f.ctx, key, time.Minute)
	if err != nil || !ok || claimed.LastStartedAt == nil {
		t.Fatalf("claim: %+v %v %v", claimed, ok, err)
	}
	if err := f.store.RenewScheduledTaskLease(f.ctx, key, time.Minute, *claimed.LastStartedAt); err != nil {
		t.Fatal(err)
	}
	duringRun, err := f.store.UpdateScheduledTaskSchedule(f.ctx, key, "0 4 * * *", "UTC", f.audit)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.store.FinishScheduledTask(f.ctx, key, true, nil, updated.NextRunAt, claimed.LastStartedAt, true, f.audit); err != nil {
		t.Fatal(err)
	}
	afterRun, err := f.store.ScheduledTask(f.ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	if duringRun.NextRunAt == nil || afterRun.NextRunAt == nil || !afterRun.NextRunAt.Equal(*duringRun.NextRunAt) {
		t.Fatalf("in-flight finish overwrote edited schedule: during=%v after=%v", duringRun.NextRunAt, afterRun.NextRunAt)
	}
	next, err := f.store.ProxySubscription(f.ctx, saved.ID)
	if err != nil {
		t.Fatal(err)
	}
	if next.IntervalSeconds != 86400 {
		t.Fatalf("subscription compatibility interval = %d", next.IntervalSeconds)
	}

	// A live lease blocks a second claim; an expired lease is reclaimable.
	held, ok, err := f.store.ClaimScheduledTask(f.ctx, key, time.Minute)
	if err != nil || !ok {
		t.Fatalf("hold lease: %+v %v %v", held, ok, err)
	}
	if _, ok, err := f.store.ClaimScheduledTask(f.ctx, key, time.Minute); err != nil || ok {
		t.Fatalf("live lease was claimed twice: ok=%v err=%v", ok, err)
	}
	if _, err := f.store.Pool.Exec(f.ctx, "update scheduled_tasks set lease_until=now()-interval '1 second' where key=$1", key); err != nil {
		t.Fatal(err)
	}
	reclaimed, ok, err := f.store.ClaimScheduledTask(f.ctx, key, time.Minute)
	if err != nil || !ok || reclaimed.LastStartedAt == nil {
		t.Fatalf("expired lease not reclaimed: %+v %v %v", reclaimed, ok, err)
	}
	msg := "test failure"
	if err := f.store.FinishScheduledTask(f.ctx, key, false, &msg, updated.NextRunAt, reclaimed.LastStartedAt, false, f.audit); err != nil {
		t.Fatal(err)
	}
	failed, err := f.store.ScheduledTask(f.ctx, key)
	if err != nil || failed.ConsecutiveFailures != 1 || failed.LeaseUntil != nil {
		t.Fatalf("failed finish bookkeeping: %+v %v", failed, err)
	}

	run, err := f.store.StartScheduledTaskRun(f.ctx, key, "manual")
	if err != nil {
		t.Fatal(err)
	}
	if err := f.store.FinishScheduledTaskRun(f.ctx, run.ID, "succeeded", map[string]int{"added": 1}, nil); err != nil {
		t.Fatal(err)
	}
	runs, err := f.store.ScheduledTaskRuns(f.ctx, key, 20)
	if err != nil {
		t.Fatal(err)
	}
	foundRun := false
	for _, row := range runs {
		if row.ID == run.ID && row.Trigger == "manual" && row.Status == "succeeded" {
			foundRun = true
		}
	}
	if !foundRun {
		t.Fatalf("run %s missing from %+v", run.ID, runs)
	}
	all, err := f.store.ScheduledTaskRunsAll(f.ctx, 100)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, row := range all {
		if row.TaskKey == key {
			found = true
		}
	}
	if !found {
		t.Fatalf("aggregate runs did not include %s", key)
	}
}

func TestScheduledTaskDueClaimAndFencingIntegration(t *testing.T) {
	f := newEgressFixture(t)
	key := ProxySubscriptionTaskKey()
	if orig, e := f.store.ScheduledTask(f.ctx, key); e == nil {
		restoreScheduledTask(t, f, key, orig)
	}
	if _, e := f.store.Pool.Exec(f.ctx, `update scheduled_tasks set next_run_at=now()-interval '1 minute', lease_until=null where key=$1`, key); e != nil {
		t.Fatal(e)
	}
	claimed, ok, e := f.store.ClaimDueScheduledTask(f.ctx, "proxy.subscription.refresh", time.Minute)
	if e != nil || !ok || claimed.LastStartedAt == nil {
		t.Fatalf("due claim: %+v ok=%v err=%v", claimed, ok, e)
	}
	stale := claimed.LastStartedAt.Add(-time.Second)
	if e := f.store.RenewScheduledTaskLease(f.ctx, key, time.Minute, stale); !errors.Is(e, ErrLeaseLost) {
		t.Fatalf("stale renew = %v, want ErrLeaseLost", e)
	}
	if e := f.store.FinishScheduledTask(f.ctx, key, true, nil, nil, &stale, true, f.audit); !errors.Is(e, ErrLeaseLost) {
		t.Fatalf("stale finish = %v, want ErrLeaseLost", e)
	}
	next := time.Now().Add(time.Hour).Truncate(time.Microsecond)
	if e := f.store.FinishScheduledTask(f.ctx, key, true, nil, &next, claimed.LastStartedAt, true, f.audit); e != nil {
		t.Fatalf("owner finish: %v", e)
	}
	task, e := f.store.ScheduledTask(f.ctx, key)
	if e != nil {
		t.Fatal(e)
	}
	if task.NextRunAt == nil || !task.NextRunAt.Equal(next) {
		t.Fatalf("owner finish next_run_at = %v, want %v", task.NextRunAt, next)
	}
}

func TestScheduledTaskFailureUsesRetryAfterEditIntegration(t *testing.T) {
	f := newEgressFixture(t)
	key := ProxySubscriptionTaskKey()
	if orig, e := f.store.ScheduledTask(f.ctx, key); e == nil {
		restoreScheduledTask(t, f, key, orig)
	}
	claimed, ok, err := f.store.ClaimScheduledTask(f.ctx, key, time.Minute)
	if err != nil || !ok {
		t.Fatalf("claim: %+v %v %v", claimed, ok, err)
	}
	if _, err := f.store.UpdateScheduledTaskSchedule(f.ctx, key, "0 3 * * *", "UTC", f.audit); err != nil {
		t.Fatal(err)
	}
	retry := time.Now().Add(2 * time.Minute).Truncate(time.Microsecond)
	if err := f.store.FinishScheduledTask(f.ctx, key, false, nil, &retry, claimed.LastStartedAt, false, f.audit); err != nil {
		t.Fatal(err)
	}
	task, err := f.store.ScheduledTask(f.ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	if task.NextRunAt == nil || !task.NextRunAt.Equal(retry) {
		t.Fatalf("failed scheduled run next_run_at = %v, want retry %v", task.NextRunAt, retry)
	}
}

func restoreScheduledTask(t *testing.T, f *egressFixture, key string, orig ScheduledTask) {
	t.Helper()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = f.store.Pool.Exec(ctx, `update scheduled_tasks set cron_expression=$2,interval_seconds=$3,enabled=$4,next_run_at=$5,lease_until=$6,last_started_at=$7,last_finished_at=$8,last_status=$9,last_error=$10,consecutive_failures=$11,updated_at=now() where key=$1`,
			key, orig.CronExpression, orig.IntervalSeconds, orig.Enabled, orig.NextRunAt, orig.LeaseUntil, orig.LastStartedAt, orig.LastFinishedAt, orig.LastStatus, orig.LastError, orig.ConsecutiveFailures)
	})
}

// Saving the business timezone re-anchors every enabled cron task in the same
// transaction; a disabled task keeps its null next run.
func TestSetBusinessTimezoneReanchorsTasksIntegration(t *testing.T) {
	f := newEgressFixture(t)
	key := ProxySubscriptionTaskKey()
	task, err := f.store.ScheduledTask(f.ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	restoreScheduledTask(t, f, key, task)
	var previous string
	hadPrevious := true
	if err := f.store.Pool.QueryRow(f.ctx, `select value #>> '{}' from system_state where key=$1`, businesstime.Key).Scan(&previous); err != nil {
		hadPrevious = false
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if hadPrevious {
			_, _ = f.store.Pool.Exec(ctx, `insert into system_state(key,value) values($1,to_jsonb($2::text))
 on conflict(key) do update set value=excluded.value, updated_at=now()`, businesstime.Key, previous)
			return
		}
		_, _ = f.store.Pool.Exec(ctx, `delete from system_state where key=$1`, businesstime.Key)
	})
	if _, err := f.store.Pool.Exec(f.ctx, `update scheduled_tasks set enabled=true where key=$1`, key); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.UpdateScheduledTaskSchedule(f.ctx, key, "0 3 * * *", "UTC", f.audit); err != nil {
		t.Fatal(err)
	}
	if err := f.store.SetBusinessTimezone(f.ctx, "Asia/Shanghai", f.audit); err != nil {
		t.Fatal(err)
	}
	got, err := f.store.ScheduledTask(f.ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	loc, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	if got.NextRunAt == nil {
		t.Fatal("enabled task lost its next run")
	}
	local := got.NextRunAt.In(loc)
	if local.Hour() != 3 || local.Minute() != 0 {
		t.Fatalf("next run = %s, want local 03:00", local)
	}
	if got.IntervalSeconds != 86400 {
		t.Fatalf("interval = %d, want 86400", got.IntervalSeconds)
	}
	if _, err := f.store.Pool.Exec(f.ctx, `update scheduled_tasks set enabled=false,next_run_at=null where key=$1`, key); err != nil {
		t.Fatal(err)
	}
	if err := f.store.SetBusinessTimezone(f.ctx, "Europe/Berlin", f.audit); err != nil {
		t.Fatal(err)
	}
	disabled, err := f.store.ScheduledTask(f.ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	if disabled.NextRunAt != nil {
		t.Fatalf("disabled task gained a next run: %s", disabled.NextRunAt)
	}
}
