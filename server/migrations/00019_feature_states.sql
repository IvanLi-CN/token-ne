-- +goose Up
-- Feature state is the persisted half of the compiled feature registry.
-- Metadata lives in code; this table only records whether an implementation is
-- enabled and the revision used for optimistic writes.
create table feature_states (
  key text primary key,
  enabled boolean not null,
  revision bigint not null default 1 check (revision > 0),
  updated_at timestamptz not null default now(),
  updated_by text
);

-- Preserve existing price-sync use across the upgrade that removes the
-- development-stage switch. A fresh deployment has no rows and therefore
-- reads the compiled default (disabled).
insert into feature_states(key, enabled, revision)
select 'prices.sync', true, 1
where (exists (select 1 from price_source_sync_marks) or exists (select 1 from price_sync_runs))
  and not exists (select 1 from feature_states where key = 'prices.sync');

-- +goose Down
drop table if exists feature_states;
