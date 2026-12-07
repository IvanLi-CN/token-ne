-- +goose Up
-- Per-upstream image attempt budget. Image endpoints may retry only uncharged
-- failures, so the bound lives on the upstream (see docs/adr/0042 and
-- docs/specs/image-generation/SPEC.md REQ-IMG-016). The default of 1 keeps the
-- current single-attempt behaviour for existing rows; the range matches
-- retry.max_attempts and the usage attempt_count contract (1-10).
alter table upstreams
  add column image_max_attempts int not null default 1
    check (image_max_attempts between 1 and 10);

-- +goose Down
alter table upstreams
  drop column if exists image_max_attempts;
