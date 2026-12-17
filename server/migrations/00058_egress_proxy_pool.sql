-- +goose Up
-- One upstream binds a pool of egress proxies: a single dead tunnel must not
-- take the whole upstream out of the candidate set. A set cannot live in one
-- nullable column, so the relation moves to a join table and the selection
-- policy moves onto the upstream. Existing single bindings become one member.
create table upstream_egress_proxies (
  upstream_id uuid not null references upstreams(id) on delete cascade,
  proxy_id uuid not null references egress_proxies(id) on delete restrict,
  created_at timestamptz not null default now(),
  primary key (upstream_id, proxy_id)
);

create index upstream_egress_proxies_proxy on upstream_egress_proxies (proxy_id);

insert into upstream_egress_proxies (upstream_id, proxy_id)
  select id, egress_proxy_id from upstreams where egress_proxy_id is not null;

alter table upstreams add column egress_selection text not null default 'sticky'
  check (egress_selection in ('sticky', 'lru', 'load_balance'));

drop index if exists upstreams_egress_proxy;
alter table upstreams drop column egress_proxy_id;

-- +goose Down
-- Rolling back folds a multi-member pool into its lowest proxy_id, which
-- silently drops members and the selection policy. Refuse instead of losing
-- bindings; reduce each pool to one member before downgrading.
-- +goose StatementBegin
do $$
begin
  if exists (
    select 1 from upstream_egress_proxies
    group by upstream_id having count(*) > 1
  ) then
    raise exception 'rollback would drop multi-member egress proxy pools; reduce each upstream to one member first';
  end if;
end $$;
-- +goose StatementEnd
alter table upstreams add column egress_proxy_id uuid references egress_proxies(id) on delete restrict;
update upstreams u set egress_proxy_id = pick.proxy_id
  from (
    select distinct on (upstream_id) upstream_id, proxy_id
    from upstream_egress_proxies order by upstream_id, proxy_id
  ) pick
  where pick.upstream_id = u.id;
create index upstreams_egress_proxy on upstreams (egress_proxy_id) where egress_proxy_id is not null;
alter table upstreams drop column egress_selection;
drop table if exists upstream_egress_proxies;
