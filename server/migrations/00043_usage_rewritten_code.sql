-- +goose Up
-- Rewrite rule code emitted downstream. Nullable so pass-through responses,
-- fixed local mappings and old cores stay valid; only a status rewrite rule
-- that actually ran records its code here.
alter table usage_events
  add column rewritten_code text;

-- +goose Down
alter table usage_events
  drop column rewritten_code;
