-- +goose Up
-- The conversation detail page reads one conversation's request history newest
-- first. The index follows the query exactly: filter by the affinity pair, then
-- page by occurred_at and event_id together, so a page boundary inside one
-- timestamp is still an index range scan instead of a lost or duplicated row.
create index if not exists usage_events_affinity_time
  on usage_events (downstream_key_id, prompt_cache_key, occurred_at desc, event_id desc);

-- +goose Down
drop index if exists usage_events_affinity_time;
