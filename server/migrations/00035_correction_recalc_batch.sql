-- +goose Up
-- The correction transaction rewrites attribution only; pricing is repaired by
-- the existing asynchronous recalculation worker. Keep the batch link on the
-- audit row so the UI can follow progress without a second mapping table.
alter table usage_model_attribution_corrections
  add column recalc_batch_id uuid;

alter table pricing_recalc_batches
  drop constraint pricing_recalc_batches_origin_check;
alter table pricing_recalc_batches
  add constraint pricing_recalc_batches_origin_check
  check (origin in ('auto', 'manual', 'correction'));

create index usage_model_attribution_corrections_recalc
  on usage_model_attribution_corrections (recalc_batch_id)
  where recalc_batch_id is not null;

-- +goose Down
drop index usage_model_attribution_corrections_recalc;
alter table usage_model_attribution_corrections drop column recalc_batch_id;
alter table pricing_recalc_batches
  drop constraint pricing_recalc_batches_origin_check;
alter table pricing_recalc_batches
  add constraint pricing_recalc_batches_origin_check
  check (origin in ('auto', 'manual'));
