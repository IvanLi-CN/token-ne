-- +goose Up
-- Cron is the canonical trigger for durable tasks. interval_seconds stays as
-- the bounded compatibility/retry interval used by existing projections.
alter table scheduled_tasks
  add column cron_expression text not null default '0 * * * *';

update scheduled_tasks set cron_expression = case
  when interval_seconds = 300 then '*/5 * * * *'
  when interval_seconds = 900 then '*/15 * * * *'
  when interval_seconds = 1800 then '*/30 * * * *'
  when interval_seconds = 3600 then '0 * * * *'
  when interval_seconds = 21600 then '0 */6 * * *'
  when interval_seconds = 43200 then '0 */12 * * *'
  when interval_seconds = 86400 then '0 0 * * *'
  else cron_expression
end;

-- +goose Down
alter table scheduled_tasks drop column if exists cron_expression;
