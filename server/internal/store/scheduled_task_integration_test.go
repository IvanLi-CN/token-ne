package store

import (
	"context"
	"testing"
	"time"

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
	saved, err := f.store.SaveProxySubscription(f.ctx, sub, true, "0 * * * *", f.audit)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = f.store.DeleteProxySubscription(context.Background(), saved.ID, f.audit)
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
	if task.Key != key || task.NextRunAt == nil {
		t.Fatalf("global task: %+v", task)
	}
	updated, err := f.store.UpdateScheduledTaskSchedule(f.ctx, key, "0 3 * * *", f.audit)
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
	duringRun, err := f.store.UpdateScheduledTaskSchedule(f.ctx, key, "0 4 * * *", f.audit)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.store.FinishScheduledTask(f.ctx, key, true, nil, updated.NextRunAt, claimed.LastStartedAt, f.audit); err != nil {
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
