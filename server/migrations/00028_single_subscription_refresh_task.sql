-- +goose Up
-- Subscription refresh is one global task. A subscription is an input to that
-- task, not a schedule owner. Remove the per-subscription task rows introduced
-- by the initial draft and install the single hourly task.
delete from scheduled_tasks where kind = 'proxy.subscription.refresh' and subject_id is not null;
update proxy_subscriptions set interval_seconds = 3600;
create unique index scheduled_tasks_singleton on scheduled_tasks (kind) where subject_id is null;
insert into scheduled_tasks(key, kind, subject_id, interval_seconds, cron_expression, enabled, next_run_at)
values ('proxy.subscription.refresh', 'proxy.subscription.refresh', null, 3600, '0 * * * *', true,
        date_trunc('hour', now()) + interval '1 hour')
on conflict (key) do update set
  kind = excluded.kind,
  subject_id = null,
  interval_seconds = excluded.interval_seconds,
  cron_expression = excluded.cron_expression,
  enabled = true,
  next_run_at = least(scheduled_tasks.next_run_at, excluded.next_run_at),
  updated_at = now();

-- +goose Down
-- 00027 intentionally had no subscription-refresh task; removing the global
-- row restores that schema state instead of fabricating per-subscription tasks.
drop index if exists scheduled_tasks_singleton;
delete from scheduled_tasks where key = 'proxy.subscription.refresh';
