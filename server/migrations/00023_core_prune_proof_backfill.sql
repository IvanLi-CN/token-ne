-- +goose Up
-- Instances stopped before 00013 introduced the durable spool-zero proof kept
-- their last observed status but lost the bookkeeping, so the prune gate can
-- never open for them. Reconstruct the proof only from facts already recorded:
-- the instance is stopped at weight zero, its last status reported no inflight
-- requests and an empty spool, and the deployment that retired it reached
-- `completed` immediately after that observation. A deployment completes only
-- after every retiring instance passed the drain gate, so this restores what the
-- old schema failed to persist instead of widening the gate.
--
-- A replay clears and re-anchors draining_started_at; for a stopped row the
-- recorded drain observation is the earliest anchor the proof may use.

with retired as (
  select i.id::text as id,
         i.observed_at,
         d.updated_at as completed_at
  from core_instances i
  join lateral (
    select d.id, d.state, d.updated_at, d.created_at
    from core_deployments d
    where d.id is distinct from i.deployment_id
      and (d.progress->'from_weights') ? (i.id::text)
    order by d.created_at desc
    limit 1
  ) d on true
  where i.deployment_id is not null
    and i.state = 'stopped'
    and i.weight = 0
    and i.pruned_at is null
    and i.spool_zero_at is null
    and i.observed_at is not null
    and i.spool_unacked = 0
    and i.control_status->>'inflight' = '0'
    and i.control_status->'spool'->>'unacked_events' = '0'
    and d.state = 'completed'
    and d.created_at <= i.observed_at
    and d.updated_at >= i.observed_at
)
update core_instances i
set spool_zero_at = r.observed_at,
    draining_started_at = least(coalesce(i.draining_started_at, r.observed_at), r.observed_at),
    cleanup_blocked_at = null,
    updated_at = now()
from retired r
where i.id::text = r.id;

-- A legacy Compose core has no deployment. Its retirement verified the same
-- zero condition while the core was still online and stopped it immediately, so
-- that observation is the retirement proof.
update core_instances
set spool_zero_at = observed_at,
    draining_started_at = least(coalesce(draining_started_at, observed_at), observed_at),
    updated_at = now()
where deployment_id is null
  and state = 'stopped'
  and weight = 0
  and pruned_at is null
  and spool_zero_at is null
  and observed_at is not null
  and spool_unacked = 0
  and lifecycle_error = 'legacy Compose core retired'
  and control_status->>'inflight' = '0'
  and control_status->'spool'->>'unacked_events' = '0';

-- +goose Down
-- The proof records a drain that already finished; dropping it would recreate
-- the dead end this migration closes. Keep it on rollback.
select 1;
