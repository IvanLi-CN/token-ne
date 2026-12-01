-- +goose Up
-- The prompt cache key is optional request metadata that only feeds live
-- conversation grouping. It stays nullable so old cores and imported history
-- keep their shape, and no check constraint can reject a usage fact: ingest
-- normalizes the value before it reaches this column.
alter table usage_events add column prompt_cache_key text;

-- +goose Down
alter table usage_events drop column if exists prompt_cache_key;
