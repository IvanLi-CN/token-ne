-- +goose Up
-- Image tokens are stored and priced as their own dimensions. The text token
-- columns stay free of image tokens, and cached image input keeps its own
-- column so it can bill at the cached image rate.
alter table usage_events
  add column image_input_tokens bigint,
  add column cached_image_input_tokens bigint,
  add column image_output_tokens bigint;

alter table price_revisions
  add column image_input_usd_per_mtok numeric(14,6),
  add column cached_image_input_usd_per_mtok numeric(14,6),
  add column image_output_usd_per_mtok numeric(14,6);

alter table model_prices
  add column image_input_usd_per_mtok numeric(14,6),
  add column cached_image_input_usd_per_mtok numeric(14,6),
  add column image_output_usd_per_mtok numeric(14,6);

-- +goose Down
alter table model_prices
  drop column if exists image_output_usd_per_mtok,
  drop column if exists cached_image_input_usd_per_mtok,
  drop column if exists image_input_usd_per_mtok;

alter table price_revisions
  drop column if exists image_output_usd_per_mtok,
  drop column if exists cached_image_input_usd_per_mtok,
  drop column if exists image_input_usd_per_mtok;

alter table usage_events
  drop column if exists image_output_tokens,
  drop column if exists cached_image_input_tokens,
  drop column if exists image_input_tokens;
