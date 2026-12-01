package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/config"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

type subscriptionRepo struct {
	*egressRepo
	subs  map[string]store.ProxySubscription
	tasks map[string]store.ScheduledTask
	runs  map[string][]store.ScheduledTaskRun
}

func newSubscriptionRepo() *subscriptionRepo {
	return &subscriptionRepo{egressRepo: newEgressRepo(), subs: map[string]store.ProxySubscription{}, tasks: map[string]store.ScheduledTask{}, runs: map[string][]store.ScheduledTaskRun{}}
}

func (r *subscriptionRepo) ProxySubscriptions(context.Context) ([]store.ProxySubscription, error) {
	out := []store.ProxySubscription{}
	for _, p := range r.subs {
		out = append(out, p)
	}
	return out, nil
}

func (r *subscriptionRepo) ProxySubscription(_ context.Context, id string) (store.ProxySubscription, error) {
	p, ok := r.subs[id]
	if !ok {
		return store.ProxySubscription{}, store.ErrNotFound
	}
	return p, nil
}

func (r *subscriptionRepo) ProxySubscriptionByFingerprint(_ context.Context, fingerprint []byte) (store.ProxySubscription, error) {
	for _, p := range r.subs {
		if string(p.URLFingerprint) == string(fingerprint) {
			return p, nil
		}
	}
	return store.ProxySubscription{}, store.ErrNotFound
}

func (r *subscriptionRepo) SaveProxySubscription(_ context.Context, p store.ProxySubscription, create bool, _ store.Audit) (store.ProxySubscription, error) {
	if create {
		p.Created = time.Now().UTC()
	} else {
		old, ok := r.subs[p.ID]
		if !ok {
			return store.ProxySubscription{}, store.ErrNotFound
		}
		p.LastRefreshAt, p.LastSuccessAt, p.LastError, p.ConsecutiveFailures = old.LastRefreshAt, old.LastSuccessAt, old.LastError, old.ConsecutiveFailures
	}
	p.Updated = time.Now().UTC()
	r.subs[p.ID] = p
	task := store.ScheduledTask{Key: store.ProxySubscriptionTaskKey(), Kind: "proxy.subscription.refresh",
		IntervalSeconds: p.IntervalSeconds, CronExpression: "0 * * * *", Enabled: p.Enabled}
	if p.Enabled {
		next := time.Now().Add(time.Duration(p.IntervalSeconds) * time.Second)
		task.NextRunAt = &next
	}
	r.tasks[task.Key] = task
	return p, nil
}

func (r *subscriptionRepo) DeleteProxySubscription(_ context.Context, id string, _ store.Audit) error {
	if _, ok := r.subs[id]; !ok {
		return store.ErrNotFound
	}
	delete(r.subs, id)
	delete(r.tasks, store.ProxySubscriptionTaskKey())
	return nil
}

func (r *subscriptionRepo) ProxySubscriptionRuns(_ context.Context, id string, limit int) ([]store.ScheduledTaskRun, error) {
	rows := r.runs[id]
	if len(rows) > limit {
		rows = rows[:limit]
	}
	return rows, nil
}

func (r *subscriptionRepo) ScheduledTask(_ context.Context, key string) (store.ScheduledTask, error) {
	task, ok := r.tasks[key]
	if !ok {
		return store.ScheduledTask{}, store.ErrNotFound
	}
	return task, nil
}

func (r *subscriptionRepo) ScheduledTasks(context.Context) ([]store.ScheduledTask, error) {
	out := []store.ScheduledTask{}
	for _, task := range r.tasks {
		out = append(out, task)
	}
	return out, nil
}

func (r *subscriptionRepo) ScheduledTaskRuns(_ context.Context, key string, limit int) ([]store.ScheduledTaskRun, error) {
	out := []store.ScheduledTaskRun{}
	for _, rows := range r.runs {
		for _, run := range rows {
			if run.TaskKey == key {
				out = append(out, run)
			}
		}
	}
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (r *subscriptionRepo) ScheduledTaskRunsAll(_ context.Context, limit int) ([]store.ScheduledTaskRun, error) {
	out := []store.ScheduledTaskRun{}
	for _, rows := range r.runs {
		out = append(out, rows...)
	}
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (r *subscriptionRepo) UpdateScheduledTaskSchedule(_ context.Context, key, cron string, _ store.Audit) (store.ScheduledTask, error) {
	task, ok := r.tasks[key]
	if !ok {
		return store.ScheduledTask{}, store.ErrNotFound
	}
	task.CronExpression = cron
	next := time.Now().Add(5 * time.Minute)
	task.NextRunAt = &next
	r.tasks[key] = task
	return task, nil
}

func (r *subscriptionRepo) ProxySubscriptionNodeCount(context.Context, string) (int, error) {
	return 0, nil
}

func (r *subscriptionRepo) ProxySubscriptionURL(context.Context, string, []byte) (string, error) {
	return "https://example.com/api/sub/token", nil
}

func newSubscriptionHarness(t *testing.T) (http.Handler, config.Config, *http.Cookie, *subscriptionRepo) {
	t.Helper()
	cfg := config.Config{PublicOrigin: "https://admin.example", SessionSecret: strings.Repeat("s", 32), MasterKey: make([]byte, 32),
		AllowPrivateUpstreams: true, XrayProxyPortMin: 15000, XrayProxyPortMax: 15999}
	repo := newSubscriptionRepo()
	token, _ := auth.EncodeSession([]byte(cfg.SessionSecret), auth.Session{AdminID: repo.admin.ID, Expires: time.Now().Add(time.Hour).Unix(), Version: 1})
	return NewRouterWithEgress(cfg, repo, EgressOptions{NetworkReady: func(context.Context) error { return nil }}), cfg, &http.Cookie{Name: auth.CookieName, Value: token}, repo
}

func TestProxySubscriptionCRUD(t *testing.T) {
	h, cfg, cookie, repo := newSubscriptionHarness(t)
	body := `{"name":"XP","url":"https://example.com/api/sub/token","cron_expression":"*/5 * * * *","enabled":true}`
	w := request(h, cfg, cookie, "POST", "/api/proxy-subscriptions", body)
	if w.Code != 201 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"has_url":true`) || strings.Contains(w.Body.String(), "api/sub/token") || !strings.Contains(w.Body.String(), `"url":"https://example.com/••••••"`) || !strings.Contains(w.Body.String(), `"cron_expression":"*/5 * * * *"`) || !strings.Contains(w.Body.String(), `"next_run_at"`) {
		t.Fatalf("create shape: %s", w.Body.String())
	}
	contract(t, "/api/proxy-subscriptions", "POST", w)

	if w = request(h, cfg, cookie, "POST", "/api/proxy-subscriptions", body); w.Code != 409 || !strings.Contains(w.Body.String(), "proxy_subscription_url_exists") {
		t.Fatalf("duplicate: %d %s", w.Code, w.Body.String())
	}
	if w = request(h, cfg, cookie, "GET", "/api/proxy-subscriptions", ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"name":"XP"`) {
		t.Fatalf("list: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/proxy-subscriptions", "GET", w)
	id := strings.Split(strings.Split(w.Body.String(), `"id":"`)[1], `"`)[0]
	if w = request(h, cfg, cookie, "GET", "/api/plan-tasks", ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"label":"订阅更新"`) {
		t.Fatalf("plan task catalogue: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/plan-tasks", "GET", w)
	if w = request(h, cfg, cookie, "GET", "/api/scheduled-tasks", ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"kind":"proxy.subscription.refresh"`) {
		t.Fatalf("scheduled tasks: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/scheduled-tasks", "GET", w)
	taskKey := store.ProxySubscriptionTaskKey()
	repo.runs[id] = []store.ScheduledTaskRun{{
		ID: "run-1", TaskKey: taskKey, Trigger: "manual", Status: "succeeded",
		StartedAt: time.Now().UTC(), Summary: json.RawMessage("{}"),
	}}
	w = request(h, cfg, cookie, "GET", "/api/scheduled-tasks/"+url.PathEscape(taskKey)+"/runs", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"trigger":"manual"`) {
		t.Fatalf("scheduled task runs: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/scheduled-tasks/{task_key}/runs", "GET", w)

	if w = request(h, cfg, cookie, "GET", "/api/scheduled-task-runs", ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"task_key":"`+taskKey+`"`) {
		t.Fatalf("all scheduled task runs: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/scheduled-task-runs", "GET", w)
	w = request(h, cfg, cookie, "PATCH", "/api/scheduled-tasks/"+url.PathEscape(taskKey), `{"cron_expression":"*/5 * * * *"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"cron_expression":"*/5 * * * *"`) {
		t.Fatalf("task schedule: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/scheduled-tasks/{task_key}", "PATCH", w)
	if w = request(h, cfg, cookie, "PATCH", "/api/scheduled-tasks/"+url.PathEscape(taskKey), `{"cron_expression":"nope"}`); w.Code != 422 {
		t.Fatalf("invalid task schedule: %d %s", w.Code, w.Body.String())
	}

	if w = request(h, cfg, cookie, "GET", "/api/proxy-subscriptions/"+id+"/url", ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"url":"https://example.com/api/sub/token"`) {
		t.Fatalf("reveal: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/proxy-subscriptions/{subscription_id}/url", "GET", w)
	if w = request(h, cfg, cookie, "DELETE", "/api/proxy-subscriptions/"+id, ""); w.Code != 204 {
		t.Fatalf("delete: %d %s", w.Code, w.Body.String())
	}
}
