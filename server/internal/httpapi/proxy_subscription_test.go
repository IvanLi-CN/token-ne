package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/auth"
	"github.com/IvanLi-CN/token-ne/server/internal/config"
	"github.com/IvanLi-CN/token-ne/server/internal/proxyimport"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

type subscriptionRepo struct {
	*egressRepo
	subs        map[string]store.ProxySubscription
	tasks       map[string]store.ScheduledTask
	runs        map[string][]store.ScheduledTaskRun
	rawURL      string
	urls        map[string]string
	audits      map[string]bool
	bound       bool
	pruneUsage  int64
	pruneAudits int64
}

func newSubscriptionRepo() *subscriptionRepo {
	return &subscriptionRepo{egressRepo: newEgressRepo(), subs: map[string]store.ProxySubscription{}, tasks: map[string]store.ScheduledTask{}, runs: map[string][]store.ScheduledTaskRun{}, urls: map[string]string{}, audits: map[string]bool{}}
}

func (r *subscriptionRepo) ProxySubscriptions(context.Context) ([]store.ProxySubscription, error) {
	out := []store.ProxySubscription{}
	for _, p := range r.subs {
		if p.RetiredAt == nil {
			out = append(out, p)
		}
	}
	return out, nil
}

func (r *subscriptionRepo) ProxySubscription(_ context.Context, id string) (store.ProxySubscription, error) {
	p, ok := r.subs[id]
	if !ok || p.RetiredAt != nil {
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
		if !ok || old.RetiredAt != nil {
			return store.ProxySubscription{}, store.ErrNotFound
		}
		p.LastRefreshAt, p.LastSuccessAt, p.LastError, p.ConsecutiveFailures = old.LastRefreshAt, old.LastSuccessAt, old.LastError, old.ConsecutiveFailures
	}
	p.Updated = time.Now().UTC()
	r.subs[p.ID] = p
	if _, ok := r.tasks[store.ProxySubscriptionTaskKey()]; !ok {
		task := store.ScheduledTask{Key: store.ProxySubscriptionTaskKey(), Kind: "proxy.subscription.refresh",
			IntervalSeconds: p.IntervalSeconds, CronExpression: "0 * * * *", Enabled: true}
		next := time.Now().Add(time.Duration(task.IntervalSeconds) * time.Second)
		task.NextRunAt = &next
		r.tasks[task.Key] = task
	}
	return p, nil
}

func (r *subscriptionRepo) RetireProxySubscription(_ context.Context, id string, reason *string, a store.Audit) (store.ProxySubscription, error) {
	p, ok := r.subs[id]
	if !ok {
		return store.ProxySubscription{}, store.ErrNotFound
	}
	if p.RetiredAt != nil {
		return p, nil
	}
	now := time.Now().UTC()
	p.RetiredAt, p.RetiredBy, p.RetireReason = &now, &a.Actor, reason
	r.subs[id] = p
	for proxyID, proxy := range r.proxies {
		if proxy.SubscriptionID != nil && *proxy.SubscriptionID == id {
			proxy.RetiredAt, proxy.RetiredBy, proxy.RetireReason = &now, &a.Actor, reason
			proxy.InboundPort, proxy.HasInboundPort = 0, false
			proxy.RuntimeState, proxy.SwapPhase, proxy.Effective = "disabled", nil, false
			r.proxies[proxyID] = proxy
		}
	}
	return p, nil
}

func (r *subscriptionRepo) PurgeProxySubscription(_ context.Context, id string, _ *string, _ store.Audit) error {
	p, ok := r.subs[id]
	if !ok {
		return store.ErrNotFound
	}
	if p.RetiredAt == nil {
		return store.ErrConflict
	}
	if r.bound {
		return &store.ReferenceConflict{Refs: []store.Reference{{Kind: "upstream_binding", ID: "upstream-1"}}}
	}
	for proxyID, proxy := range r.proxies {
		if proxy.SubscriptionID != nil && *proxy.SubscriptionID == id {
			delete(r.proxies, proxyID)
		}
	}
	delete(r.subs, id)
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

func (r *subscriptionRepo) UpdateScheduledTaskSchedule(_ context.Context, key, cron, _ string, _ store.Audit) (store.ScheduledTask, error) {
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

func (r *subscriptionRepo) ProxySubscriptionNodeCounts(_ context.Context, ids []string) (map[string]int, error) {
	out := make(map[string]int, len(ids))
	for _, id := range ids {
		out[id] = 0
	}
	return out, nil
}

func (r *subscriptionRepo) ProxySubscriptionURL(_ context.Context, id string, _ []byte) (string, error) {
	if p, ok := r.subs[id]; !ok || p.RetiredAt != nil {
		return "", store.ErrNotFound
	}
	if value, ok := r.urls[id]; ok {
		return value, nil
	}
	if _, ok := r.subs[id]; !ok {
		return "", store.ErrNotFound
	}
	if r.rawURL != "" {
		return r.rawURL, nil
	}
	return "https://example.com/api/sub/token", nil
}

func (r *subscriptionRepo) checkAudit(a store.Audit) error {
	if a.ID == "" {
		return nil
	}
	if r.audits[a.ID] {
		return store.ErrConflict
	}
	r.audits[a.ID] = true
	return nil
}

func (r *subscriptionRepo) ApplyProxySubscriptionRefresh(_ context.Context, _ string, _ []proxyimport.Node, _ int, _ []byte, a store.Audit) (store.ProxySubscriptionRefreshResult, error) {
	if err := r.checkAudit(a); err != nil {
		return store.ProxySubscriptionRefreshResult{}, err
	}
	return store.ProxySubscriptionRefreshResult{Discovered: 1, Added: 1}, nil
}

func (r *subscriptionRepo) RecordProxySubscriptionRefresh(_ context.Context, id string, success bool, lastError *string, a store.Audit) error {
	if err := r.checkAudit(a); err != nil {
		return err
	}
	p := r.subs[id]
	p.LastRefreshAt = timePtr(time.Now().UTC())
	if success {
		p.LastSuccessAt = timePtr(time.Now().UTC())
		p.LastError = nil
		p.ConsecutiveFailures = 0
	} else {
		p.LastError = lastError
		p.ConsecutiveFailures++
	}
	r.subs[id] = p
	return nil
}

func (r *subscriptionRepo) FinishScheduledTask(_ context.Context, key string, success bool, lastError *string, next *time.Time, token *time.Time, _ bool, a store.Audit) error {
	if err := r.checkAudit(a); err != nil {
		return err
	}
	task, ok := r.tasks[key]
	if !ok || token == nil || task.LastStartedAt == nil || !task.LastStartedAt.Equal(*token) {
		return store.ErrLeaseLost
	}
	if success {
		task.LastStatus = stringPtr("succeeded")
		task.ConsecutiveFailures = 0
	} else {
		task.LastStatus = stringPtr("failed")
		task.LastError = lastError
		task.ConsecutiveFailures++
	}
	task.NextRunAt = next
	task.LeaseUntil = nil
	r.tasks[key] = task
	return nil
}

func (r *subscriptionRepo) RenewScheduledTaskLease(context.Context, string, time.Duration, time.Time) error {
	return nil
}

func (r *subscriptionRepo) PruneUsage(context.Context, time.Time, int) (int64, error) {
	r.pruneUsage++
	return 0, nil
}

func (r *subscriptionRepo) RollupUsage(context.Context, time.Time, time.Time) (int64, error) {
	return 0, nil
}

func (r *subscriptionRepo) DeleteDirtyHoursBefore(context.Context, time.Time) error {
	return nil
}

func (r *subscriptionRepo) RollupProgress(context.Context) (store.RollupProgress, error) {
	return store.RollupProgress{}, nil
}

func (r *subscriptionRepo) SetRollupResume(context.Context, time.Time) error {
	return nil
}

func (r *subscriptionRepo) ClearRollupResume(context.Context, time.Time) error {
	return nil
}

func (r *subscriptionRepo) DirtyRollupHours(context.Context, time.Time, time.Time) ([]time.Time, error) {
	return nil, nil
}

func (r *subscriptionRepo) PruneUsageRollups(context.Context, time.Time, int) (int64, error) {
	return 0, nil
}

func (r *subscriptionRepo) PruneAudit(context.Context, time.Time, int) (int64, error) {
	r.pruneAudits++
	return 0, nil
}

func (r *subscriptionRepo) PruneRouteRejections(context.Context, time.Time, int) (int64, error) {
	return 0, nil
}

func (r *subscriptionRepo) PruneConversations(context.Context, time.Time, int) (int64, error) {
	return 0, nil
}

func (r *subscriptionRepo) AdvanceConversationStatuses(context.Context, time.Time, time.Duration, time.Duration) (int64, error) {
	return 0, nil
}

func (r *subscriptionRepo) ClaimScheduledTask(_ context.Context, key string, lease time.Duration) (store.ScheduledTask, bool, error) {
	task, ok := r.tasks[key]
	if !ok || (task.LeaseUntil != nil && task.LeaseUntil.After(time.Now())) {
		return store.ScheduledTask{}, false, nil
	}
	now := time.Now().UTC()
	task.LastStartedAt = &now
	task.LeaseUntil = timePtr(now.Add(lease))
	task.LastStatus = stringPtr("running")
	r.tasks[key] = task
	return task, true, nil
}

func (r *subscriptionRepo) ClaimDueScheduledTask(context.Context, string, time.Duration) (store.ScheduledTask, bool, error) {
	return store.ScheduledTask{}, false, nil
}

func (r *subscriptionRepo) StartScheduledTaskRun(_ context.Context, key, trigger string) (store.ScheduledTaskRun, error) {
	run := store.ScheduledTaskRun{ID: "run-" + strconv.Itoa(len(r.runs[key])+1), TaskKey: key, Trigger: trigger, Status: "running", StartedAt: time.Now().UTC(), Summary: json.RawMessage("{}")}
	r.runs[key] = append(r.runs[key], run)
	return run, nil
}

func (r *subscriptionRepo) FinishScheduledTaskRun(_ context.Context, runID, status string, summary any, errMessage *string) error {
	for key, rows := range r.runs {
		for i := range rows {
			if rows[i].ID == runID {
				rows[i].Status = status
				rows[i].Error = errMessage
				raw, _ := json.Marshal(summary)
				rows[i].Summary = raw
				r.runs[key] = rows
				return nil
			}
		}
	}
	return store.ErrNotFound
}

func (r *subscriptionRepo) CleanupScheduledTaskRuns(context.Context, time.Time) error { return nil }

func timePtr(value time.Time) *time.Time { return &value }
func stringPtr(value string) *string     { return &value }

func newSubscriptionHarness(t *testing.T) (http.Handler, config.Config, *http.Cookie, *subscriptionRepo) {
	return newSubscriptionHarnessWithPrivate(t, true)
}

func newSubscriptionHarnessWithPrivate(t *testing.T, allowPrivate bool) (http.Handler, config.Config, *http.Cookie, *subscriptionRepo) {
	t.Helper()
	cfg := config.Config{PublicOrigin: "https://admin.example", SessionSecret: strings.Repeat("s", 32), MasterKey: make([]byte, 32),
		AllowPrivateUpstreams: allowPrivate, XrayProxyPortMin: 15000, XrayProxyPortMax: 15999}
	repo := newSubscriptionRepo()
	token, _ := auth.EncodeSession([]byte(cfg.SessionSecret), auth.Session{AdminID: repo.admin.ID, Expires: time.Now().Add(time.Hour).Unix(), Version: 1})
	return NewRouterWithEgress(cfg, repo, EgressOptions{NetworkReady: func(context.Context) error { return nil }}), cfg, &http.Cookie{Name: auth.CookieName, Value: token}, repo
}

func TestProxySubscriptionHTTPRequiresHTTPSByDefault(t *testing.T) {
	h, cfg, cookie, _ := newSubscriptionHarnessWithPrivate(t, false)
	w := request(h, cfg, cookie, "POST", "/api/proxy-subscriptions", `{"name":"Plain","url":"http://example.com/sub","enabled":true}`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), "must use https") {
		t.Fatalf("http subscription: %d %s", w.Code, w.Body.String())
	}
}

func TestProxySubscriptionCRUD(t *testing.T) {
	h, cfg, cookie, repo := newSubscriptionHarness(t)
	body := `{"name":"XP","url":"https://example.com/api/sub/token","enabled":true}`
	w := request(h, cfg, cookie, "POST", "/api/proxy-subscriptions", body)
	if w.Code != 201 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"has_url":true`) || strings.Contains(w.Body.String(), "api/sub/token") || !strings.Contains(w.Body.String(), `"url":"https://example.com/••••••"`) || !strings.Contains(w.Body.String(), `"cron_expression":"0 * * * *"`) || strings.Contains(w.Body.String(), `"next_run_at":null`) {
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
	if w = request(h, cfg, cookie, "GET", "/api/plan-tasks", ""); w.Code != 200 ||
		!strings.Contains(w.Body.String(), `"label":"订阅更新"`) ||
		!strings.Contains(w.Body.String(), `"task_type":"pricing.recalc"`) {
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

	if w = request(h, cfg, cookie, "PUT", "/api/proxy-subscriptions/"+id, `{"name":"XP","url":"","enabled":false}`); w.Code != 200 || !strings.Contains(w.Body.String(), `"next_run_at":null`) {
		t.Fatalf("disabled subscription shape: %d %s", w.Code, w.Body.String())
	}
	if w = request(h, cfg, cookie, "POST", "/api/proxy-subscriptions", `{"name":"Bad","url":"ftp://example.com/sub","enabled":true}`); w.Code != 422 || !strings.Contains(w.Body.String(), "proxy_subscription_url_invalid") {
		t.Fatalf("invalid URL code: %d %s", w.Code, w.Body.String())
	}
	if w = request(h, cfg, cookie, "GET", "/api/proxy-subscriptions/"+id+"/url", ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"url":"https://example.com/api/sub/token"`) {
		t.Fatalf("reveal: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/proxy-subscriptions/{subscription_id}/url", "GET", w)
	foundReveal := false
	for _, audit := range repo.fakeRepo.audits {
		if audit.Action == "proxy_subscription.reveal_url" && audit.TargetType == "proxy_subscription" && audit.TargetID != nil && *audit.TargetID == id {
			foundReveal = true
			if strings.Contains(string(audit.Payload), "api/sub/token") {
				t.Fatalf("reveal audit leaked URL: %s", audit.Payload)
			}
		}
	}
	if !foundReveal {
		t.Fatalf("reveal audit missing: %+v", repo.fakeRepo.audits)
	}
	if w = request(h, cfg, cookie, "DELETE", "/api/proxy-subscriptions/"+id, ""); w.Code != 204 {
		t.Fatalf("retire: %d %s", w.Code, w.Body.String())
	}
	if repo.subs[id].RetiredAt == nil {
		t.Fatal("retire did not mark the subscription")
	}
	if w = request(h, cfg, cookie, "GET", "/api/proxy-subscriptions/"+id, ""); w.Code != 404 {
		t.Fatalf("retired detail: %d %s", w.Code, w.Body.String())
	}
	if w = request(h, cfg, cookie, "POST", "/api/proxy-subscriptions/"+id+"/purge", `{"reason":"cleanup"}`); w.Code != 204 {
		t.Fatalf("purge: %d %s", w.Code, w.Body.String())
	}
	if _, ok := repo.subs[id]; ok {
		t.Fatal("purge left the subscription row")
	}
	if w = request(h, cfg, cookie, "GET", "/api/scheduled-tasks", ""); w.Code != 200 || !strings.Contains(w.Body.String(), "proxy.subscription.refresh") {
		t.Fatalf("purge removed global task: %d %s", w.Code, w.Body.String())
	}
}

func TestProxySubscriptionRejectsMaskedURL(t *testing.T) {
	h, cfg, cookie, _ := newSubscriptionHarness(t)
	w := request(h, cfg, cookie, "POST", "/api/proxy-subscriptions", `{"name":"Masked","url":"https://example.com/••••••","enabled":true}`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"url"`) {
		t.Fatalf("masked URL: %d %s", w.Code, w.Body.String())
	}
}

func TestProxySubscriptionFrequencyDetailPath(t *testing.T) {
	h, cfg, cookie, _ := newSubscriptionHarness(t)
	w := request(h, cfg, cookie, "POST", "/api/proxy-subscriptions", `{"name":"Freq","url":"https://example.com/sub","enabled":true,"interval_seconds":3600}`)
	if w.Code != 422 || !strings.Contains(w.Body.String(), `"path":"interval_seconds"`) {
		t.Fatalf("interval detail: %d %s", w.Code, w.Body.String())
	}
}

func TestProxySubscriptionPurgeRejectsBoundNode(t *testing.T) {
	h, cfg, cookie, repo := newSubscriptionHarness(t)
	if w := request(h, cfg, cookie, "POST", "/api/proxy-subscriptions", `{"name":"XP","url":"https://example.com/sub","enabled":true}`); w.Code != 201 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	var id string
	for key := range repo.subs {
		id = key
	}
	repo.bound = true
	if w := request(h, cfg, cookie, "DELETE", "/api/proxy-subscriptions/"+id, ""); w.Code != 204 {
		t.Fatalf("retire bound subscription: %d %s", w.Code, w.Body.String())
	}
	if w := request(h, cfg, cookie, "POST", "/api/proxy-subscriptions/"+id+"/purge", ""); w.Code != 409 || !strings.Contains(w.Body.String(), "proxy_subscription_bound") {
		t.Fatalf("bound purge: %d %s", w.Code, w.Body.String())
	}
	if _, ok := repo.subs[id]; !ok {
		t.Fatal("bound subscription was purged")
	}
	repo.bound = false
	if w := request(h, cfg, cookie, "POST", "/api/proxy-subscriptions/"+id+"/purge", ""); w.Code != 204 {
		t.Fatalf("unblocked purge: %d %s", w.Code, w.Body.String())
	}
}

func TestProxySubscriptionRefreshApplies(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("vless://11111111-1111-4111-8111-111111111111@proxy.example.com:443?encryption=none&security=tls&type=tcp#Test\n"))
	}))
	defer server.Close()
	h, cfg, cookie, repo := newSubscriptionHarness(t)
	w := request(h, cfg, cookie, "POST", "/api/proxy-subscriptions", `{"name":"XP","url":"https://example.com/sub","enabled":true}`)
	if w.Code != 201 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	id := strings.Split(strings.Split(w.Body.String(), `"id":"`)[1], `"`)[0]
	repo.rawURL = server.URL
	w = request(h, cfg, cookie, "POST", "/api/proxy-subscriptions/"+id+"/refresh", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"status":"succeeded"`) {
		t.Fatalf("refresh: %d %s", w.Code, w.Body.String())
	}
	contract(t, "/api/proxy-subscriptions/{subscription_id}/refresh", "POST", w)
}

func TestProxySubscriptionRefreshConflictAndNotFound(t *testing.T) {
	h, cfg, cookie, repo := newSubscriptionHarness(t)
	w := request(h, cfg, cookie, "POST", "/api/proxy-subscriptions", `{"name":"XP","url":"https://example.com/sub","enabled":true}`)
	if w.Code != 201 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	id := strings.Split(strings.Split(w.Body.String(), `"id":"`)[1], `"`)[0]
	lease := time.Now().Add(time.Minute)
	task := repo.tasks[store.ProxySubscriptionTaskKey()]
	task.LeaseUntil = &lease
	repo.tasks[task.Key] = task
	if w = request(h, cfg, cookie, "POST", "/api/proxy-subscriptions/"+id+"/refresh", ""); w.Code != 409 || !strings.Contains(w.Body.String(), "proxy_subscription_running") {
		t.Fatalf("refresh during lease: %d %s", w.Code, w.Body.String())
	}
	if w = request(h, cfg, cookie, "POST", "/api/proxy-subscriptions/00000000-0000-4000-8000-000000000000/refresh", ""); w.Code != 404 {
		t.Fatalf("refresh unknown: %d %s", w.Code, w.Body.String())
	}
}
