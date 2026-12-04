-- +goose Up
-- Price revisions and timelines are immutable billing facts. Dropping a
-- revision used to cascade through timeline and recalculation segments, so an
-- accidental delete silently removed the price history that event-time
-- recalculation and usage attribution depend on.
--
-- Replace every history-bearing cascade with RESTRICT, then reject DELETE at
-- the row level. The test-only GUC lets integration-test cleanup remove fixture
-- rows; application code never sets it.
-- +goose StatementBegin
do $$
declare
  c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'price_timeline_segments'::regclass
      and contype = 'f'
      and confrelid = 'price_revisions'::regclass
  loop
    execute format('alter table price_timeline_segments drop constraint %I', c.conname);
  end loop;

  for c in
    select conname
    from pg_constraint
    where conrelid = 'price_timeline_segments'::regclass
      and contype = 'f'
      and confrelid = 'price_timeline_versions'::regclass
  loop
    execute format('alter table price_timeline_segments drop constraint %I', c.conname);
  end loop;

  for c in
    select conname
    from pg_constraint
    where conrelid = 'price_timeline_versions'::regclass
      and contype = 'f'
      and confrelid = 'price_timelines'::regclass
  loop
    execute format('alter table price_timeline_versions drop constraint %I', c.conname);
  end loop;

  for c in
    select conname
    from pg_constraint
    where conrelid = 'pricing_recalc_segments'::regclass
      and contype = 'f'
      and confrelid = 'price_revisions'::regclass
  loop
    execute format('alter table pricing_recalc_segments drop constraint %I', c.conname);
  end loop;
end $$;
-- +goose StatementEnd

alter table price_timeline_segments
  add constraint price_timeline_segments_price_revision_fk
  foreign key (price_revision_id) references price_revisions(id) on delete restrict;

alter table price_timeline_segments
  add constraint price_timeline_segments_timeline_version_fk
  foreign key (timeline_id, version) references price_timeline_versions(timeline_id, version) on delete restrict;

alter table price_timeline_versions
  add constraint price_timeline_versions_timeline_fk
  foreign key (timeline_id) references price_timelines(id) on delete restrict;

alter table pricing_recalc_segments
  add constraint pricing_recalc_segments_price_revision_fk
  foreign key (price_revision_id) references price_revisions(id) on delete restrict;

-- +goose StatementBegin
create or replace function reject_price_history_delete() returns trigger
language plpgsql as $$
begin
  if current_setting('token_ne.test_allow_price_history_delete', true) = 'on' then
    return old;
  end if;
  raise exception 'price history is immutable' using errcode = '23001';
end;
$$;
-- +goose StatementEnd

create trigger price_revisions_no_delete
  before delete on price_revisions
  for each row execute function reject_price_history_delete();

create trigger price_timelines_no_delete
  before delete on price_timelines
  for each row execute function reject_price_history_delete();

create trigger price_timeline_versions_no_delete
  before delete on price_timeline_versions
  for each row execute function reject_price_history_delete();

create trigger price_timeline_segments_no_delete
  before delete on price_timeline_segments
  for each row execute function reject_price_history_delete();

alter table usage_events
  add constraint usage_events_price_revision_fk
  foreign key (price_revision_id) references price_revisions(id) on delete restrict not valid;

-- +goose Down
drop trigger if exists price_timeline_segments_no_delete on price_timeline_segments;
drop trigger if exists price_timeline_versions_no_delete on price_timeline_versions;
drop trigger if exists price_timelines_no_delete on price_timelines;
drop trigger if exists price_revisions_no_delete on price_revisions;
drop function if exists reject_price_history_delete();

alter table usage_events drop constraint if exists usage_events_price_revision_fk;

alter table price_timeline_segments drop constraint if exists price_timeline_segments_price_revision_fk;
alter table price_timeline_segments drop constraint if exists price_timeline_segments_timeline_version_fk;
alter table price_timeline_versions drop constraint if exists price_timeline_versions_timeline_fk;
alter table pricing_recalc_segments drop constraint if exists pricing_recalc_segments_price_revision_fk;

alter table price_timeline_segments
  add constraint price_timeline_segments_price_revision_id_fkey
  foreign key (price_revision_id) references price_revisions(id) on delete cascade;

alter table price_timeline_segments
  add constraint price_timeline_segments_timeline_id_version_fkey
  foreign key (timeline_id, version) references price_timeline_versions(timeline_id, version) on delete cascade;

alter table price_timeline_versions
  add constraint price_timeline_versions_timeline_id_fkey
  foreign key (timeline_id) references price_timelines(id) on delete cascade;

alter table pricing_recalc_segments
  add constraint pricing_recalc_segments_price_revision_id_fkey
  foreign key (price_revision_id) references price_revisions(id) on delete cascade;
