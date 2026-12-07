-- 上游级生图尝试预算：默认 1，保持既有「只尝试一次」行为；范围与 retry.max_attempts、
-- usage 的 attempt_count 契约同界（1–10）。
alter table upstreams
  add column image_max_attempts int not null default 1
    check (image_max_attempts between 1 and 10);
