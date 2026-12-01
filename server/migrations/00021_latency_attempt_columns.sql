-- +goose Up
-- The latency fields measure the terminal upstream attempt, not the upstream
-- side of a downstream pair. Store them under the scope-explicit names.
alter table usage_events rename column upstream_ttfb_ms to attempt_ttfb_ms;
alter table usage_events rename column upstream_duration_ms to attempt_duration_ms;

-- +goose Down
alter table usage_events rename column attempt_ttfb_ms to upstream_ttfb_ms;
alter table usage_events rename column attempt_duration_ms to upstream_duration_ms;
