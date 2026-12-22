package retention

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

type fakeStore struct {
	task                   store.ScheduledTask
	claimOK                bool
	claimErr               error
	dueTasks               []store.ScheduledTask
	dueErr                 error
	startErr               error
	usage                  []int64
	audit                  []int64
	usageErr               error
	auditErr               error
	conversations          []int64
	conversationErr        error
	conversationPruneCalls int
	conversationCutoffs    []time.Time
	advanceCalls           int
	advanceErr             error
	advanceResult          int64
	advanceNow             time.Time
	advanceIdle            time.Duration
	advanceEnd             time.Duration
	renewErr               error
	usageCalls             int
	rollupPruneCalls       int
	auditCalls             int
	renewCalls             int
	rollupRows             int64
	rollupErr              error
	rollupProgress         store.RollupProgress
	progressErr            error
	dirtyHours             []time.Time
	dirtyFloor             []time.Time
	dirtyErr               error
	rollupFrom             []time.Time
	rollupTo               []time.Time
	rollupFailFrom         *time.Time
	resumeCalls            []time.Time
	clearCovered           []time.Time
	started                []string
	runID                  string
	runStatus              string
	runSummary             any
	runErr                 *string
	finishArgs             struct {
		key            string
		success        bool
		lastError      *string
		next           *time.Time
		token          *time.Time
		preserveEdited bool
		audit          store.Audit
	}
	finishCalls int
}

func (f *fakeStore) ClaimDueScheduledTask(context.Context, string, time.Duration) (store.ScheduledTask, bool, error) {
	if f.dueErr != nil {
		return store.ScheduledTask{}, false, f.dueErr
	}
	if len(f.dueTasks) == 0 {
		return store.ScheduledTask{}, false, nil
	}
	task := f.dueTasks[0]
	f.dueTasks = f.dueTasks[1:]
	return task, true, nil
}

func (f *fakeStore) ClaimScheduledTask(context.Context, string, time.Duration) (store.ScheduledTask, bool, error) {
	return f.task, f.claimOK, f.claimErr
}

func (f *fakeStore) ScheduledTask(context.Context, string) (store.ScheduledTask, error) {
	return f.task, nil
}

func (f *fakeStore) StartScheduledTaskRun(_ context.Context, key, trigger string) (store.ScheduledTaskRun, error) {
	if f.startErr != nil {
		return store.ScheduledTaskRun{}, f.startErr
	}
	f.started = append(f.started, trigger)
	return store.ScheduledTaskRun{ID: "run-1", TaskKey: key, Trigger: trigger, Status: "running", StartedAt: time.Now().UTC()}, nil
}

func (f *fakeStore) FinishScheduledTaskRun(_ context.Context, runID, status string, summary any, errMessage *string) error {
	f.runID, f.runStatus, f.runSummary, f.runErr = runID, status, summary, errMessage
	return nil
}

func (f *fakeStore) FinishScheduledTask(_ context.Context, key string, success bool, lastError *string, next *time.Time, token *time.Time, preserveEdited bool, audit store.Audit) error {
	f.finishCalls++
	f.finishArgs.key = key
	f.finishArgs.success = success
	f.finishArgs.lastError = lastError
	f.finishArgs.next = next
	f.finishArgs.token = token
	f.finishArgs.preserveEdited = preserveEdited
	f.finishArgs.audit = audit
	return nil
}

func (f *fakeStore) RenewScheduledTaskLease(context.Context, string, time.Duration, time.Time) error {
	f.renewCalls++
	return f.renewErr
}

func (f *fakeStore) RollupUsage(_ context.Context, from, to time.Time) (int64, error) {
	f.rollupFrom = append(f.rollupFrom, from)
	f.rollupTo = append(f.rollupTo, to)
	if f.rollupFailFrom != nil && from.Equal(*f.rollupFailFrom) {
		return 0, errors.New("rollup chunk failed")
	}
	return f.rollupRows, f.rollupErr
}

func (f *fakeStore) RollupProgress(context.Context) (store.RollupProgress, error) {
	return f.rollupProgress, f.progressErr
}

func (f *fakeStore) SetRollupResume(_ context.Context, at time.Time) error {
	f.resumeCalls = append(f.resumeCalls, at)
	return nil
}

func (f *fakeStore) ClearRollupResume(_ context.Context, covered time.Time) error {
	f.clearCovered = append(f.clearCovered, covered)
	return nil
}

func (f *fakeStore) DirtyRollupHours(context.Context, time.Time, time.Time) ([]time.Time, error) {
	return f.dirtyHours, f.dirtyErr
}

func (f *fakeStore) DeleteDirtyHoursBefore(_ context.Context, floor time.Time) error {
	f.dirtyFloor = append(f.dirtyFloor, floor)
	return nil
}

func (f *fakeStore) PruneUsage(context.Context, time.Time, int) (int64, error) {
	if f.usageErr != nil {
		return 0, f.usageErr
	}
	value := f.next(f.usage, f.usageCalls)
	f.usageCalls++
	return value, nil
}

func (f *fakeStore) PruneUsageRollups(context.Context, time.Time, int) (int64, error) {
	f.rollupPruneCalls++
	return 0, nil
}

func (f *fakeStore) PruneAudit(context.Context, time.Time, int) (int64, error) {
	if f.auditErr != nil {
		return 0, f.auditErr
	}
	value := f.next(f.audit, f.auditCalls)
	f.auditCalls++
	return value, nil
}

func (f *fakeStore) PruneRouteRejections(context.Context, time.Time, int) (int64, error) {
	return 0, nil
}

func (f *fakeStore) PruneConversations(_ context.Context, cutoff time.Time, _ int) (int64, error) {
	f.conversationPruneCalls++
	f.conversationCutoffs = append(f.conversationCutoffs, cutoff)
	if f.conversationErr != nil {
		return 0, f.conversationErr
	}
	value := f.next(f.conversations, f.conversationPruneCalls-1)
	return value, nil
}

func (f *fakeStore) AdvanceConversationStatuses(_ context.Context, now time.Time, idleAfter, endAfter time.Duration) (int64, error) {
	f.advanceCalls++
	f.advanceNow = now
	f.advanceIdle, f.advanceEnd = idleAfter, endAfter
	return f.advanceResult, f.advanceErr
}

func (f *fakeStore) BusinessTimezone(context.Context) (string, bool, error) {
	return "", false, nil
}

func (f *fakeStore) next(values []int64, index int) int64 {
	if index >= len(values) {
		return 0
	}
	return values[index]
}

func scheduledTask() store.ScheduledTask {
	started := time.Now().UTC().Add(-time.Minute)
	next := time.Now().UTC().Add(5 * time.Minute)
	return store.ScheduledTask{
		Key: TaskKey, Kind: TaskKind, IntervalSeconds: 600, CronExpression: DefaultCron,
		Enabled: true, NextRunAt: &next, LastStartedAt: &started,
	}
}

func TestScheduledRunPrunesAndSchedulesNext(t *testing.T) {
	task := scheduledTask()
	fake := &fakeStore{task: task, usage: []int64{1000, 500, 0}, audit: []int64{1000, 0}, conversations: []int64{7, 0}, advanceResult: 3}
	service := &Service{Store: fake}

	run, err := service.runOnce(context.Background(), "scheduled", store.Audit{}, task)
	if err != nil {
		t.Fatal(err)
	}
	if run.Status != "succeeded" || fake.runStatus != "succeeded" || fake.runID != "run-1" {
		t.Fatalf("run = %+v, finished = %q", run, fake.runStatus)
	}
	if fake.usageCalls != 3 || fake.auditCalls != 3 {
		t.Fatalf("prune calls usage=%d audit=%d, want 3 each", fake.usageCalls, fake.auditCalls)
	}
	if fake.rollupPruneCalls != 3 {
		t.Fatalf("rollup prune calls = %d, want 3", fake.rollupPruneCalls)
	}
	// One renewal before the rollup, one per rollup chunk and dirty hour, one
	// before conversation status advancement, then one before each prune batch.
	if want := 2 + len(fake.rollupFrom) + len(fake.dirtyHours) + fake.usageCalls; fake.renewCalls != want {
		t.Fatalf("renew calls = %d, want %d", fake.renewCalls, want)
	}
	var summary map[string]any
	if err := json.Unmarshal(run.Summary, &summary); err != nil {
		t.Fatal(err)
	}
	if summary["usage_events"] != float64(1500) || summary["audit_events"] != float64(1000) || summary["batches"] != float64(3) || summary["conversations"] != float64(7) || summary["conversations_advanced"] != float64(3) {
		t.Fatalf("summary = %v", summary)
	}
	if !fake.finishArgs.success || !fake.finishArgs.preserveEdited {
		t.Fatalf("task finish = success=%v preserve=%v", fake.finishArgs.success, fake.finishArgs.preserveEdited)
	}
	if fake.finishArgs.next == nil || !fake.finishArgs.next.After(time.Now()) || fake.finishArgs.next.Minute()%10 != 0 {
		t.Fatalf("next run = %v, want the next ten-minute cron slot", fake.finishArgs.next)
	}
	audit := fake.finishArgs.audit
	if audit.Actor != "scheduler" || audit.Action != "retention.prune" || audit.TargetType != "scheduled_task" ||
		audit.TargetID == nil || *audit.TargetID != TaskKey {
		t.Fatalf("audit = %+v", audit)
	}
}

func TestManualRunPreservesSchedule(t *testing.T) {
	task := scheduledTask()
	originalNext := *task.NextRunAt
	fake := &fakeStore{task: task, claimOK: true, usage: []int64{0}, audit: []int64{0}}
	service := &Service{Store: fake}

	run, err := service.RunManual(context.Background(), store.Audit{Actor: "admin@example.test"})
	if err != nil {
		t.Fatal(err)
	}
	if run.Status != "succeeded" || len(fake.started) != 1 || fake.started[0] != "manual" {
		t.Fatalf("run = %+v started=%v", run, fake.started)
	}
	if !fake.finishArgs.success || !fake.finishArgs.preserveEdited {
		t.Fatalf("manual finish = success=%v preserve=%v", fake.finishArgs.success, fake.finishArgs.preserveEdited)
	}
	if fake.finishArgs.next == nil || !fake.finishArgs.next.Equal(originalNext) {
		t.Fatalf("manual run moved next_run_at: got %v want %v", fake.finishArgs.next, originalNext)
	}
	if fake.finishArgs.audit.Actor != "admin@example.test" {
		t.Fatalf("manual audit actor = %q", fake.finishArgs.audit.Actor)
	}
}

func TestManualRunBusyReturnsErrRunning(t *testing.T) {
	fake := &fakeStore{task: scheduledTask(), claimOK: false}
	service := &Service{Store: fake}

	if _, err := service.RunManual(context.Background(), store.Audit{Actor: "admin"}); !errors.Is(err, ErrRunning) {
		t.Fatalf("err = %v, want ErrRunning", err)
	}
	if fake.usageCalls != 0 || fake.startErr != nil || len(fake.started) != 0 {
		t.Fatal("busy lease still started a run")
	}
}

func TestPartialFailureRecordsFailedRunAndTask(t *testing.T) {
	task := scheduledTask()
	fake := &fakeStore{task: task, usage: []int64{10}, auditErr: errors.New("audit storage down")}
	service := &Service{Store: fake}

	_, err := service.runOnce(context.Background(), "scheduled", store.Audit{}, task)
	if err == nil || !strings.Contains(err.Error(), "prune audit") {
		t.Fatalf("err = %v", err)
	}
	if fake.runStatus != "failed" || fake.runErr == nil || !strings.Contains(*fake.runErr, "prune audit") {
		t.Fatalf("run status=%q err=%v", fake.runStatus, fake.runErr)
	}
	if fake.finishArgs.success || fake.finishArgs.lastError == nil || !strings.Contains(*fake.finishArgs.lastError, "prune audit") {
		t.Fatalf("task finish success=%v err=%v", fake.finishArgs.success, fake.finishArgs.lastError)
	}
	if fake.finishArgs.preserveEdited {
		t.Fatal("scheduled failure must not preserve an operator edit")
	}
	if fake.finishArgs.next == nil || !fake.finishArgs.next.After(time.Now()) {
		t.Fatalf("failure next run = %v", fake.finishArgs.next)
	}
	summary, ok := fake.runSummary.(map[string]any)
	if !ok || summary["usage_events"] != int64(10) || summary["batches"] != 0 {
		t.Fatalf("failure summary = %v", fake.runSummary)
	}
}

func TestStartRunFailureFinishesTask(t *testing.T) {
	task := scheduledTask()
	fake := &fakeStore{task: task, startErr: errors.New("insert failed")}
	service := &Service{Store: fake}

	_, err := service.runOnce(context.Background(), "scheduled", store.Audit{}, task)
	if err == nil {
		t.Fatal("start failure was ignored")
	}
	if fake.finishCalls != 1 || fake.finishArgs.success || fake.finishArgs.lastError == nil {
		t.Fatalf("task finish = %+v", fake.finishArgs)
	}
	if fake.finishArgs.preserveEdited {
		t.Fatal("scheduled start failure must not preserve an operator edit")
	}
	if fake.finishArgs.next == nil || !fake.finishArgs.next.After(time.Now()) {
		t.Fatalf("failure next run = %v", fake.finishArgs.next)
	}
}

func TestSchedulerRunsDueTask(t *testing.T) {
	task := scheduledTask()
	fake := &fakeStore{task: task, dueTasks: []store.ScheduledTask{task}}
	service := &Service{Store: fake}
	service.runDue(context.Background())
	if len(fake.started) != 1 || fake.started[0] != "scheduled" {
		t.Fatalf("started = %v", fake.started)
	}
	if fake.runStatus != "succeeded" || !fake.finishArgs.success {
		t.Fatalf("run=%q finish=%v", fake.runStatus, fake.finishArgs.success)
	}
}

func TestRollupFailureSkipsPrune(t *testing.T) {
	task := scheduledTask()
	fake := &fakeStore{task: task, rollupErr: errors.New("rollup unavailable")}
	service := &Service{Store: fake, RetentionDays: 30}

	run, err := service.runOnce(context.Background(), "scheduled", store.Audit{}, task)
	if err == nil || !strings.Contains(err.Error(), "rollup usage before prune") {
		t.Fatalf("run error = %v", err)
	}
	if fake.usageCalls != 0 || fake.auditCalls != 0 || fake.rollupPruneCalls != 0 {
		t.Fatalf("prune ran after rollup failure: usage=%d rollups=%d audit=%d",
			fake.usageCalls, fake.rollupPruneCalls, fake.auditCalls)
	}
	if len(fake.clearCovered) != 0 {
		t.Fatalf("covered cursor advanced after a failed rollup: %v", fake.clearCovered)
	}
	if run.Status != "failed" || fake.finishArgs.success {
		t.Fatalf("run=%q finish success=%v", run.Status, fake.finishArgs.success)
	}
}

func TestRollupResumesFromDurableCursor(t *testing.T) {
	now := time.Now().UTC()
	resume := now.Truncate(time.Hour).Add(-5 * time.Hour)
	dirty := now.Truncate(time.Hour).Add(-9 * time.Hour)
	fake := &fakeStore{
		rollupProgress: store.RollupProgress{ResumeFrom: &resume},
		dirtyHours:     []time.Time{dirty},
		rollupRows:     2,
	}
	service := &Service{Store: fake, RetentionDays: 30}

	rows, err := service.RollupBeforePrune(context.Background(), now, nil)
	if err != nil {
		t.Fatal(err)
	}
	if rows != 4 {
		t.Fatalf("rollup rows = %d, want 4", rows)
	}
	if len(fake.rollupFrom) != 2 || !fake.rollupFrom[0].Equal(resume) || !fake.rollupFrom[1].Equal(dirty) {
		t.Fatalf("rollup starts = %v", fake.rollupFrom)
	}
	if len(fake.resumeCalls) != 2 || !fake.resumeCalls[0].Equal(resume) || !fake.resumeCalls[1].Equal(dirty) {
		t.Fatalf("resume marks = %v", fake.resumeCalls)
	}
	if len(fake.clearCovered) != 1 || !fake.clearCovered[0].Equal(now.Truncate(time.Hour)) {
		t.Fatalf("clear covered = %v", fake.clearCovered)
	}
	// The dirty floor must skip the hour holding the prune line: its bucket is
	// complete but its early raw rows are already gone, so rebuilding it would
	// shrink it.
	if want := now.Truncate(time.Hour).AddDate(0, 0, -30).Add(time.Hour); len(fake.dirtyFloor) != 1 || !fake.dirtyFloor[0].Equal(want) {
		t.Fatalf("dirty floor = %v, want %s", fake.dirtyFloor, want)
	}
}

// A first-time backfill spans many chunks. Every chunk must renew the lease
// before it runs, so a slow historical rollup cannot keep streaming data after
// another process has legitimately claimed the task.
func TestRollupRenewsLeaseForEveryBackfillChunk(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Hour)
	fake := &fakeStore{rollupRows: 1}
	service := &Service{Store: fake, RetentionDays: 30}

	var renews int
	rows, err := service.RollupBeforePrune(context.Background(), now, func() error {
		renews++
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(fake.rollupFrom) < 2 {
		t.Fatalf("backfill chunks = %d, want more than one", len(fake.rollupFrom))
	}
	if renews != len(fake.rollupFrom) {
		t.Fatalf("renews = %d, chunks = %d: every chunk must renew first", renews, len(fake.rollupFrom))
	}
	// Chunks must tile the whole backfill with no gap and no overlap: a gap
	// hour would be pruned without ever being aggregated.
	for i := 1; i < len(fake.rollupFrom); i++ {
		if !fake.rollupFrom[i].Equal(fake.rollupTo[i-1]) {
			t.Fatalf("chunk %d starts at %s but the previous ended at %s", i, fake.rollupFrom[i], fake.rollupTo[i-1])
		}
	}
	if !fake.rollupTo[len(fake.rollupTo)-1].Equal(now) {
		t.Fatalf("last chunk ends at %s, want %s", fake.rollupTo[len(fake.rollupTo)-1], now)
	}
	if rows != int64(len(fake.rollupFrom)) {
		t.Fatalf("rows = %d, chunks = %d", rows, len(fake.rollupFrom))
	}
}

// A lost lease stops the rollup instead of continuing under another owner.
func TestRollupStopsWhenLeaseRenewalFails(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Hour)
	fake := &fakeStore{rollupRows: 1}
	service := &Service{Store: fake, RetentionDays: 30}

	_, err := service.RollupBeforePrune(context.Background(), now, func() error {
		return errors.New("lease lost")
	})
	if err == nil || !strings.Contains(err.Error(), "renew lease") {
		t.Fatalf("rollup error = %v", err)
	}
	if len(fake.rollupFrom) != 0 {
		t.Fatalf("aggregated %d chunks after a lost lease", len(fake.rollupFrom))
	}
	if len(fake.clearCovered) != 0 {
		t.Fatalf("covered cursor advanced after a lost lease: %v", fake.clearCovered)
	}
	// The cursor is written only after the lease is renewed: a stale owner that
	// regressed the global resume point would make the next run rebuild hours
	// from raw rows the prune already deleted.
	if len(fake.resumeCalls) != 0 {
		t.Fatalf("resume cursor written after a lost lease: %v", fake.resumeCalls)
	}
}

// A failed chunk must leave the durable cursor on the failed hour: the next run
// resumes there instead of skipping the unaggregated hours and pruning them.
func TestRollupFailureKeepsCursorOnFailedHour(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Hour)
	fake := &fakeStore{rollupRows: 1}
	service := &Service{Store: fake, RetentionDays: 30}

	// Fail the second chunk of the first backfill.
	first := now.AddDate(0, 0, -30)
	failed := first.Add(24 * time.Hour)
	fake.rollupFailFrom = &failed

	if _, err := service.RollupBeforePrune(context.Background(), now, nil); err == nil {
		t.Fatal("expected the second chunk to fail")
	}
	if len(fake.resumeCalls) != 2 || !fake.resumeCalls[1].Equal(failed) {
		t.Fatalf("resume marks = %v, want the failed hour %s last", fake.resumeCalls, failed)
	}
	if len(fake.clearCovered) != 0 {
		t.Fatalf("covered cursor advanced after a failed chunk: %v", fake.clearCovered)
	}
}

// The daily steady state: the last successful run covered everything up to its
// own `to`, so the next run starts from that watermark rather than the trailing
// refresh window. Dropping the branch would leave ~22 hours unaggregated while
// ClearRollupResume still advances the watermark past them, and the same run
// then prunes their raw rows.
func TestRollupResumesFromCoveredWatermark(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Hour)
	covered := now.Add(-24 * time.Hour)
	fake := &fakeStore{
		rollupProgress: store.RollupProgress{CoveredThrough: &covered},
		rollupRows:     1,
	}
	service := &Service{Store: fake, RetentionDays: 30}

	rows, err := service.RollupBeforePrune(context.Background(), now, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(fake.rollupFrom) == 0 || !fake.rollupFrom[0].Equal(covered) {
		t.Fatalf("first chunk starts at %v, want the covered watermark %s", fake.rollupFrom, covered)
	}
	if last := fake.rollupTo[len(fake.rollupTo)-1]; !last.Equal(now) {
		t.Fatalf("last chunk ends at %s, want %s", last, now)
	}
	if len(fake.clearCovered) != 1 || !fake.clearCovered[0].Equal(now) {
		t.Fatalf("clear covered = %v, want only %s", fake.clearCovered, now)
	}
	if rows != int64(len(fake.rollupFrom)) {
		t.Fatalf("rows = %d, chunks = %d", rows, len(fake.rollupFrom))
	}
}

// A pass that commits some chunks and then fails must still skip every prune:
// the hours after the failure are unaggregated, and pruning them would destroy
// the only copy of their events.
func TestRollupFailureAfterCommittedChunkSkipsPrune(t *testing.T) {
	task := scheduledTask()
	fake := &fakeStore{task: task, rollupRows: 1}
	service := &Service{Store: fake, RetentionDays: 30}

	// Fail the second chunk of the first backfill, so the first one commits.
	first := time.Now().UTC().AddDate(0, 0, -30).Truncate(time.Hour)
	failed := first.Add(24 * time.Hour)
	fake.rollupFailFrom = &failed

	run, err := service.runOnce(context.Background(), "scheduled", store.Audit{}, task)
	if err == nil || !strings.Contains(err.Error(), "rollup usage before prune") {
		t.Fatalf("run error = %v", err)
	}
	if fake.usageCalls != 0 || fake.auditCalls != 0 || fake.rollupPruneCalls != 0 {
		t.Fatalf("prune ran after a partial rollup failure: usage=%d rollups=%d audit=%d",
			fake.usageCalls, fake.rollupPruneCalls, fake.auditCalls)
	}
	if len(fake.clearCovered) != 0 {
		t.Fatalf("covered cursor advanced after a partial rollup failure: %v", fake.clearCovered)
	}
	if run.Status != "failed" || fake.finishArgs.success {
		t.Fatalf("run=%q finish success=%v", run.Status, fake.finishArgs.success)
	}
}

// Every chunk and every late hour renews the lease first. A dirty hour can carry
// a large batch of late events, so a lease lost mid-pass must stop it before
// that hour rather than after the remaining ones.
func TestRollupRenewsLeaseBeforeEveryDirtyHour(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Hour)
	cutoff := now.AddDate(0, 0, -30)
	dirty := []time.Time{cutoff.Add(2 * time.Hour), cutoff.Add(5 * time.Hour)}
	fake := &fakeStore{rollupRows: 1, dirtyHours: dirty}
	service := &Service{Store: fake, RetentionDays: 30}

	var renews int
	rows, err := service.RollupBeforePrune(context.Background(), now, func() error {
		renews++
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	chunks := len(fake.rollupFrom) - len(dirty)
	if chunks < 1 {
		t.Fatalf("rollup calls = %d, dirty hours = %d", len(fake.rollupFrom), len(dirty))
	}
	if renews != chunks+len(dirty) {
		t.Fatalf("renews = %d, want %d (chunks %d + dirty hours %d)",
			renews, chunks+len(dirty), chunks, len(dirty))
	}
	if rows != int64(len(fake.rollupFrom)) {
		t.Fatalf("rows = %d, calls = %d", rows, len(fake.rollupFrom))
	}
}

// A cursor left behind the retention cutoff must still be honoured: clamping it
// forward would leave those hours unaggregated and the same run would prune
// their raw events, which no rollup could ever recover.
func TestRollupKeepsCursorBehindCutoff(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Hour)
	cutoff := now.AddDate(0, 0, -30)
	resume := cutoff.Add(-72 * time.Hour)
	fake := &fakeStore{
		rollupProgress: store.RollupProgress{ResumeFrom: &resume},
		rollupRows:     1,
	}
	service := &Service{Store: fake, RetentionDays: 30}

	if _, err := service.RollupBeforePrune(context.Background(), now, nil); err != nil {
		t.Fatal(err)
	}
	if len(fake.rollupFrom) == 0 || !fake.rollupFrom[0].Equal(resume) {
		t.Fatalf("first rollup start = %v, want the durable cursor %s", fake.rollupFrom, resume)
	}
}

func TestScheduledRunAdvancesStatusesWhenRollupFails(t *testing.T) {
	task := scheduledTask()
	fake := &fakeStore{task: task, rollupErr: errors.New("rollup failed")}
	service := &Service{Store: fake, RetentionDays: 30}

	run, err := service.runOnce(context.Background(), "scheduled", store.Audit{}, task)
	if err == nil || !strings.Contains(err.Error(), "rollup usage before prune") {
		t.Fatalf("run error = %v", err)
	}
	if fake.advanceCalls != 1 {
		t.Fatalf("status advance calls = %d, want 1", fake.advanceCalls)
	}
	if fake.conversationPruneCalls != 0 {
		t.Fatalf("conversation prune calls = %d, want 0 after rollup failure", fake.conversationPruneCalls)
	}
	if run.Status != "failed" {
		t.Fatalf("run status = %q", run.Status)
	}
}

func TestScheduledRunSkipsStatusAdvanceWhenLeaseLost(t *testing.T) {
	task := scheduledTask()
	fake := &fakeStore{task: task, renewErr: errors.New("lease lost")}
	service := &Service{Store: fake, RetentionDays: 30}

	run, err := service.runOnce(context.Background(), "scheduled", store.Audit{}, task)
	if err == nil || !strings.Contains(err.Error(), "renew lease before conversation statuses") {
		t.Fatalf("run error = %v", err)
	}
	if fake.advanceCalls != 0 {
		t.Fatalf("status advance calls = %d, want 0 after lease loss", fake.advanceCalls)
	}
	if fake.conversationPruneCalls != 0 {
		t.Fatalf("conversation prune calls = %d, want 0 after lease loss", fake.conversationPruneCalls)
	}
	if run.Status != "failed" {
		t.Fatalf("run status = %q", run.Status)
	}
}

func TestScheduledRunJoinsStatusErrorAndStillPrunes(t *testing.T) {
	task := scheduledTask()
	fake := &fakeStore{
		task: task, usage: []int64{10, 0}, advanceErr: errors.New("status failed"),
		conversations: []int64{2, 0},
	}
	service := &Service{Store: fake, RetentionDays: 30, ConversationRetentionDays: 30}

	run, err := service.runOnce(context.Background(), "scheduled", store.Audit{}, task)
	if err == nil || !strings.Contains(err.Error(), "advance conversation statuses") {
		t.Fatalf("run error = %v", err)
	}
	if fake.usageCalls == 0 || fake.conversationPruneCalls == 0 {
		t.Fatalf("prune skipped after status failure: usage=%d conversations=%d", fake.usageCalls, fake.conversationPruneCalls)
	}
	if run.Status != "failed" {
		t.Fatalf("run status = %q", run.Status)
	}
}

func TestScheduledRunPassesConversationThresholds(t *testing.T) {
	task := scheduledTask()
	fake := &fakeStore{task: task, usage: []int64{0}, conversations: []int64{1, 0}}
	service := &Service{
		Store: fake, RetentionDays: 30, ConversationRetentionDays: 14,
		ConversationIdleAfterMinutes: 7, ConversationEndAfterMinutes: 45,
	}

	if _, err := service.runOnce(context.Background(), "scheduled", store.Audit{}, task); err != nil {
		t.Fatal(err)
	}
	if fake.advanceCalls != 1 || fake.advanceIdle != 7*time.Minute || fake.advanceEnd != 45*time.Minute {
		t.Fatalf("advance calls=%d idle=%s end=%s", fake.advanceCalls, fake.advanceIdle, fake.advanceEnd)
	}
	if fake.conversationPruneCalls == 0 {
		t.Fatal("conversation prune was not called")
	}
	if len(fake.conversationCutoffs) == 0 {
		t.Fatalf("conversation cutoffs = %v", fake.conversationCutoffs)
	}
	for _, cutoff := range fake.conversationCutoffs {
		if age := time.Since(cutoff); age < 14*24*time.Hour-time.Minute || age > 14*24*time.Hour+time.Minute {
			t.Fatalf("conversation cutoff age = %s, want about 14 days", age)
		}
	}
}

func TestScheduledRunReportsConversationPruneError(t *testing.T) {
	task := scheduledTask()
	fake := &fakeStore{task: task, conversationErr: errors.New("conversation prune failed")}
	service := &Service{Store: fake, RetentionDays: 30, ConversationRetentionDays: 30}
	run, err := service.runOnce(context.Background(), "scheduled", store.Audit{}, task)
	if err == nil || !strings.Contains(err.Error(), "prune conversations") {
		t.Fatalf("run error = %v", err)
	}
	if fake.conversationPruneCalls != 1 {
		t.Fatalf("conversation prune calls = %d, want 1", fake.conversationPruneCalls)
	}
	if run.Status != "failed" {
		t.Fatalf("run status = %q", run.Status)
	}
}

func TestScheduledRunJoinsRollupAndStatusErrors(t *testing.T) {
	task := scheduledTask()
	fake := &fakeStore{
		task: task, rollupErr: errors.New("rollup failed"), advanceErr: errors.New("status failed"),
	}
	service := &Service{Store: fake, RetentionDays: 30, ConversationRetentionDays: 30}
	run, err := service.runOnce(context.Background(), "scheduled", store.Audit{}, task)
	if err == nil || !strings.Contains(err.Error(), "rollup usage before prune") || !strings.Contains(err.Error(), "advance conversation statuses") {
		t.Fatalf("run error = %v", err)
	}
	if fake.conversationPruneCalls != 0 {
		t.Fatalf("conversation prune calls = %d, want 0", fake.conversationPruneCalls)
	}
	if run.Status != "failed" {
		t.Fatalf("run status = %q", run.Status)
	}
}

func TestScheduledRunUsesConversationDefaults(t *testing.T) {
	task := scheduledTask()
	fake := &fakeStore{task: task}
	service := &Service{Store: fake, RetentionDays: 30}
	if _, err := service.runOnce(context.Background(), "scheduled", store.Audit{}, task); err != nil {
		t.Fatal(err)
	}
	if fake.advanceIdle != 5*time.Minute || fake.advanceEnd != 30*time.Minute {
		t.Fatalf("default thresholds idle=%s end=%s", fake.advanceIdle, fake.advanceEnd)
	}
	if len(fake.conversationCutoffs) != 1 {
		t.Fatalf("conversation cutoffs = %v", fake.conversationCutoffs)
	}
	if age := time.Since(fake.conversationCutoffs[0]); age < 30*24*time.Hour-time.Minute || age > 30*24*time.Hour+time.Minute {
		t.Fatalf("default conversation cutoff age = %s, want about 30 days", age)
	}
}

func TestRunSchedulerAdvancesConversationStatusesBetweenPruneSlots(t *testing.T) {
	fake := &fakeStore{advanceResult: 1}
	service := &Service{Store: fake}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		service.RunScheduler(ctx, 10*time.Millisecond)
		close(done)
	}()
	time.Sleep(60 * time.Millisecond)
	cancel()
	<-done
	if fake.advanceCalls < 2 {
		t.Fatalf("status advances = %d, want the initial call plus at least one tick", fake.advanceCalls)
	}
}
