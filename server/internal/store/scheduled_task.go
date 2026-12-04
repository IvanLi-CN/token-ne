package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/businesstime"
	"github.com/IvanLi-CN/token-ne/server/internal/schedule"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const scheduledTaskColumns = "key,kind,subject_id::text,interval_seconds,cron_expression,enabled,next_run_at,lease_until,last_started_at,last_finished_at,last_status,last_error,consecutive_failures,created_at,updated_at"

func scanScheduledTask(row pgx.Row) (ScheduledTask, error) {
	var t ScheduledTask
	err := row.Scan(&t.Key, &t.Kind, &t.SubjectID, &t.IntervalSeconds, &t.CronExpression, &t.Enabled, &t.NextRunAt, &t.LeaseUntil,
		&t.LastStartedAt, &t.LastFinishedAt, &t.LastStatus, &t.LastError, &t.ConsecutiveFailures, &t.Created, &t.Updated)
	return t, normalize(err)
}

// ClaimScheduledTask takes the lease for one exact task. It returns ok=false
// when another run holds a live lease. A disabled task may still be claimed by
// a manual refresh.
func (s *Store) ClaimScheduledTask(ctx context.Context, key string, lease time.Duration) (ScheduledTask, bool, error) {
	row := s.Pool.QueryRow(ctx, `
update scheduled_tasks set lease_until=now()+$2::bigint*interval '1 millisecond', last_started_at=now(), last_status='running', updated_at=now()
where key=$1 and (lease_until is null or lease_until<now())
returning `+scheduledTaskColumns, key, lease.Milliseconds())
	t, err := scanScheduledTask(row)
	if err == ErrNotFound {
		var exists bool
		if queryErr := s.Pool.QueryRow(ctx, "select exists(select 1 from scheduled_tasks where key=$1)", key).Scan(&exists); queryErr != nil {
			return ScheduledTask{}, false, normalize(queryErr)
		}
		if !exists {
			return ScheduledTask{}, false, ErrNotFound
		}
		return ScheduledTask{}, false, nil
	}
	return t, err == nil, err
}

// ClaimDueScheduledTask claims the oldest due enabled task of one kind.
func (s *Store) ClaimDueScheduledTask(ctx context.Context, kind string, lease time.Duration) (ScheduledTask, bool, error) {
	row := s.Pool.QueryRow(ctx, `
with due as (
  select key as task_key from scheduled_tasks
  where enabled and kind=$1 and next_run_at<=now() and (lease_until is null or lease_until<now())
  order by next_run_at, key limit 1 for update skip locked
)
update scheduled_tasks t set lease_until=now()+$2::bigint*interval '1 millisecond', last_started_at=now(), last_status='running', updated_at=now()
from due where t.key=due.task_key
returning `+scheduledTaskColumns, kind, lease.Milliseconds())
	t, err := scanScheduledTask(row)
	if err == ErrNotFound {
		return ScheduledTask{}, false, nil
	}
	return t, err == nil, err
}

// RenewScheduledTaskLease extends a lease only while the caller still owns it.
// last_started_at is the fencing token captured by ClaimScheduledTask; a stale
// run cannot renew or later finish the new owner's attempt.
func (s *Store) RenewScheduledTaskLease(ctx context.Context, key string, lease time.Duration, token time.Time) error {
	tag, err := s.Pool.Exec(ctx, `
update scheduled_tasks set lease_until=now()+$3::bigint*interval '1 millisecond'
where key=$1 and last_started_at=$2 and lease_until is not null`, key, token, lease.Milliseconds())
	if err == nil && tag.RowsAffected() == 0 {
		return ErrLeaseLost
	}
	return normalize(err)
}

func (s *Store) StartScheduledTaskRun(ctx context.Context, taskKey, trigger string) (ScheduledTaskRun, error) {
	var run ScheduledTaskRun
	var summary string
	if _, err := s.Pool.Exec(ctx, `
update scheduled_task_runs set status='failed',finished_at=now(),error='run was interrupted by a process restart'
where task_key=$1 and status='running'`, taskKey); err != nil {
		return run, normalize(err)
	}
	err := s.Pool.QueryRow(ctx, `
insert into scheduled_task_runs(id,task_key,trigger,status)
values($1,$2,$3,'running')
returning id::text,task_key,trigger,status,started_at,finished_at,summary::text,error`,
		uuid.NewString(), taskKey, trigger).Scan(&run.ID, &run.TaskKey, &run.Trigger, &run.Status, &run.StartedAt, &run.FinishedAt, &summary, &run.Error)
	run.Summary = json.RawMessage("{}")
	return run, normalize(err)
}

func (s *Store) FinishScheduledTaskRun(ctx context.Context, runID, status string, summary any, errMessage *string) error {
	raw, err := json.Marshal(summary)
	if err != nil {
		return err
	}
	tag, err := s.Pool.Exec(ctx, `
update scheduled_task_runs set status=$2,finished_at=now(),summary=$3::jsonb,error=$4
where id=$1`, runID, status, string(raw), errMessage)
	if err == nil && tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return normalize(err)
}

// ScheduledTask reads one task row for API projections.
func (s *Store) ScheduledTask(ctx context.Context, key string) (ScheduledTask, error) {
	return scanScheduledTask(s.Pool.QueryRow(ctx, "select "+scheduledTaskColumns+" from scheduled_tasks where key=$1", key))
}

// ScheduledTasks lists every persisted task for the system task page.
func (s *Store) ScheduledTasks(ctx context.Context) ([]ScheduledTask, error) {
	rows, err := s.Pool.Query(ctx, "select "+scheduledTaskColumns+" from scheduled_tasks order by kind,key")
	if err != nil {
		return nil, normalize(err)
	}
	defer rows.Close()
	out := []ScheduledTask{}
	for rows.Next() {
		t, err := scanScheduledTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, normalize(rows.Err())
}

// UpdateScheduledTaskSchedule changes the cron trigger for one persisted task.
// interval_seconds is a compatibility projection; the proxy subscription mirror
// is updated in the same transaction so the subscription page and task page
// never expose two independent cadences.
func (s *Store) UpdateScheduledTaskSchedule(ctx context.Context, key, cron, defaultTimezone string, a Audit) (ScheduledTask, error) {
	parsed, err := schedule.Parse(cron)
	if err != nil {
		return ScheduledTask{}, err
	}
	var task ScheduledTask
	err = s.mutate(ctx, a, func(tx pgx.Tx) error {
		var enabled bool
		var subject *string
		// The row lock serializes this edit with SetBusinessTimezone's recompute;
		// the timezone is read after the lock so cron and next_run_at agree.
		if err := tx.QueryRow(ctx, "select enabled,subject_id::text from scheduled_tasks where key=$1 for update", key).Scan(&enabled, &subject); err != nil {
			return err
		}
		zone := defaultTimezone
		if zone == "" {
			zone = "UTC"
		}
		var stored string
		switch e := tx.QueryRow(ctx, `select value #>> '{}' from system_state where key=$1`, businesstime.Key).Scan(&stored); {
		case e == nil:
			zone = stored
		case !errors.Is(e, pgx.ErrNoRows):
			return e
		}
		loc, e := time.LoadLocation(zone)
		if e != nil {
			return e
		}
		interval := schedule.IntervalSeconds(cron, time.Now(), loc)
		var next *time.Time
		if enabled {
			value := parsed.Next(time.Now(), loc)
			if value.IsZero() {
				return schedule.ErrInvalidCron
			}
			next = &value
		}
		updated, err := scanScheduledTask(tx.QueryRow(ctx, `
update scheduled_tasks set cron_expression=$2,interval_seconds=$3,next_run_at=$4,updated_at=clock_timestamp()
where key=$1 returning `+scheduledTaskColumns, key, cron, interval, next))
		if err != nil {
			return err
		}
		task = updated
		if task.Kind == "proxy.subscription.refresh" {
			if subject != nil {
				if _, err := tx.Exec(ctx, `update proxy_subscriptions set interval_seconds=$2,updated_at=now() where id=$1`, *subject, interval); err != nil {
					return err
				}
			} else if _, err := tx.Exec(ctx, `update proxy_subscriptions set interval_seconds=$1,updated_at=now()`, interval); err != nil {
				return err
			}
		}
		return nil
	})
	return task, err
}

// ScheduledTaskRuns returns recent runs for any task key.
func (s *Store) ScheduledTaskRuns(ctx context.Context, key string, limit int) ([]ScheduledTaskRun, error) {
	if limit < 1 || limit > 100 {
		limit = 20
	}
	rows, err := s.Pool.Query(ctx, `
select id::text,task_key,trigger,status,started_at,finished_at,summary::text,error
from scheduled_task_runs where task_key=$1 order by started_at desc limit $2`, key, limit)
	if err != nil {
		return nil, normalize(err)
	}
	defer rows.Close()
	out := []ScheduledTaskRun{}
	for rows.Next() {
		var run ScheduledTaskRun
		var summary string
		if err := rows.Scan(&run.ID, &run.TaskKey, &run.Trigger, &run.Status, &run.StartedAt, &run.FinishedAt, &summary, &run.Error); err != nil {
			return nil, err
		}
		run.Summary = jsonObject(summary)
		out = append(out, run)
	}
	return out, normalize(rows.Err())
}

// ScheduledTaskRunsAll lists recent runs across every task for the execution
// record page. A bounded limit keeps the response small on a busy control plane.
func (s *Store) ScheduledTaskRunsAll(ctx context.Context, limit int) ([]ScheduledTaskRun, error) {
	if limit < 1 || limit > 500 {
		limit = 100
	}
	rows, err := s.Pool.Query(ctx, `
select id::text,task_key,trigger,status,started_at,finished_at,summary::text,error
from scheduled_task_runs order by started_at desc limit $1`, limit)
	if err != nil {
		return nil, normalize(err)
	}
	defer rows.Close()
	out := []ScheduledTaskRun{}
	for rows.Next() {
		var run ScheduledTaskRun
		var summary string
		if err := rows.Scan(&run.ID, &run.TaskKey, &run.Trigger, &run.Status, &run.StartedAt, &run.FinishedAt, &summary, &run.Error); err != nil {
			return nil, err
		}
		run.Summary = jsonObject(summary)
		out = append(out, run)
	}
	return out, normalize(rows.Err())
}

// CleanupScheduledTaskRuns drops run history older than the retention floor.
func (s *Store) CleanupScheduledTaskRuns(ctx context.Context, before time.Time) error {
	_, err := s.Pool.Exec(ctx, "delete from scheduled_task_runs where started_at < $1", before)
	return normalize(err)
}
