package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/proxysub"
	"github.com/IvanLi-CN/token-ne/server/internal/retention"
	"github.com/IvanLi-CN/token-ne/server/internal/schedule"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

type scheduledTaskRepository interface {
	ScheduledTasks(context.Context) ([]store.ScheduledTask, error)
	ScheduledTask(context.Context, string) (store.ScheduledTask, error)
	ScheduledTaskRuns(context.Context, string, int) ([]store.ScheduledTaskRun, error)
}

type scheduledTaskScheduleRepository interface {
	ScheduledTask(context.Context, string) (store.ScheduledTask, error)
	UpdateScheduledTaskSchedule(context.Context, string, string, string, store.Audit) (store.ScheduledTask, error)
}

type scheduledTaskRunsRepository interface {
	ScheduledTaskRunsAll(context.Context, int) ([]store.ScheduledTaskRun, error)
}

func (a *API) listScheduledTasks(w http.ResponseWriter, r *http.Request) {
	repo, ok := a.repo.(scheduledTaskRepository)
	if !ok {
		fail(w, r, 503, "storage_unavailable", "scheduled tasks are unavailable", nil)
		return
	}
	tasks, err := repo.ScheduledTasks(r.Context())
	if err != nil {
		a.egressError(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"data": tasks})
}

func (a *API) scheduledTaskRuns(w http.ResponseWriter, r *http.Request) {
	repo, ok := a.repo.(scheduledTaskRepository)
	if !ok {
		fail(w, r, 503, "storage_unavailable", "scheduled tasks are unavailable", nil)
		return
	}
	key := r.PathValue("task_key")
	limit := 20
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed > 0 {
			if parsed > 100 {
				parsed = 100
			}
			limit = parsed
		}
	}
	runs, err := repo.ScheduledTaskRuns(r.Context(), key, limit)
	if err != nil {
		a.egressError(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"data": runs})
}

func (a *API) listScheduledTaskRuns(w http.ResponseWriter, r *http.Request) {
	repo, ok := a.repo.(scheduledTaskRunsRepository)
	if !ok {
		fail(w, r, 503, "storage_unavailable", "scheduled tasks are unavailable", nil)
		return
	}
	limit := 100
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed > 0 {
			if parsed > 500 {
				parsed = 500
			}
			limit = parsed
		}
	}
	runs, err := repo.ScheduledTaskRunsAll(r.Context(), limit)
	if err != nil {
		a.egressError(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"data": runs})
}

type scheduledTaskScheduleInput struct {
	CronExpression string `json:"cron_expression"`
}

func (a *API) updateScheduledTaskSchedule(w http.ResponseWriter, r *http.Request) {
	repo, ok := a.repo.(scheduledTaskScheduleRepository)
	if !ok {
		fail(w, r, 503, "storage_unavailable", "scheduled tasks are unavailable", nil)
		return
	}
	var in scheduledTaskScheduleInput
	if !decode(w, r, &in, "cron_expression") {
		return
	}
	cron := strings.TrimSpace(in.CronExpression)
	projection, err := a.businessZone(r.Context())
	if err != nil {
		businessZoneFailure(w, r, err)
		return
	}
	if err := schedule.Validate(cron, projection.Location); err != nil {
		fail(w, r, 422, "validation_failed", "invalid scheduled task", detail("cron_expression", "must be a valid five-field cron expression"))
		return
	}
	key := r.PathValue("task_key")
	if _, err := repo.ScheduledTask(r.Context(), key); err != nil {
		a.egressError(w, r, err)
		return
	}
	task, err := repo.UpdateScheduledTaskSchedule(r.Context(), key, cron, a.cfg.Timezone, auditFor(r, "scheduled_task.schedule", "scheduled_task", key))
	if err != nil {
		a.egressError(w, r, err)
		return
	}
	writeJSON(w, 200, task)
}

// runScheduledTask triggers a supported built-in task. The task row owns the
// lease; the service takes that same lease so a scheduled and a manual run
// cannot overlap.
func (a *API) runScheduledTask(w http.ResponseWriter, r *http.Request) {
	repo, ok := a.repo.(scheduledTaskRepository)
	if !ok {
		fail(w, r, 503, "storage_unavailable", "scheduled tasks are unavailable", nil)
		return
	}
	key := r.PathValue("task_key")
	task, err := repo.ScheduledTask(r.Context(), key)
	if err != nil {
		a.egressError(w, r, err)
		return
	}
	switch task.Kind {
	case proxysub.TaskKind:
		a.runProxySubscriptionTask(w, r, repo, key)
	case retention.TaskKind:
		a.runRetentionTask(w, r, repo, key)
	default:
		fail(w, r, 422, "unsupported_task_kind", "this task kind cannot be triggered manually", nil)
	}
}

func (a *API) runProxySubscriptionTask(w http.ResponseWriter, r *http.Request, repo scheduledTaskRepository, key string) {
	service, ok := a.subscriptionService()
	if !ok {
		fail(w, r, 503, "storage_unavailable", "proxy subscriptions are unavailable", nil)
		return
	}
	ctx, cancel := manualRefreshContextWithTimeout(w, r, manualBatchTimeout)
	defer cancel()
	result, err := service.RefreshAll(ctx, auditFor(r, "proxy_subscription.refresh", "scheduled_task", key))
	if err != nil && result.Run.ID == "" {
		a.writeRefreshError(w, r, err)
		return
	}
	serviceErr := err
	updated, queryErr := repo.ScheduledTask(r.Context(), key)
	if queryErr != nil {
		a.egressError(w, r, queryErr)
		return
	}
	if serviceErr != nil && result.Run.ID != "" && result.Run.Error == nil {
		message := proxysub.SafeMessage(serviceErr)
		result.Run.Error = &message
	}
	if result.Run.FinishedAt == nil {
		finished := time.Now().UTC()
		result.Run.FinishedAt = &finished
	}
	writeJSON(w, 200, map[string]any{"run": result.Run, "task": updated})
}

func (a *API) runRetentionTask(w http.ResponseWriter, r *http.Request, repo scheduledTaskRepository, key string) {
	service, ok := a.retentionService()
	if !ok {
		fail(w, r, 503, "storage_unavailable", "retention pruning is unavailable", nil)
		return
	}
	ctx, cancel := manualRefreshContextWithTimeout(w, r, manualBatchTimeout)
	defer cancel()
	run, err := service.RunManual(ctx, auditFor(r, "retention.prune", "scheduled_task", key))
	if err != nil {
		if errors.Is(err, retention.ErrRunning) {
			fail(w, r, 409, "retention_running", "retention prune is already running", nil)
			return
		}
		if run.ID == "" {
			a.egressError(w, r, err)
			return
		}
	}
	updated, queryErr := repo.ScheduledTask(r.Context(), key)
	if queryErr != nil {
		a.egressError(w, r, queryErr)
		return
	}
	if err != nil && run.Error == nil {
		message := err.Error()
		run.Error = &message
	}
	if run.FinishedAt == nil {
		finished := time.Now().UTC()
		run.FinishedAt = &finished
	}
	writeJSON(w, 200, map[string]any{"run": run, "task": updated})
}
