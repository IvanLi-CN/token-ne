package proxysub

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/proxyimport"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

type refreshFakeStore struct {
	sub          store.ProxySubscription
	rawURL       string
	applied      bool
	appliedCount int
	updated      bool
	success      bool
	finished     string
	nextRunAt    *time.Time
	task         store.ScheduledTask
	subs         []store.ProxySubscription
	runStarts    int
	taskFinishes int
}

func (f *refreshFakeStore) ProxySubscription(context.Context, string) (store.ProxySubscription, error) {
	return f.sub, nil
}
func (f *refreshFakeStore) ProxySubscriptionURL(context.Context, string, []byte) (string, error) {
	return f.rawURL, nil
}
func (f *refreshFakeStore) ProxySubscriptions(context.Context) ([]store.ProxySubscription, error) {
	if len(f.subs) > 0 {
		return f.subs, nil
	}
	return []store.ProxySubscription{f.sub}, nil
}
func (f *refreshFakeStore) ApplyProxySubscriptionRefresh(context.Context, string, []proxyimport.Node, int, []byte, store.Audit) (store.ProxySubscriptionRefreshResult, error) {
	f.applied = true
	f.appliedCount++
	return store.ProxySubscriptionRefreshResult{Discovered: 1, Added: 1}, nil
}
func (f *refreshFakeStore) RecordProxySubscriptionRefresh(_ context.Context, _ string, success bool, _ *string, _ store.Audit) error {
	f.updated, f.success = true, success
	return nil
}
func (f *refreshFakeStore) FinishScheduledTask(_ context.Context, _ string, _ bool, _ *string, next *time.Time, _ store.Audit) error {
	f.nextRunAt = next
	f.taskFinishes++
	return nil
}
func (f *refreshFakeStore) ClaimScheduledTask(context.Context, string, time.Duration) (store.ScheduledTask, bool, error) {
	if f.task.Key != "" {
		return f.task, true, nil
	}
	next := time.Now().Add(time.Hour)
	return store.ScheduledTask{Key: store.ProxySubscriptionTaskKey(), IntervalSeconds: 3600, CronExpression: "0 * * * *", Enabled: true, NextRunAt: &next}, true, nil
}
func (f *refreshFakeStore) ClaimDueScheduledTask(context.Context, string, time.Duration) (store.ScheduledTask, bool, error) {
	return store.ScheduledTask{}, false, nil
}
func (f *refreshFakeStore) StartScheduledTaskRun(_ context.Context, key, trigger string) (store.ScheduledTaskRun, error) {
	f.runStarts++
	return store.ScheduledTaskRun{ID: "run-1", TaskKey: key, Trigger: trigger, Status: "running"}, nil
}
func (f *refreshFakeStore) FinishScheduledTaskRun(_ context.Context, _ string, status string, _ any, _ *string) error {
	f.finished = status
	return nil
}
func (f *refreshFakeStore) CleanupScheduledTaskRuns(context.Context, time.Time) error { return nil }

func TestRefreshAppliesAndSchedules(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(testVLESS))
	}))
	defer server.Close()
	repo := &refreshFakeStore{sub: store.ProxySubscription{ID: "sub-1", Name: "XP", IntervalSeconds: 3600, Enabled: true}, rawURL: server.URL}
	service := &Service{Store: repo, AllowPrivate: true}
	result, err := service.Refresh(context.Background(), "sub-1", store.Audit{})
	if err != nil {
		t.Fatal(err)
	}
	if !repo.applied || !repo.updated || !repo.success || repo.finished != "succeeded" || repo.nextRunAt == nil {
		t.Fatalf("refresh did not commit: %+v", repo)
	}
	if result.Result.Added != 1 || result.Run.Status != "succeeded" {
		t.Fatalf("result: %+v", result)
	}
}

func TestRefreshFailureKeepsBackoff(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()
	repo := &refreshFakeStore{sub: store.ProxySubscription{ID: "sub-1", Name: "XP", IntervalSeconds: 3600, Enabled: true}, rawURL: server.URL}
	service := &Service{Store: repo, AllowPrivate: true}
	_, err := service.Refresh(context.Background(), "sub-1", store.Audit{})
	if Code(err) != "proxy_subscription_fetch_failed" {
		t.Fatalf("code=%q err=%v", Code(err), err)
	}
	if repo.applied || !repo.updated || repo.success || repo.finished != "failed" || repo.nextRunAt == nil {
		t.Fatalf("failure did not record: %+v", repo)
	}
}

func TestManualRefreshPreservesSchedule(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(testVLESS))
	}))
	defer server.Close()
	next := time.Now().Add(42 * time.Minute).UTC().Truncate(time.Second)
	repo := &refreshFakeStore{
		sub:    store.ProxySubscription{ID: "sub-1", Name: "XP", IntervalSeconds: 3600, Enabled: true},
		rawURL: server.URL,
		task:   store.ScheduledTask{Key: store.ProxySubscriptionTaskKey(), CronExpression: "0 * * * *", IntervalSeconds: 3600, Enabled: true, NextRunAt: &next},
	}
	service := &Service{Store: repo, AllowPrivate: true}
	if _, err := service.Refresh(context.Background(), "sub-1", store.Audit{}); err != nil {
		t.Fatal(err)
	}
	if repo.nextRunAt == nil || !repo.nextRunAt.Equal(next) {
		t.Fatalf("manual refresh moved schedule: got %v want %v", repo.nextRunAt, next)
	}
}

func TestScheduledRefreshUsesCron(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(testVLESS))
	}))
	defer server.Close()
	due := time.Now().Add(-time.Minute)
	task := store.ScheduledTask{Key: store.ProxySubscriptionTaskKey(), CronExpression: "*/5 * * * *", IntervalSeconds: 300, Enabled: true, NextRunAt: &due}
	repo := &refreshFakeStore{
		sub:    store.ProxySubscription{ID: "sub-1", Name: "XP", IntervalSeconds: 300, Enabled: true},
		rawURL: server.URL,
	}
	service := &Service{Store: repo, AllowPrivate: true}
	if _, err := service.refresh(context.Background(), "sub-1", "scheduled", store.Audit{}, true, task); err != nil {
		t.Fatal(err)
	}
	if repo.nextRunAt == nil || !repo.nextRunAt.After(time.Now()) || repo.nextRunAt.Minute()%5 != 0 {
		t.Fatalf("scheduled next run = %v", repo.nextRunAt)
	}
}

func TestRefreshAllUsesOneGlobalTaskRun(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(testVLESS))
	}))
	defer server.Close()
	repo := &refreshFakeStore{
		sub:    store.ProxySubscription{ID: "sub-1", Name: "XP", IntervalSeconds: 300, Enabled: true},
		rawURL: server.URL,
		subs: []store.ProxySubscription{
			{ID: "sub-1", Name: "XP", IntervalSeconds: 300, Enabled: true},
			{ID: "sub-2", Name: "Backup", IntervalSeconds: 300, Enabled: true},
			{ID: "sub-3", Name: "Paused", IntervalSeconds: 300, Enabled: false},
		},
	}
	service := &Service{Store: repo, AllowPrivate: true}
	result, err := service.RefreshAll(context.Background(), store.Audit{})
	if err != nil {
		t.Fatal(err)
	}
	if repo.runStarts != 1 || repo.taskFinishes != 1 {
		t.Fatalf("batch split task runs: starts=%d finishes=%d", repo.runStarts, repo.taskFinishes)
	}
	if repo.appliedCount != 2 {
		t.Fatalf("refreshed %d subscriptions, want 2", repo.appliedCount)
	}
	if result.Run.Status != "succeeded" || result.Result.Discovered != 2 {
		t.Fatalf("batch result: %+v", result)
	}
}
