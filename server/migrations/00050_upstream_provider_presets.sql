-- +goose Up
-- Upstream provider presets are control-plane data. The concrete compatibility
-- fields live on the upstream row; the preset id is nullable metadata that the
-- core ignores. An empty object is the no-override state.
alter table upstreams
  add column provider_preset text,
  add column compatibility jsonb not null default '{}'::jsonb;

alter table upstreams
  add constraint upstreams_provider_preset_format
    check (provider_preset is null or provider_preset ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  add constraint upstreams_compatibility_object
    check (jsonb_typeof(compatibility) = 'object');

-- +goose Down
alter table upstreams
  drop constraint if exists upstreams_compatibility_object,
  drop constraint if exists upstreams_provider_preset_format,
  drop column if exists compatibility,
  drop column if exists provider_preset;
