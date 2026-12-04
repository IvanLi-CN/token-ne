package proxysub

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/proxyimport"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

type refreshFakeStore struct {
	sub            store.ProxySubscription
	rawURL         string
	applied        bool
	appliedCount   int
	updated        bool
	success        bool
	finished       string
	nextRunAt      *time.Time
	task           store.ScheduledTask
	subs           []store.ProxySubscription
	runStarts      int
	taskFinishes   int
	auditIDs       []string
	renewErr       error
	renewCalls     int
	renewFailAt    int
	claimHeld      bool
	appliedNodes   []proxyimport.Node
	appliedIssues  int
	finishSuccess  bool
	finishPreserve bool
	finishToken    *time.Time
	runSummary     string
	runError       *string
	runTrigger     string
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
func (f *refreshFakeStore) ApplyProxySubscriptionRefresh(_ context.Context, _ string, nodes []proxyimport.Node, issues int, _ []byte, a store.Audit) (store.ProxySubscriptionRefreshResult, error) {
	f.auditIDs = append(f.auditIDs, a.ID)
	f.appliedNodes = nodes
	f.appliedIssues = issues
	f.applied = true
	f.appliedCount++
	f.updated, f.success = true, true
	return store.ProxySubscriptionRefreshResult{Discovered: 1, Added: 1}, nil
}
func (f *refreshFakeStore) RecordProxySubscriptionRefresh(_ context.Context, _ string, success bool, _ *string, a store.Audit) error {
	f.auditIDs = append(f.auditIDs, a.ID)
	f.updated, f.success = true, success
	return nil
}
func (f *refreshFakeStore) FinishScheduledTask(_ context.Context, _ string, success bool, _ *string, next *time.Time, token *time.Time, preserve bool, a store.Audit) error {
	f.auditIDs = append(f.auditIDs, a.ID)
	f.nextRunAt = next
	f.finishSuccess, f.finishPreserve, f.finishToken = success, preserve, token
	f.taskFinishes++
	return nil
}
func (f *refreshFakeStore) RenewScheduledTaskLease(context.Context, string, time.Duration, time.Time) error {
	f.renewCalls++
	if f.renewFailAt > 0 && f.renewCalls == f.renewFailAt {
		return f.renewErr
	}
	return nil
}
func (f *refreshFakeStore) ClaimScheduledTask(context.Context, string, time.Duration) (store.ScheduledTask, bool, error) {
	if f.claimHeld {
		return store.ScheduledTask{}, false, nil
	}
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
	f.runTrigger = trigger
	return store.ScheduledTaskRun{ID: "run-1", TaskKey: key, Trigger: trigger, Status: "running"}, nil
}
func (f *refreshFakeStore) FinishScheduledTaskRun(_ context.Context, _ string, status string, summary any, message *string) error {
	f.finished = status
	if raw, err := json.Marshal(summary); err == nil {
		f.runSummary = string(raw)
	}
	f.runError = message
	return nil
}
func (f *refreshFakeStore) CleanupScheduledTaskRuns(context.Context, time.Time) error { return nil }

func (f *refreshFakeStore) BusinessTimezone(context.Context) (string, bool, error) {
	return "", false, nil
}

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
	if len(repo.appliedNodes) != 1 || repo.appliedIssues != 0 {
		t.Fatalf("apply input nodes=%d issues=%d", len(repo.appliedNodes), repo.appliedIssues)
	}
	if !strings.Contains(repo.runSummary, `"discovered"`) || !strings.Contains(repo.runSummary, `"mode":"single"`) {
		t.Fatalf("run summary = %s", repo.runSummary)
	}
	if result.Result.Added != 1 || result.Run.Status != "succeeded" {
		t.Fatalf("result: %+v", result)
	}
}

func TestRefreshForwardsRejectedEntryCount(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(testVLESS + "not a link\n"))
	}))
	defer server.Close()
	repo := &refreshFakeStore{sub: store.ProxySubscription{ID: "sub-1", Name: "XP", IntervalSeconds: 3600, Enabled: true}, rawURL: server.URL}
	service := &Service{Store: repo, AllowPrivate: true}
	if _, err := service.Refresh(context.Background(), "sub-1", store.Audit{}); err != nil {
		t.Fatal(err)
	}
	if len(repo.appliedNodes) != 1 || repo.appliedIssues != 1 {
		t.Fatalf("apply input nodes=%d issues=%d", len(repo.appliedNodes), repo.appliedIssues)
	}
}

func TestManualRefreshFailureKeepsSchedule(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()
	repo := &refreshFakeStore{sub: store.ProxySubscription{ID: "sub-1", Name: "XP", IntervalSeconds: 3600, Enabled: true}, rawURL: server.URL}
	service := &Service{Store: repo, AllowPrivate: true}
	_, err := service.Refresh(context.Background(), "sub-1", store.Audit{ID: "req-audit-1"})
	if Code(err) != "proxy_subscription_fetch_failed" {
		t.Fatalf("code=%q err=%v", Code(err), err)
	}
	if repo.applied || !repo.updated || repo.success || repo.finished != "failed" || repo.nextRunAt == nil {
		t.Fatalf("failure did not record: %+v", repo)
	}
	for _, id := range repo.auditIDs {
		if id != "" {
			t.Fatalf("refresh reused pre-generated audit ID %q", id)
		}
	}
}

func TestScheduledFailureUsesBackoff(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()
	now := time.Now()
	task := store.ScheduledTask{Key: store.ProxySubscriptionTaskKey(), IntervalSeconds: 3600, CronExpression: "0 * * * *", Enabled: true, ConsecutiveFailures: 1, LastStartedAt: &now}
	repo := &refreshFakeStore{sub: store.ProxySubscription{ID: "sub-1", Name: "XP", IntervalSeconds: 3600, Enabled: true}, rawURL: server.URL}
	service := &Service{Store: repo, AllowPrivate: true}
	if _, err := service.refreshAll(context.Background(), "scheduled", store.Audit{}, true, task); Code(err) != "proxy_subscription_batch_failed" {
		t.Fatalf("expected batch failure, got %v", err)
	}
	if repo.nextRunAt == nil {
		t.Fatal("missing next run")
	}
	if d := time.Until(*repo.nextRunAt); d < 90*time.Second || d > 3*time.Minute {
		t.Fatalf("scheduled backoff = %s", d)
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
	if !repo.finishPreserve || (repo.task.LastStartedAt != nil && (repo.finishToken == nil || !repo.finishToken.Equal(*repo.task.LastStartedAt))) {
		t.Fatalf("manual refresh lost edit fence: preserve=%v token=%v", repo.finishPreserve, repo.finishToken)
	}
}

func TestManualRefreshPreservesDueSlot(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(testVLESS))
	}))
	defer server.Close()
	due := time.Now().Add(-time.Minute).UTC().Truncate(time.Second)
	repo := &refreshFakeStore{
		sub:    store.ProxySubscription{ID: "sub-1", Name: "XP", IntervalSeconds: 3600, Enabled: true},
		rawURL: server.URL,
		task:   store.ScheduledTask{Key: store.ProxySubscriptionTaskKey(), CronExpression: "0 * * * *", IntervalSeconds: 3600, Enabled: true, NextRunAt: &due},
	}
	service := &Service{Store: repo, AllowPrivate: true}
	if _, err := service.Refresh(context.Background(), "sub-1", store.Audit{}); err != nil {
		t.Fatal(err)
	}
	if repo.nextRunAt == nil || !repo.nextRunAt.Equal(due) {
		t.Fatalf("manual refresh consumed due slot: got %v want %v", repo.nextRunAt, due)
	}
}

func TestRefreshRejectsEmptySubscription(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("captive portal"))
	}))
	defer server.Close()
	repo := &refreshFakeStore{sub: store.ProxySubscription{ID: "sub-1", Name: "XP", IntervalSeconds: 3600, Enabled: true}, rawURL: server.URL}
	service := &Service{Store: repo, AllowPrivate: true}
	_, err := service.Refresh(context.Background(), "sub-1", store.Audit{})
	if Code(err) != "proxy_subscription_parse_failed" || repo.applied {
		t.Fatalf("empty/parse failure = %q applied=%v", Code(err), repo.applied)
	}
}

func TestRefreshAllStopsWhenLeaseIsLost(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(testVLESS))
	}))
	defer server.Close()
	now := time.Now()
	repo := &refreshFakeStore{
		sub:         store.ProxySubscription{ID: "sub-1", Name: "XP", IntervalSeconds: 300, Enabled: true},
		rawURL:      server.URL,
		renewErr:    errors.New("lease lost"),
		renewFailAt: 2,
		task:        store.ScheduledTask{Key: store.ProxySubscriptionTaskKey(), CronExpression: "*/5 * * * *", IntervalSeconds: 300, Enabled: true, LastStartedAt: &now},
		subs: []store.ProxySubscription{
			{ID: "sub-1", Name: "XP", IntervalSeconds: 300, Enabled: true},
			{ID: "sub-2", Name: "Backup", IntervalSeconds: 300, Enabled: true},
		},
	}
	service := &Service{Store: repo, AllowPrivate: true}
	result, err := service.RefreshAll(context.Background(), store.Audit{})
	if Code(err) != "proxy_subscription_batch_failed" {
		t.Fatalf("batch error = %v", err)
	}
	if repo.appliedCount != 1 || result.Run.Status != "failed" {
		t.Fatalf("lease loss applied=%d status=%q", repo.appliedCount, result.Run.Status)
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
	if _, err := service.refreshAll(context.Background(), "scheduled", store.Audit{}, true, task); err != nil {
		t.Fatal(err)
	}
	if repo.nextRunAt == nil || !repo.nextRunAt.After(time.Now()) || repo.nextRunAt.Minute()%5 != 0 {
		t.Fatalf("scheduled next run = %v", repo.nextRunAt)
	}
}

func TestManualRefreshReturnsRunningWhenLeaseHeld(t *testing.T) {
	repo := &refreshFakeStore{
		sub:       store.ProxySubscription{ID: "sub-1", Name: "XP", IntervalSeconds: 3600, Enabled: true},
		claimHeld: true,
	}
	service := &Service{Store: repo, AllowPrivate: true}
	_, err := service.Refresh(context.Background(), "sub-1", store.Audit{})
	if Code(err) != "proxy_subscription_running" || repo.runStarts != 0 || repo.taskFinishes != 0 {
		t.Fatalf("lease conflict code=%q starts=%d finishes=%d", Code(err), repo.runStarts, repo.taskFinishes)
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
