-- +goose Up
-- One row is one audited model attribution correction. The JSONB items array
-- keeps the per-event before/after values without adding a row or reverse index
-- per event; undo is batch-scoped and reads this row only. The table deliberately
-- has no foreign keys to usage_events or models so the audit survives usage
-- retention and model deletion.
create table usage_model_attribution_corrections (
  id uuid primary key,
  actor text not null,
  reason text not null,
  target_model text not null,
  status text not null check (status in ('applied', 'undone')),
  event_count int not null check (event_count between 1 and 1000),
  items jsonb not null check (jsonb_typeof(items) = 'array'),
  created_at timestamptz not null default now(),
  undone_at timestamptz,
  undone_by uuid,
  check ((status = 'applied' and undone_at is null and undone_by is null)
      or (status = 'undone' and undone_at is not null))
);

create index usage_model_attribution_corrections_created
  on usage_model_attribution_corrections (created_at desc, id desc);

create index usage_model_attribution_corrections_status_created
  on usage_model_attribution_corrections (status, created_at desc, id desc);

-- +goose Down
drop table usage_model_attribution_corrections;
