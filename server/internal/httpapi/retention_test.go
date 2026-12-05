package httpapi

import (
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/retention"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

func retentionTask() store.ScheduledTask {
	next := time.Now().UTC().Add(time.Minute)
	return store.ScheduledTask{
		Key: retention.TaskKey, Kind: retention.TaskKind, IntervalSeconds: 600,
		CronExpression: retention.DefaultCron, Enabled: true, NextRunAt: &next,
	}
}

func TestRetentionTaskPlanCatalogue(t *testing.T) {
	h, cfg, cookie, _ := newSubscriptionHarness(t)
	w := request(h, cfg, cookie, "GET", "/api/plan-tasks", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"task_type":"retention.prune"`) ||
		!strings.Contains(w.Body.String(), `"label":"保留期清理"`) ||
		!strings.Contains(w.Body.String(), `"group_key":"system"`) {
		t.Fatalf("plan tasks: %d %s", w.Code, w.Body.String())
	}
}

func TestRetentionTaskManualRun(t *testing.T) {
	h, cfg, cookie, repo := newSubscriptionHarness(t)
	repo.tasks[retention.TaskKey] = retentionTask()

	w := request(h, cfg, cookie, "POST", "/api/scheduled-tasks/"+retention.TaskKey+"/run", "")
	if w.Code != 200 {
		t.Fatalf("manual retention run: %d %s", w.Code, w.Body.String())
	}
	body := w.Body.String()
	for _, want := range []string{`"task_key":"retention.prune"`, `"trigger":"manual"`, `"status":"succeeded"`, `"batches":1`} {
		if !strings.Contains(body, want) {
			t.Fatalf("manual retention response missing %s: %s", want, body)
		}
	}
	if repo.pruneUsage != 1 || repo.pruneAudits != 1 {
		t.Fatalf("prune calls usage=%d audit=%d", repo.pruneUsage, repo.pruneAudits)
	}
}

func TestRetentionTaskBusyLeaseReturnsConflict(t *testing.T) {
	h, cfg, cookie, repo := newSubscriptionHarness(t)
	task := retentionTask()
	lease := time.Now().UTC().Add(time.Minute)
	task.LeaseUntil = &lease
	repo.tasks[retention.TaskKey] = task

	w := request(h, cfg, cookie, "POST", "/api/scheduled-tasks/"+retention.TaskKey+"/run", "")
	if w.Code != 409 || !strings.Contains(w.Body.String(), "retention_running") {
		t.Fatalf("busy retention run: %d %s", w.Code, w.Body.String())
	}
	if repo.pruneUsage != 0 || repo.pruneAudits != 0 {
		t.Fatal("busy lease still pruned")
	}
}
