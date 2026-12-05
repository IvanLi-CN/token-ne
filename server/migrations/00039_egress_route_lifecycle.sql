-- +goose Up
-- Proxy entities retire instead of deleting: the row, its credentials, its
-- node_key and its usage attribution survive until an explicit purge. A retired
-- profile releases its inbound port and leaves the Xray desired state.
alter table egress_proxies
  add column retired_at timestamptz,
  add column retired_by text,
  add column retire_reason text;

create index egress_proxies_retired_idx
  on egress_proxies (retired_at desc, id)
  where retired_at is not null;

alter table proxy_subscriptions
  add column retired_at timestamptz,
  add column retired_by text,
  add column retire_reason text;

create index proxy_subscriptions_retired_idx
  on proxy_subscriptions (retired_at desc, id)
  where retired_at is not null;

-- Route rules archive instead of deleting. The partial unique index keeps live
-- positions unique while letting a new live rule reuse the position an
-- archived rule still holds; restore must fail with 409 if that slot is taken.
alter table model_route_rules
  add column archived_at timestamptz,
  add column archived_by text,
  add column archive_reason text;

drop index if exists model_route_rules_scope_position;

create unique index model_route_rules_scope_position
  on model_route_rules ((coalesce(upstream_id, '00000000-0000-0000-0000-000000000000'::uuid)), position)
  where archived_at is null;

create index model_route_rules_archived_idx
  on model_route_rules (archived_at desc, id)
  where archived_at is not null;

-- +goose Down
drop index if exists model_route_rules_archived_idx;
drop index if exists model_route_rules_scope_position;

-- Archived rules may share a position with a live rule, so they cannot be
-- carried back into the unconditional unique index.
delete from model_route_rules where archived_at is not null;

create unique index model_route_rules_scope_position
  on model_route_rules ((coalesce(upstream_id, '00000000-0000-0000-0000-000000000000'::uuid)), position);

alter table model_route_rules
  drop column if exists archive_reason,
  drop column if exists archived_by,
  drop column if exists archived_at;

drop index if exists proxy_subscriptions_retired_idx;

alter table proxy_subscriptions
  drop column if exists retire_reason,
  drop column if exists retired_by,
  drop column if exists retired_at;

drop index if exists egress_proxies_retired_idx;

alter table egress_proxies
  drop column if exists retire_reason,
  drop column if exists retired_by,
  drop column if exists retired_at;
