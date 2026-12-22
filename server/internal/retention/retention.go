// Package retention runs the built-in retention pruning task. Pruning deletes
// bounded batches of gateway usage and audit events; the durable scheduled
// task owns the cadence, lease and run history.
package retention

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/businesstime"
	"github.com/IvanLi-CN/token-ne/server/internal/schedule"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

const (
	// TaskKey is the single global retention task.
	TaskKey = "retention.prune"
	// TaskKind is the scheduler kind claimed by this service.
	TaskKind = "retention.prune"
	// DefaultCron is the seeded cadence: every ten minutes.
	DefaultCron = "*/10 * * * *"
	// Lease bounds one pruning run before another process may retry.
	Lease = 10 * time.Minute
	// Batch bounds one PruneUsage or PruneAudit call.
	Batch = 1000
	// MaxBatches bounds one run so a backlog cannot hold the lease forever.
	MaxBatches = 10
)

// ErrRunning is returned when another run still holds the retention lease.
var ErrRunning = errors.New("retention prune is already running")

// Store is the persistence surface the retention service needs.
type Store interface {
	ClaimDueScheduledTask(context.Context, string, time.Duration) (store.ScheduledTask, bool, error)
	ClaimScheduledTask(context.Context, string, time.Duration) (store.ScheduledTask, bool, error)
	ScheduledTask(context.Context, string) (store.ScheduledTask, error)
	StartScheduledTaskRun(context.Context, string, string) (store.ScheduledTaskRun, error)
	FinishScheduledTaskRun(context.Context, string, string, any, *string) error
	FinishScheduledTask(context.Context, string, bool, *string, *time.Time, *time.Time, bool, store.Audit) error
	RenewScheduledTaskLease(context.Context, string, time.Duration, time.Time) error
	RollupUsage(context.Context, time.Time, time.Time) (int64, error)
	RollupProgress(context.Context) (store.RollupProgress, error)
	DeleteDirtyHoursBefore(context.Context, time.Time) error
	SetRollupResume(context.Context, time.Time) error
	ClearRollupResume(context.Context, time.Time) error
	DirtyRollupHours(context.Context, time.Time, time.Time) ([]time.Time, error)
	PruneUsage(context.Context, time.Time, int) (int64, error)
	PruneUsageRollups(context.Context, time.Time, int) (int64, error)
	PruneAudit(context.Context, time.Time, int) (int64, error)
	PruneRouteRejections(context.Context, time.Time, int) (int64, error)
	PruneConversations(context.Context, time.Time, int) (int64, error)
	AdvanceConversationStatuses(context.Context, time.Time, time.Duration, time.Duration) (int64, error)
	BusinessTimezone(context.Context) (string, bool, error)
}

// Service owns the retention task lifecycle.
type Service struct {
	Store       Store
	Timezone    string
	TimezoneSet bool
	// RetentionDays mirrors USAGE_RETENTION_DAYS. A fresh deployment first
	// rolls up the retained window before the first prune.
	RetentionDays int
	// ConversationRetentionDays bounds durable conversations and staged OMP
	// reports; zero falls back to the 30-day default.
	ConversationRetentionDays int
	// ConversationIdleAfterMinutes and ConversationEndAfterMinutes drive the
	// status machine; zero values fall back to 5 and 30 minutes.
	ConversationIdleAfterMinutes int
	ConversationEndAfterMinutes  int
}

// RunScheduler claims due retention tasks and prunes until ctx ends.
func (s *Service) RunScheduler(ctx context.Context, tick time.Duration) {
	if tick <= 0 {
		tick = 30 * time.Second
	}
	statusTick := time.Minute
	if tick < statusTick {
		statusTick = tick
	}
	timer := time.NewTicker(tick)
	defer timer.Stop()
	statusTimer := time.NewTicker(statusTick)
	defer statusTimer.Stop()
	// Status thresholds are minute-scale; advance them independently of the
	// ten-minute prune task so active/idle/ended do not lag by a prune slot.
	s.advanceConversationStatuses(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-statusTimer.C:
			s.advanceConversationStatuses(ctx)
		case <-timer.C:
			s.runDue(ctx)
		}
	}
}

func (s *Service) conversationThresholds() (time.Duration, time.Duration) {
	idleAfter := time.Duration(s.ConversationIdleAfterMinutes) * time.Minute
	if idleAfter <= 0 {
		idleAfter = 5 * time.Minute
	}
	endAfter := time.Duration(s.ConversationEndAfterMinutes) * time.Minute
	if endAfter <= 0 {
		endAfter = 30 * time.Minute
	}
	if endAfter <= idleAfter {
		endAfter = idleAfter + 25*time.Minute
	}
	return idleAfter, endAfter
}

func (s *Service) advanceConversationStatuses(ctx context.Context) {
	idleAfter, endAfter := s.conversationThresholds()
	if _, err := s.Store.AdvanceConversationStatuses(ctx, time.Now().UTC(), idleAfter, endAfter); err != nil {
		slog.Warn("scheduled conversation status advance failed", "error", err)
	}
}

func (s *Service) runDue(ctx context.Context) {
	for {
		task, ok, err := s.Store.ClaimDueScheduledTask(ctx, TaskKind, Lease)
		if err != nil {
			slog.Warn("scheduled retention prune could not claim its task", "error", err)
			return
		}
		if !ok {
			return
		}
		audit := store.Audit{Actor: "scheduler"}
		if _, err := s.runOnce(ctx, "scheduled", audit, task); err != nil {
			slog.Warn("scheduled retention prune failed", "error", err)
		}
	}
}

// RunManual runs the exact retention task once. A concurrent scheduled or
// manual run returns ErrRunning.
func (s *Service) RunManual(ctx context.Context, audit store.Audit) (store.ScheduledTaskRun, error) {
	task, ok, err := s.Store.ClaimScheduledTask(ctx, TaskKey, Lease)
	if err != nil {
		return store.ScheduledTaskRun{}, err
	}
	if !ok {
		return store.ScheduledTaskRun{}, ErrRunning
	}
	return s.runOnce(ctx, "manual", audit, task)
}

func (s *Service) runOnce(ctx context.Context, trigger string, audit store.Audit, task store.ScheduledTask) (store.ScheduledTaskRun, error) {
	audit.ID = ""
	audit.Action = "retention.prune"
	audit.TargetType = "scheduled_task"
	targetID := TaskKey
	audit.TargetID = &targetID
	audit.Payload, _ = json.Marshal(map[string]string{"trigger": trigger})
	if trigger == "scheduled" {
		audit.Actor = "scheduler"
	}

	run, err := s.Store.StartScheduledTaskRun(ctx, TaskKey, trigger)
	if err != nil {
		next := nextRun(task, trigger, false, time.Now(), s.zone(ctx))
		message := "scheduled task run could not be started"
		_ = s.finishTask(ctx, TaskKey, false, &message, next, task.LastStartedAt, trigger != "scheduled", audit)
		return store.ScheduledTaskRun{}, err
	}

	now := time.Now().UTC()
	var rollupRows int64
	var rollupErr error
	if task.LastStartedAt != nil {
		if err := s.renewLease(ctx, TaskKey, Lease, *task.LastStartedAt); err != nil {
			rollupErr = fmt.Errorf("lease was lost before rollup: %w", err)
		} else {
			rollupRows, rollupErr = s.RollupBeforePrune(ctx, now, func() error {
				return s.renewLease(ctx, TaskKey, Lease, *task.LastStartedAt)
			})
		}
	} else {
		rollupRows, rollupErr = s.RollupBeforePrune(ctx, now, nil)
	}
	var usageEvents, rollupEvents, auditEvents, rejections, conversations int64
	var conversationsAdvanced int64
	batches := 0
	var firstErr error
	var statusErr error
	if rollupErr != nil {
		firstErr = fmt.Errorf("rollup usage before prune: %w", rollupErr)
	}
	idleAfter, endAfter := s.conversationThresholds()
	if task.LastStartedAt != nil {
		if err := s.renewLease(ctx, TaskKey, Lease, *task.LastStartedAt); err != nil {
			statusErr = fmt.Errorf("renew lease before conversation statuses: %w", err)
		}
	}
	if statusErr == nil {
		if advanced, err := s.Store.AdvanceConversationStatuses(ctx, now, idleAfter, endAfter); err != nil {
			statusErr = fmt.Errorf("advance conversation statuses: %w", err)
		} else {
			conversationsAdvanced = advanced
		}
	}
	for batches < MaxBatches && firstErr == nil {
		if err := ctx.Err(); err != nil {
			firstErr = fmt.Errorf("retention prune was interrupted: %w", err)
			break
		}
		if task.LastStartedAt != nil {
			if err := s.renewLease(ctx, TaskKey, Lease, *task.LastStartedAt); err != nil {
				firstErr = fmt.Errorf("retention prune lease was lost: %w", err)
				break
			}
		}
		usage, err := s.Store.PruneUsage(ctx, now, Batch)
		if err != nil {
			firstErr = fmt.Errorf("prune usage: %w", err)
			break
		}
		usageEvents += usage
		rollupCount, err := s.Store.PruneUsageRollups(ctx, now, Batch)
		if err != nil {
			firstErr = fmt.Errorf("prune usage rollups: %w", err)
			break
		}
		rollupEvents += rollupCount
		auditCount, err := s.Store.PruneAudit(ctx, now, Batch)
		if err != nil {
			firstErr = fmt.Errorf("prune audit: %w", err)
			break
		}
		auditEvents += auditCount
		rejectionCount, err := s.Store.PruneRouteRejections(ctx, now, Batch)
		if err != nil {
			firstErr = fmt.Errorf("prune route rejections: %w", err)
			break
		}
		rejections += rejectionCount
		conversationDays := s.ConversationRetentionDays
		if conversationDays <= 0 {
			conversationDays = 30
		}
		conversationCount, err := s.Store.PruneConversations(ctx, now.AddDate(0, 0, -conversationDays), Batch)
		if err != nil {
			firstErr = fmt.Errorf("prune conversations: %w", err)
			break
		}
		conversations += conversationCount
		batches++
		if usage == 0 && rollupCount == 0 && auditCount == 0 && rejectionCount == 0 && conversationCount == 0 {
			break
		}
	}
	if statusErr != nil {
		if firstErr == nil {
			firstErr = statusErr
		} else {
			firstErr = errors.Join(firstErr, statusErr)
		}
	}

	success := firstErr == nil
	next := nextRun(task, trigger, success, time.Now(), s.zone(ctx))
	summary := map[string]any{
		"usage_events":           usageEvents,
		"usage_rollups":          rollupEvents,
		"audit_events":           auditEvents,
		"route_rejections":       rejections,
		"conversations":          conversations,
		"conversations_advanced": conversationsAdvanced,
		"rollup_rows":            rollupRows,
		"batches":                batches,
	}
	var lastError *string
	if firstErr != nil {
		message := firstErr.Error()
		lastError = &message
	}
	status := map[bool]string{true: "succeeded", false: "failed"}[success]
	_ = s.finishRun(ctx, run.ID, status, summary, lastError)
	_ = s.finishTask(ctx, TaskKey, success, lastError, next, task.LastStartedAt, success || trigger != "scheduled", audit)
	run.Status = status
	run.Summary, _ = json.Marshal(summary)
	run.Error = lastError
	return run, firstErr
}

const rollupChunk = 24 * time.Hour

// rollupBeforePrune aggregates complete gateway hours before any raw event is
// deleted. The first run on an existing deployment backfills the whole
// retained window; later runs refresh the last two hours and any dirty hours.
// renew, when set, is called before each chunk so a long first-time backfill
// cannot outlive the retention lease it runs under.
func (s *Service) RollupBeforePrune(ctx context.Context, now time.Time, renew func() error) (int64, error) {
	to := now.UTC().Truncate(time.Hour)
	days := s.RetentionDays
	if days <= 0 {
		days = 30
	}
	cutoff := now.UTC().AddDate(0, 0, -days).Truncate(time.Hour)
	progress, err := s.Store.RollupProgress(ctx)
	if err != nil {
		return 0, fmt.Errorf("read rollup progress: %w", err)
	}
	from := to.Add(-2 * time.Hour)
	switch {
	case progress.ResumeFrom != nil:
		// A durable cursor is never moved forward: the cutoff keeps advancing
		// while the cursor waits, and clamping it to the newer cutoff would skip
		// the unaggregated hours in between and then prune their raw rows.
		if at := progress.ResumeFrom.UTC(); at.Before(from) {
			from = at
		}
	case progress.CoveredThrough == nil:
		from = cutoff
	case progress.CoveredThrough.Before(from):
		// The covered watermark, not the moving cutoff, bounds how far back a
		// refresh has to walk; hours already covered stay covered.
		from = progress.CoveredThrough.UTC()
	}
	var rows int64
	for start := from; start.Before(to); {
		end := start.Add(rollupChunk)
		if end.After(to) {
			end = to
		}
		if renew != nil {
			if err := renew(); err != nil {
				return rows, fmt.Errorf("renew lease before %s: %w", start, err)
			}
		}
		if err := s.Store.SetRollupResume(ctx, start); err != nil {
			return rows, fmt.Errorf("mark rollup resume %s: %w", start, err)
		}
		n, err := s.Store.RollupUsage(ctx, start, end)
		if err != nil {
			return rows, fmt.Errorf("aggregate %s..%s: %w", start, end, err)
		}
		rows += n
		start = end
	}
	// The hour starting at cutoff straddles the minute-accurate prune line, so
	// re-aggregating it would replace a complete bucket with the surviving part
	// of one. Dirty refreshes start at the first whole retained hour.
	dirtyFrom := cutoff.Add(time.Hour)
	dirty, err := s.Store.DirtyRollupHours(ctx, dirtyFrom, to)
	if err != nil {
		return rows, fmt.Errorf("list dirty rollup hours: %w", err)
	}
	for _, hour := range dirty {
		if renew != nil {
			if err := renew(); err != nil {
				return rows, fmt.Errorf("renew lease before dirty %s: %w", hour, err)
			}
		}
		if err := s.Store.SetRollupResume(ctx, hour); err != nil {
			return rows, fmt.Errorf("mark dirty rollup %s: %w", hour, err)
		}
		n, err := s.Store.RollupUsage(ctx, hour, hour.Add(time.Hour))
		if err != nil {
			return rows, fmt.Errorf("aggregate dirty %s: %w", hour, err)
		}
		rows += n
	}
	// Marks below the rebuild floor can never be listed by a later pass, so
	// they are dropped here rather than accumulating.
	if err := s.Store.DeleteDirtyHoursBefore(ctx, dirtyFrom); err != nil {
		return rows, fmt.Errorf("drop stale dirty hours: %w", err)
	}
	if err := s.Store.ClearRollupResume(ctx, to); err != nil {
		return rows, fmt.Errorf("clear rollup resume: %w", err)
	}
	return rows, nil
}

func (s *Service) finishRun(ctx context.Context, runID, status string, summary any, errMessage *string) error {
	writeCtx, cancel := bookkeepingContext(ctx)
	defer cancel()
	return s.Store.FinishScheduledTaskRun(writeCtx, runID, status, summary, errMessage)
}

func (s *Service) finishTask(ctx context.Context, key string, success bool, lastError *string, next *time.Time, token *time.Time, preserveEdited bool, audit store.Audit) error {
	writeCtx, cancel := bookkeepingContext(ctx)
	defer cancel()
	return s.Store.FinishScheduledTask(writeCtx, key, success, lastError, next, token, preserveEdited, audit)
}

func (s *Service) renewLease(ctx context.Context, key string, lease time.Duration, token time.Time) error {
	writeCtx, cancel := bookkeepingContext(ctx)
	defer cancel()
	return s.Store.RenewScheduledTaskLease(writeCtx, key, lease, token)
}

// bookkeepingContext keeps the run and task records alive after a request
// deadline so a timed-out manual run does not leave the lease stuck.
func bookkeepingContext(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
}

func (s *Service) zone(ctx context.Context) *time.Location {
	projection, err := businesstime.Resolve(ctx, s.Store, s.Timezone, s.TimezoneSet)
	if err != nil {
		return time.UTC
	}
	return projection.Location
}

func nextRun(task store.ScheduledTask, trigger string, success bool, now time.Time, loc *time.Location) *time.Time {
	if !task.Enabled {
		return nil
	}
	if trigger != "scheduled" {
		return task.NextRunAt
	}
	if !success {
		value := now.Add(backoff(task.ConsecutiveFailures, time.Duration(task.IntervalSeconds)*time.Second))
		return &value
	}
	if value, err := schedule.Next(task.CronExpression, now, loc); err == nil && !value.IsZero() {
		return &value
	}
	value := now.Add(time.Duration(task.IntervalSeconds) * time.Second)
	return &value
}

func backoff(failures int, interval time.Duration) time.Duration {
	delay := 30 * time.Second
	switch {
	case failures >= 2:
		delay = 10 * time.Minute
	case failures >= 1:
		delay = 2 * time.Minute
	}
	if interval > 0 && delay > interval {
		return interval
	}
	return delay
}
