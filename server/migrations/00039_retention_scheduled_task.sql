-- +goose Up
-- Retention pruning is a built-in durable task. The row is seeded once and
-- never overwritten, so an operator-edited cron or disabled flag survives
-- re-running migrations.
insert into scheduled_tasks(key, kind, subject_id, interval_seconds, cron_expression, enabled, next_run_at)
values ('retention.prune', 'retention.prune', null, 600, '*/10 * * * *', true, now())
on conflict (key) do nothing;

-- +goose Down
delete from scheduled_tasks where key = 'retention.prune';
